"use strict";

// src/transcript-reader.js — Read a tracked session's conversation out of the
// agent's transcript JSONL (Claude Code writes one per session; the hook
// reports its path as transcript_path → session.transcriptPath). Powers the
// dashboard's conversation detail view. Understands two on-disk formats,
// detected per line: Claude Code lines ({type:"user"|"assistant", message})
// and Codex rollout lines ({type:"event_msg"|"response_item", payload}).
// Defensive by design: transcript lines are an external format that shifts
// across agent versions, so unknown line types are skipped and malformed
// lines never throw.

const fsDefault = require("fs");

// Reading budget: transcripts grow to tens of MB on long sessions; the detail
// view only needs the recent conversation, so cap the bytes read from the tail
// and drop the first (possibly partial) line of the window.
const TAIL_BYTES = 1024 * 1024;
const DEFAULT_MAX_ENTRIES = 120;
const TEXT_CAP = 4000;
const TOOL_DETAIL_CAP = 200;

function firstToolDetail(input) {
  if (!input || typeof input !== "object") return "";
  for (const key of ["command", "file_path", "path", "pattern", "url", "description", "prompt", "query"]) {
    const value = input[key];
    if (typeof value === "string" && value.trim()) return value.trim().slice(0, TOOL_DETAIL_CAP);
  }
  return "";
}

function textFromContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (block && block.type === "text" && typeof block.text === "string") parts.push(block.text);
  }
  return parts.join("\n");
}

function toolsFromContent(content) {
  if (!Array.isArray(content)) return [];
  const tools = [];
  for (const block of content) {
    if (block && block.type === "tool_use" && typeof block.name === "string") {
      tools.push({ name: block.name, detail: firstToolDetail(block.input) });
    }
  }
  return tools;
}

function buildEntry(role, text, tools, timestamp, extra = {}) {
  const trimmed = (text || "").trim();
  const images = Array.isArray(extra.images) && extra.images.length ? extra.images : null;
  if (!trimmed && !(tools && tools.length) && !images) return null;
  const ts = timestamp ? Date.parse(timestamp) : NaN;
  return {
    role,
    text: trimmed.length > TEXT_CAP ? `${trimmed.slice(0, TEXT_CAP)}…` : trimmed,
    ...(tools && tools.length ? { tools } : {}),
    ...(images ? { images } : {}),
    ...(extra.meta ? { meta: true } : {}),
    ...(Number.isFinite(ts) ? { ts } : {}),
  };
}

// ── User-message cleanup ──
//
// Claude Code user lines carry CLI plumbing verbatim: slash-command
// invocations as <command-name>/<command-args> tags, their output as
// <local-command-stdout> (with terminal ANSI codes), a boilerplate
// <local-command-caveat>, injected <system-reminder> context, and pasted
// images as literal "[Image: source: /path.png]" text. None of that should
// render raw in the conversation view.

const ANSI_ESCAPE_RE = /\u001b\[[0-9;]*[A-Za-z]/g;
const IMAGE_SOURCE_RE = /\[Image: source: ([^\]]+)\]/g;

function parseUserText(rawText, timestamp) {
  const text = String(rawText || "").replace(ANSI_ESCAPE_RE, "");

  // Boilerplate-only lines: nothing user-authored inside.
  const withoutInjected = text
    .replace(/<local-command-caveat>[\s\S]*?<\/local-command-caveat>/g, "")
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "");

  // Slash-command invocation → render as the command line the user typed.
  const commandName = withoutInjected.match(/<command-name>([\s\S]*?)<\/command-name>/);
  if (commandName) {
    const args = withoutInjected.match(/<command-args>([\s\S]*?)<\/command-args>/);
    const argText = args ? args[1].trim() : "";
    const cmd = commandName[1].trim();
    return buildEntry("user", argText ? `${cmd} ${argText}` : cmd, [], timestamp);
  }

  // Slash-command output → muted meta line, not a user bubble.
  const stdout = withoutInjected.match(/<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/);
  if (stdout) {
    return buildEntry("user", stdout[1], [], timestamp, { meta: true });
  }

  // Pasted images: pull the cache path out of the text and surface it as an
  // attachment the renderer can display; the "[Image #N]" inline refs stay.
  const images = [];
  const cleaned = withoutInjected.replace(IMAGE_SOURCE_RE, (m, p) => {
    const path = p.trim();
    if (path) images.push(path);
    return "";
  });
  return buildEntry("user", cleaned, [], timestamp, { images });
}

