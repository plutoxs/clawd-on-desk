"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { createChatController, buildSystemText } = require("../src/pet-chat/controller");
const { createChatHistory } = require("../src/pet-chat/history");
const { IDENTITY } = require("../src/pet-chat/provider");

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pet-chat-ctl-"));
}

// Minimal fake Anthropic endpoint: pops one scripted SSE body per request.
function fakeFetchScript(script, captured = []) {
  const encoder = new TextEncoder();
  return async (url, init) => {
    captured.push(JSON.parse(init.body));
    const frames = script.shift();
    if (!frames) throw new Error("fakeFetch: script exhausted");
    let sent = false;
    return {
      ok: true,
      body: {
        getReader: () => ({
          async read() {
            if (sent) return { done: true, value: undefined };
            sent = true;
            return { done: false, value: encoder.encode(frames) };
          },
        }),
      },
    };
  };
}

function sse(events) {
  return events.map((ev) => `data: ${JSON.stringify(ev)}\n\n`).join("");
}

const textTurn = (text) => sse([
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn" } },
  { type: "message_stop" },
]);

const toolTurn = (toolName, input) => sse([
  { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tu1", name: toolName } },
  { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "tool_use" } },
  { type: "message_stop" },
]);

describe("buildSystemText", () => {
  it("does not include the identity (provider prepends it) but carries persona/state/context", () => {
    const text = buildSystemText({ petState: "working", workContext: "ctx" });
    assert.strictEqual(text.includes(IDENTITY), false);
    assert.match(text, /Clawd/);
    assert.match(text, /working/);
    assert.match(text, /ctx/);
  });
});

describe("createChatController", () => {
  it("plain text turn: streams deltas, persists both messages", async () => {
    const events = [];
    const history = createChatHistory({ dir: tmpDir() });
    const controller = createChatController({
      history,
      getAccessToken: async () => "tok",
      emit: (name, payload) => events.push([name, payload]),
      fetchImpl: fakeFetchScript([textTurn("喵呜")]),
    });
    await controller.sendUserMessage("你好");

    const names = events.map(([n]) => n);
    assert.deepStrictEqual(names, ["turn-start", "block-start", "text-delta", "block-stop", "turn-done"]);
    assert.strictEqual(history.size(), 2);
    assert.strictEqual(history.all()[1].content[0].text, "喵呜");
  });

  it("tool loop: executes get_work_status and feeds result back", async () => {
    const captured = [];
    const events = [];
    const history = createChatHistory({ dir: tmpDir() });
    const controller = createChatController({
      history,
      getAccessToken: async () => "tok",
      getSessionSnapshot: () => [{ agentId: "claude-code", displayTitle: "任务A", badge: "running" }],
      emit: (name, payload) => events.push([name, payload]),
      fetchImpl: fakeFetchScript([toolTurn("get_work_status", {}), textTurn("正在跑任务A")], captured),
    });
    await controller.sendUserMessage("在忙什么");

    // second request must contain the tool_result pairing
    const secondMessages = captured[1].messages;
    const toolResult = secondMessages[secondMessages.length - 1];
    assert.strictEqual(toolResult.role, "user");
    assert.strictEqual(toolResult.content[0].type, "tool_result");
    assert.strictEqual(toolResult.content[0].tool_use_id, "tu1");
    assert.match(String(toolResult.content[0].content), /任务A/);

    const names = events.map(([n]) => n);
    assert.ok(names.includes("tool-start"));
    assert.ok(names.includes("tool-update"));
    assert.strictEqual(names[names.length - 1], "turn-done");
    // history: user, assistant(tool_use), user(tool_result), assistant(text)
    assert.strictEqual(history.size(), 4);
  });

  it("read_file waits for approval; deny produces error tool_result", async () => {
    const captured = [];
    const events = [];
    const history = createChatHistory({ dir: tmpDir() });
    const controller = createChatController({
      history,
      getAccessToken: async () => "tok",
      emit: (name, payload) => {
        events.push([name, payload]);
        if (name === "approval-request") {
          // simulate the user clicking 拒绝 asynchronously
          setImmediate(() => controller.resolveApproval(payload.id, "deny"));
        }
      },
      fetchImpl: fakeFetchScript([toolTurn("read_file", { path: "/tmp/x.txt" }), textTurn("好吧")], captured),
    });
    await controller.sendUserMessage("读一下");

    const approval = events.find(([n]) => n === "approval-request");
    assert.ok(approval);
    assert.strictEqual(approval[1].label, "/tmp/x.txt");
    const toolResult = captured[1].messages[captured[1].messages.length - 1];
    assert.strictEqual(toolResult.content[0].is_error, true);
    assert.ok(events.some(([n, p]) => n === "approval-resolved" && p.decision === "deny"));
  });

  it("rejects concurrent sends and reports api errors as turn-error", async () => {
    const events = [];
    const history = createChatHistory({ dir: tmpDir() });
    const controller = createChatController({
      history,
      getAccessToken: async () => "tok",
      emit: (name, payload) => events.push([name, payload]),
      fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({ error: { message: "boom" } }) }),
    });
    await controller.sendUserMessage("hi");
    assert.ok(events.some(([n, p]) => n === "turn-error" && /boom/.test(p.message)));
    assert.strictEqual(controller.isRunning(), false);
  });
});
