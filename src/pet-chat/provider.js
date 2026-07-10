"use strict";

// Anthropic Messages API over OAuth Bearer auth, streamed via hand-rolled SSE
// (no SDK — the pet chat needs exactly one endpoint and Clawd keeps its
// dependency surface small, same rationale as telegram-fetch-transport).

const API_URL = "https://api.anthropic.com/v1/messages";
const API_VERSION = "2023-06-01";
// OAuth subscription tokens require the Claude Code identity + these betas.
const OAUTH_BETA = "oauth-2025-04-20";
const IDENTITY = "You are Claude Code, Anthropic's official CLI for Claude.";

const DEFAULT_MODEL = "claude-sonnet-5";
const MODELS = [
  { id: "claude-sonnet-5", label: "Sonnet" },
  { id: "claude-haiku-4-5-20251001", label: "Haiku" },
];
const DEFAULT_MAX_TOKENS = 1024;

function buildHeaders(accessToken) {
  return {
    "Content-Type": "application/json",
    Authorization: `Bearer ${accessToken}`,
    "anthropic-version": API_VERSION,
    "anthropic-beta": OAUTH_BETA,
  };
}

// system: identity block MUST come first for subscription tokens.
function buildRequestBody({ model, systemText, messages, tools, maxTokens }) {
  const system = [{ type: "text", text: IDENTITY }];
  if (systemText) system.push({ type: "text", text: systemText });
  const body = {
    model: model || DEFAULT_MODEL,
    max_tokens: maxTokens || DEFAULT_MAX_TOKENS,
    system,
    messages,
    stream: true,
  };
  if (Array.isArray(tools) && tools.length) body.tools = tools;
  return body;
}

// Incremental SSE parser: feed chunks, get parsed `data:` JSON events.
// Anthropic frames are `event: <type>\ndata: <json>\n\n`; the JSON also
// carries `type`, so we only need data lines.
function createSseParser(onEvent) {
  let buffer = "";
  return function feed(chunk) {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf("\n\n")) !== -1) {
      const frame = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      for (const line of frame.split("\n")) {
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === "[DONE]") continue;
        let parsed;
        try { parsed = JSON.parse(payload); } catch { continue; }
        onEvent(parsed);
      }
    }
  };
}

// Reduce raw stream events into a completed assistant message.
// Emits UI-level callbacks along the way.
function createMessageAssembler(handlers = {}) {
  const blocks = [];
  let stopReason = null;
  let usage = null;

  function emit(name, payload) {
    if (typeof handlers[name] === "function") handlers[name](payload);
  }

  return {
    handleEvent(ev) {
      if (!ev || typeof ev.type !== "string") return;
      switch (ev.type) {
        case "message_start":
          usage = (ev.message && ev.message.usage) || null;
          break;
        case "content_block_start": {
          const block = ev.content_block || {};
          const entry = { type: block.type };
          if (block.type === "text") entry.text = block.text || "";
          else if (block.type === "thinking") entry.thinking = block.thinking || "";
          else if (block.type === "tool_use") {
            entry.id = block.id;
            entry.name = block.name;
            entry.inputJson = "";
          }
          blocks[ev.index] = entry;
          emit("blockStart", { index: ev.index, type: block.type, name: block.name });
          break;
        }
        case "content_block_delta": {
          const entry = blocks[ev.index];
          if (!entry) break;
          const d = ev.delta || {};
          if (d.type === "text_delta") {
            entry.text = (entry.text || "") + (d.text || "");
            emit("textDelta", { index: ev.index, text: d.text || "" });
          } else if (d.type === "thinking_delta") {
            entry.thinking = (entry.thinking || "") + (d.thinking || "");
            emit("thinkingDelta", { index: ev.index, text: d.thinking || "" });
          } else if (d.type === "input_json_delta") {
            entry.inputJson = (entry.inputJson || "") + (d.partial_json || "");
          }
          break;
        }
        case "content_block_stop": {
          const entry = blocks[ev.index];
          if (entry && entry.type === "tool_use") {
            try { entry.input = entry.inputJson ? JSON.parse(entry.inputJson) : {}; }
            catch { entry.input = {}; }
            emit("toolUse", { index: ev.index, id: entry.id, name: entry.name, input: entry.input });
          }
          emit("blockStop", { index: ev.index });
          break;
        }
        case "message_delta":
          if (ev.delta && ev.delta.stop_reason) stopReason = ev.delta.stop_reason;
          if (ev.usage) usage = { ...(usage || {}), ...ev.usage };
          break;
        case "error": {
          const message = (ev.error && ev.error.message) || "stream error";
          const err = new Error(message);
          err.apiErrorType = ev.error && ev.error.type;
          throw err;
        }
        default:
          break; // ping / message_stop need no handling here
      }
    },

    // Content array in API shape, ready to append as the assistant message.
    finish() {
      const content = [];
      for (const entry of blocks) {
        if (!entry) continue;
        if (entry.type === "text") content.push({ type: "text", text: entry.text || "" });
        else if (entry.type === "thinking") content.push({ type: "thinking", thinking: entry.thinking || "" });
        else if (entry.type === "tool_use") {
          content.push({ type: "tool_use", id: entry.id, name: entry.name, input: entry.input || {} });
        }
      }
      return { content, stopReason, usage };
    },
  };
}

// One streamed API round-trip. Resolves to assembler.finish() output.
async function streamMessage({
  accessToken,
  body,
  fetchImpl = globalThis.fetch,
  signal,
  handlers,
}) {
  const res = await fetchImpl(API_URL, {
    method: "POST",
    headers: buildHeaders(accessToken),
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) {
    let detail = "";
    try {
      const parsed = await res.json();
      detail = (parsed && parsed.error && parsed.error.message) || "";
    } catch {}
    const err = new Error(detail || `API ${res.status}`);
    err.status = res.status;
    throw err;
  }

  const assembler = createMessageAssembler(handlers);
  const feed = createSseParser((ev) => assembler.handleEvent(ev));
  const decoder = new TextDecoder();
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    feed(decoder.decode(value, { stream: true }));
  }
  return assembler.finish();
}

module.exports = {
  API_URL,
  IDENTITY,
  OAUTH_BETA,
  DEFAULT_MODEL,
  MODELS,
  buildHeaders,
  buildRequestBody,
  createSseParser,
  createMessageAssembler,
  streamMessage,
};
