"use strict";

// src/macos-keystroke-send.js — Reply into a session's terminal on macOS when
// there is no tmux (tmux-send.js) and no Windows console (terminal-inject.js)
// to inject through. macOS has no public API to write another process's TTY
// input, so the only general path is synthetic keystrokes via System Events
// (AppleScript). The caller focuses the target terminal first; we then type the
// line + Return into whatever is frontmost.
//
// Caveats (surfaced as statuses, not hidden):
//  - Requires Clawd to hold Accessibility permission (System Settings →
//    Privacy & Security → Accessibility). First use fails with
//    "no-accessibility" until granted.
//  - Types into the FRONTMOST window, so a correct focus() is load-bearing;
//    a wrong/stale focus sends the text to the wrong app. Best-effort.

const { execFile: execFileDefault } = require("child_process");

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\x00-\x1f\x7f]/g;

// Single line, control chars stripped (Enter is a separate key event).
function sanitizeLine(text, maxLen = 8000) {
  let s = String(text == null ? "" : text);
  s = s.replace(/\r\n?|\n/g, " ");
  s = s.replace(CONTROL_CHARS, "");
  if (s.length > maxLen) s = s.slice(0, maxLen);
  return s;
}

// AppleScript string literal: escape backslash and double-quote only (control
// chars are already gone). Wrapped in quotes for `keystroke "..."`.
function appleScriptString(text) {
  return `"${String(text).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

// Classify osascript failure. Missing Accessibility permission is the common
// first-run case and gets its own status so the UI can guide the user.
function classifyOsaError(stderr, err) {
  const text = `${stderr || ""} ${(err && err.message) || ""}`.toLowerCase();
  if (text.includes("not allowed") || text.includes("assistive access")
    || text.includes("-1719") || text.includes("accessibility")) {
    return "no-accessibility";
  }
  if (text.includes("timed out") || text.includes("timeout")) return "timeout";
  return "keystroke-failed";
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

module.exports = function initMacKeystrokeSend(ctx = {}) {
  const execFile = ctx.execFileImpl || execFileDefault;
  const logError = typeof ctx.logError === "function" ? ctx.logError : null;
  const focusSettleMs = Number.isFinite(ctx.focusSettleMs) ? ctx.focusSettleMs : 180;

  function runOsascript(script) {
    return new Promise((resolve) => {
      try {
        execFile("osascript", ["-e", script], { timeout: 5000 }, (err, _stdout, stderr) => {
          if (err) resolve({ ok: false, status: classifyOsaError(stderr, err) });
          else resolve({ ok: true, status: "sent" });
        });
      } catch (err) {
        resolve({ ok: false, status: "keystroke-failed", message: err && err.message });
      }
    });
  }

  return {
    // Available on macOS only (osascript is always present there).
    isAvailable() {
      return process.platform === "darwin";
    },

    // Type `text` (+ Return) into the frontmost window. `focus` is an optional
    // async callback that brings the target terminal forward first — strongly
    // recommended, since keystrokes go wherever the OS focus is.
    async send({ text, submit = true, focus, maxLen } = {}) {
      if (process.platform !== "darwin") return { ok: false, status: "unsupported-platform" };
      const line = sanitizeLine(text, maxLen);
      if (!line.trim()) return { ok: false, status: "empty" };

      if (typeof focus === "function") {
        try { await focus(); } catch { /* focus best-effort */ }
        await delay(focusSettleMs); // let the terminal actually come frontmost
      }

      const parts = [
        "tell application \"System Events\"",
        `keystroke ${appleScriptString(line)}`,
        ...(submit ? ["key code 36"] : []), // 36 = Return
        "end tell",
      ];
      const result = await runOsascript(parts.join("\n"));
      if (!result.ok && logError) logError(`keystroke send failed status=${result.status}`);
      return result;
    },
  };
};

module.exports.__test = { sanitizeLine, appleScriptString, classifyOsaError };
