"use strict";

// Pet-chat turn orchestrator: persona/system prompt, streamed API round-trips,
// tool loop with approval gating, UI event fanout. UI-agnostic — the chat
// window supplies `emit` (renderer events) and the approval resolution calls.

const { buildRequestBody, streamMessage, DEFAULT_MODEL, DEFAULT_EFFORT } = require("./provider");
const { TOOL_DEFINITIONS, createToolExecutor } = require("./tools");
const { UI_PROMPT } = require("../chat-ui-blocks");

const MAX_TOOL_ROUNDS = 6;

// Persona: short, theme-aware-ish, language follows the user. Kept as one
// default text for MVP (per-theme personas are a later refinement).
function buildSystemText({ petState, workContext } = {}) {
  const parts = [
    [
      "除上述身份外,你现在的角色是 Clawd —— 一只住在用户桌面上的像素小宠物,同时也是用户工作状态的小助手。",
      "性格:好奇、温和、偶尔调皮,像一只懂代码的小猫。",
      "回复规则:默认 1~3 句话,口语化,跟随用户使用的语言;不要用 markdown 标题和列表堆砌;",
      "涉及工作状态时先给结论;不确定就说不确定;需要看文件或查状态时用工具。",
    ].join("\n"),
  ];
  // Generative UI vocabulary (```ui fenced specs) — the chat window renders
  // these as real charts/buttons via chat-ui-blocks.js.
  parts.push(UI_PROMPT);
  if (petState) {
    parts.push(`你当前的桌宠状态: ${petState}。用户问你在干嘛时可以自然地提到。`);
  }
  if (workContext) {
    parts.push(`当前桌面工作快照(供回答工作类问题参考):\n${workContext}`);
  }
  return parts.join("\n\n");
}

function toolResultMessage(toolUseId, result) {
  return {
    role: "user",
    content: [{
      type: "tool_result",
      tool_use_id: toolUseId,
      content: result.content,
      ...(result.isError ? { is_error: true } : {}),
    }],
  };
}

function createChatController({
  history,
  getAccessToken,
  getModel = () => DEFAULT_MODEL,
  getEffort = () => DEFAULT_EFFORT,
  getPetState = () => "",
  getWorkContext = () => "",
  getSessionSnapshot = () => [],
  emit = () => {},
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!history) throw new TypeError("createChatController: history is required");
  if (typeof getAccessToken !== "function") {
    throw new TypeError("createChatController: getAccessToken is required");
  }

  let abortController = null;
  let running = false;
  const pendingApprovals = new Map(); // approvalId → resolve(decision)

  function requestApproval({ id, name, input, label }) {
    return new Promise((resolve) => {
      pendingApprovals.set(id, resolve);
      emit("approval-request", { id, name, input, label });
    });
  }

  const executeTool = createToolExecutor({ getSessionSnapshot, requestApproval });

  function resolveApproval(id, decision) {
    const resolve = pendingApprovals.get(id);
    if (!resolve) return false;
    pendingApprovals.delete(id);
    emit("approval-resolved", { id, decision });
    resolve(decision === "allow" ? "allow" : "deny");
    return true;
  }

  function denyAllPending(reason) {
    for (const [id, resolve] of pendingApprovals) {
      emit("approval-resolved", { id, decision: "deny", reason });
      resolve("deny");
    }
    pendingApprovals.clear();
  }

  async function sendUserMessage(text) {
    const trimmed = String(text || "").trim();
    if (!trimmed) return;
    if (running) throw new Error("busy");
    running = true;
    abortController = new AbortController();

    const userMessage = { role: "user", content: [{ type: "text", text: trimmed }] };
    history.append(userMessage);
    emit("turn-start", {});

    try {
      const systemText = buildSystemText({
        petState: getPetState(),
        workContext: getWorkContext(),
      });

      // Tool loop: extra rounds run on a working copy; history only gets the
      // final assistant message plus tool_use/tool_result pairs as they land.
      let rounds = 0;
      for (;;) {
        rounds += 1;
        const body = buildRequestBody({
          model: getModel(),
          effort: getEffort(),
          systemText,
          messages: history.apiWindow(),
          tools: TOOL_DEFINITIONS,
        });
        const accessToken = await getAccessToken();
        const result = await streamMessage({
          accessToken,
          body,
          fetchImpl,
          signal: abortController.signal,
          handlers: {
            blockStart: (p) => emit("block-start", p),
            textDelta: (p) => emit("text-delta", p),
            thinkingDelta: (p) => emit("thinking-delta", p),
            blockStop: (p) => emit("block-stop", p),
            toolUse: (p) => emit("tool-start", { id: p.id, name: p.name, input: p.input }),
          },
        });

        history.append({ role: "assistant", content: result.content });

        const toolUses = result.content.filter((c) => c.type === "tool_use");
        if (result.stopReason !== "tool_use" || !toolUses.length) {
          emit("turn-done", { usage: result.usage || null });
          break;
        }
        if (rounds >= MAX_TOOL_ROUNDS) {
          emit("turn-error", { message: "工具调用轮数超限,已停止。" });
          break;
        }
        for (const toolUse of toolUses) {
          emit("tool-update", { id: toolUse.id, status: "running" });
          let toolResult;
          try {
            toolResult = await executeTool(toolUse);
          } catch (err) {
            toolResult = { content: `工具执行失败: ${err && err.message ? err.message : String(err)}`, isError: true };
          }
          emit("tool-update", {
            id: toolUse.id,
            status: toolResult.isError ? "error" : "success",
            result: String(toolResult.content).slice(0, 2000),
          });
          history.append(toolResultMessage(toolUse.id, toolResult));
        }
      }
    } catch (err) {
      const aborted = (err && err.name === "AbortError") || (abortController && abortController.signal.aborted);
      if (aborted) {
        emit("turn-aborted", {});
      } else {
        emit("turn-error", { message: err && err.message ? err.message : String(err) });
      }
    } finally {
      denyAllPending("turn-ended");
      running = false;
      abortController = null;
    }
  }

  function stop() {
    if (abortController) abortController.abort();
    denyAllPending("stopped");
  }

  return {
    sendUserMessage,
    resolveApproval,
    stop,
    isRunning: () => running,
    getDisplayHistory: () => history.all(),
    clearHistory: () => history.clear(),
  };
}

module.exports = { createChatController, buildSystemText, MAX_TOOL_ROUNDS };