// Codex rollout lines: event_msg carries the display conversation
// (user_message / agent_message), response_item carries the raw model items —
// only its tool calls are shown. Sub-agent output arrives as
// response_item/agent_message (with an author), which this skips, so main
// chain filtering falls out for free. function_call arguments are a JSON
// string; surface the same first-detail field as Claude tool_use inputs.
function codexToolDetail(payload) {
  if (typeof payload.arguments === "string" && payload.arguments.trim()) {
    try {
      const detail = firstToolDetail(JSON.parse(payload.arguments));
      if (detail) return detail;
    } catch {}
    return payload.arguments.trim().slice(0, TOOL_DETAIL_CAP);
  }
  if (typeof payload.input === "string" && payload.input.trim()) {
    return payload.input.trim().split("\n", 1)[0].slice(0, TOOL_DETAIL_CAP);
  }
  return "";
}

function parseCodexLine(data) {
  const payload = data.payload;
  if (!payload || typeof payload !== "object") return null;
  if (data.type === "event_msg") {
    if (payload.type === "user_message" && typeof payload.message === "string") {
      return parseUserText(payload.message, data.timestamp);
    }
    if (payload.type === "agent_message" && typeof payload.message === "string") {
      return buildEntry("assistant", payload.message, [], data.timestamp);
    }
    return null;
  }
  if (data.type === "response_item") {
    if ((payload.type === "function_call" || payload.type === "custom_tool_call") && typeof payload.name === "string") {
      return buildEntry("assistant", "", [{ name: payload.name, detail: codexToolDetail(payload) }], data.timestamp);
    }
  }
  return null;
}

// One JSONL line → display entry or null. Only main-chain user/assistant
// lines survive: sidechains (subagents), tool_result-only user turns and the
// bookkeeping line types (mode / attachment / ai-title / …) are dropped.
function parseTranscriptLine(line) {
  let data;
  try { data = JSON.parse(line); } catch { return null; }
  if (!data || typeof data !== "object") return null;
  if (data.isSidechain === true) return null;
  const type = data.type;
  if (type !== "user" && type !== "assistant") return parseCodexLine(data);
  const message = data.message;
  if (!message || typeof message !== "object") return null;

  const text = textFromContent(message.content);
  if (type === "user") return parseUserText(text, data.timestamp);
  // tool_result-only / thinking-only lines yield null here
  return buildEntry(type, text, toolsFromContent(message.content), data.timestamp);
}

function parseTranscriptText(text, { maxEntries = DEFAULT_MAX_ENTRIES } = {}) {
  const entries = [];
  for (const line of String(text || "").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const entry = parseTranscriptLine(trimmed);
    if (!entry) continue;
    // Tool-only assistant lines (one per call in Codex rollouts, one per
    // content block in Claude transcripts) fold into the preceding assistant
    // bubble instead of each becoming their own.
    const prev = entries[entries.length - 1];
    if (prev && prev.role === "assistant" && entry.role === "assistant" && !entry.text && entry.tools) {
      prev.tools = (prev.tools || []).concat(entry.tools);
      continue;
    }
    entries.push(entry);
  }
  return entries.length > maxEntries ? entries.slice(-maxEntries) : entries;
}

// Read the tail of the transcript file and parse it into display entries.
// Returns { ok:true, entries, truncated } or { ok:false, status }.
function readTranscriptTail(transcriptPath, {
  fs = fsDefault,
  maxEntries = DEFAULT_MAX_ENTRIES,
  tailBytes = TAIL_BYTES,
} = {}) {
  const filePath = typeof transcriptPath === "string" ? transcriptPath.trim() : "";
  if (!filePath) return { ok: false, status: "no-transcript" };
  let stat;
  try { stat = fs.statSync(filePath); } catch { return { ok: false, status: "not-found" }; }
  if (!stat.isFile()) return { ok: false, status: "not-found" };

  let text = "";
  let truncated = false;
  try {
    if (stat.size <= tailBytes) {
      text = fs.readFileSync(filePath, "utf8");
    } else {
      truncated = true;
      const fd = fs.openSync(filePath, "r");
      try {
        const buf = Buffer.alloc(tailBytes);
        fs.readSync(fd, buf, 0, tailBytes, stat.size - tailBytes);
        text = buf.toString("utf8");
        // Drop the first, almost certainly partial, line of the window.
        const firstNewline = text.indexOf("\n");
        if (firstNewline >= 0) text = text.slice(firstNewline + 1);
      } finally {
        try { fs.closeSync(fd); } catch {}
      }
    }
  } catch (err) {
    return { ok: false, status: "read-failed", message: err && err.message };
  }

  return { ok: true, entries: parseTranscriptText(text, { maxEntries }), truncated };
}

module.exports = {
  readTranscriptTail,
  parseTranscriptText,
  parseTranscriptLine,
  DEFAULT_MAX_ENTRIES,
  TAIL_BYTES,
};
