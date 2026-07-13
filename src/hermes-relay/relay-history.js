"use strict";

// Display history for the Hermes-relay chat. Unlike pet-chat/history.js this
// is NOT an API window — the gateway owns the real conversation history —
// it only lets the chat window re-render the conversation on reopen/restart.
// Items: { role: 'user'|'asst'|'sys', text, mid?, ts }.

const fsDefault = require("fs");
const pathDefault = require("path");

const FILE_NAME = "hermes-relay-history.jsonl";
const MAX_PERSISTED_LINES = 2000;

function createRelayHistory({
  dir,
  fs = fsDefault,
  path: pathModule = pathDefault,
  maxPersistedLines = MAX_PERSISTED_LINES,
} = {}) {
  if (typeof dir !== "string" || !dir) throw new TypeError("createRelayHistory: dir is required");
  const filePath = pathModule.join(dir, FILE_NAME);
  let items = [];

  function loadFromDisk() {
    let text = "";
    try { text = String(fs.readFileSync(filePath, "utf8")); } catch { return; }
    const loaded = [];
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed.text === "string" &&
            (parsed.role === "user" || parsed.role === "asst" || parsed.role === "sys")) {
          loaded.push(parsed);
        }
      } catch {}
    }
    items = loaded;
  }

  function persistAppend(item) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.appendFileSync(filePath, `${JSON.stringify(item)}\n`);
    } catch {}
  }

  function rewrite() {
    try {
      fs.writeFileSync(filePath, items.map((m) => JSON.stringify(m)).join("\n") + "\n");
    } catch {}
  }

  function compactIfNeeded() {
    if (items.length <= maxPersistedLines) return;
    items = items.slice(-Math.floor(maxPersistedLines / 2));
    rewrite();
  }

  loadFromDisk();

  return {
    filePath,

    append(role, text, extra) {
      const item = { role, text: String(text || ""), ts: Date.now(), ...(extra || {}) };
      items.push(item);
      persistAppend(item);
      compactIfNeeded();
      return item;
    },

    // Streaming edit: update the persisted text of the message with `mid`
    // (rewrites the tail file lazily — edits are rare relative to appends).
    // Returns the updated item (so callers can route by its role) or null.
    updateByMid(mid, text) {
      for (let i = items.length - 1; i >= 0; i--) {
        if (items[i].mid === mid) {
          items[i] = { ...items[i], text: String(text || "") };
          rewrite();
          return items[i];
        }
      }
      return null;
    },

    all() {
      return items.slice();
    },

    clear() {
      items = [];
      try { fs.unlinkSync(filePath); } catch {}
    },

    size() {
      return items.length;
    },
  };
}

module.exports = { createRelayHistory, FILE_NAME, MAX_PERSISTED_LINES };
