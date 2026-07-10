"use strict";

// Chat history: rolling in-memory window sent to the API + JSONL persistence
// so the pet doesn't forget on restart. Deliberately no vector store / long
// term memory — 轻度对话 scope line.

const fsDefault = require("fs");
const pathDefault = require("path");

const FILE_NAME = "pet-chat-history.jsonl";
const DEFAULT_WINDOW = 20; // user+assistant rounds kept in the API window
const MAX_PERSISTED_LINES = 2000;

// API window: keep the last N messages, but never let the window start with
// a tool_result user message (its tool_use pair would be missing → API 400).
function trimWindow(messages, windowSize = DEFAULT_WINDOW) {
  if (!Array.isArray(messages) || messages.length <= windowSize) return messages || [];
  let start = messages.length - windowSize;
  while (start < messages.length && isToolResultMessage(messages[start])) start += 1;
  return messages.slice(start);
}

function isToolResultMessage(msg) {
  return Boolean(
    msg && msg.role === "user" && Array.isArray(msg.content) &&
    msg.content.some((c) => c && c.type === "tool_result"),
  );
}

// Thinking blocks are display-only EXCEPT when an assistant turn is immediately
// continued by tool results: extended thinking requires the (signed) thinking
// block to be present in that follow-up, or the API rejects the request. So keep
// thinking only right before a tool_result, and strip it everywhere else (stale
// cross-turn thinking wastes tokens and errors when reasoning is off).
function toApiMessages(messages) {
  return messages.map((msg, i) => {
    if (!Array.isArray(msg.content)) return msg;
    if (msg.role === "assistant" && isToolResultMessage(messages[i + 1])) return msg;
    const content = msg.content.filter((c) => c && c.type !== "thinking");
    return { ...msg, content: content.length ? content : [{ type: "text", text: "" }] };
  });
}

function createChatHistory({
  dir,
  fs = fsDefault,
  path: pathModule = pathDefault,
  windowSize = DEFAULT_WINDOW,
  maxPersistedLines = MAX_PERSISTED_LINES,
} = {}) {
  if (typeof dir !== "string" || !dir) throw new TypeError("createChatHistory: dir is required");
  const filePath = pathModule.join(dir, FILE_NAME);
  let messages = [];

  function loadFromDisk() {
    let text = "";
    try { text = String(fs.readFileSync(filePath, "utf8")); } catch { return; }
    const loaded = [];
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line);
        if (parsed && (parsed.role === "user" || parsed.role === "assistant")) loaded.push(parsed);
      } catch {}
    }
    messages = loaded;
  }

  function persistAppend(msg) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.appendFileSync(filePath, `${JSON.stringify(msg)}\n`);
    } catch {}
  }

  // Rewrite the file when it grows past the cap (keep the newest half).
  function compactIfNeeded() {
    if (messages.length <= maxPersistedLines) return;
    messages = messages.slice(-Math.floor(maxPersistedLines / 2));
    try {
      fs.writeFileSync(filePath, messages.map((m) => JSON.stringify(m)).join("\n") + "\n");
    } catch {}
  }

  loadFromDisk();

  return {
    filePath,

    append(msg) {
      messages.push(msg);
      persistAppend(msg);
      compactIfNeeded();
    },

    // Full display history (for window re-open rendering).
    all() {
      return messages.slice();
    },

    // Trimmed, API-safe window.
    apiWindow() {
      return toApiMessages(trimWindow(messages, windowSize));
    },

    clear() {
      messages = [];
      try { fs.unlinkSync(filePath); } catch {}
    },

    size() {
      return messages.length;
    },
  };
}

module.exports = {
  createChatHistory,
  trimWindow,
  toApiMessages,
  isToolResultMessage,
  FILE_NAME,
  DEFAULT_WINDOW,
};
