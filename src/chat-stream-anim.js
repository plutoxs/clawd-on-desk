"use strict";

// Streaming-reveal helpers for the pet chat: pure logic for the "premium cute"
// output animation (word/char soft-reveal + paw caret), shared by the direct
// brain's token deltas and the Hermes relay's edit-streamed frames.
// DOM-free — chat-renderer.js owns the span/caret painting; this module owns
// cursor stripping, delta detection, token splitting and stagger timing so
// they stay unit-testable in Node.

(function chatStreamAnim(root) {
  // The gateway appends a terminal-style block cursor (config `streaming.cursor`,
  // default " ▉") to every mid-stream edit and strips it from the final one —
  // its presence IS the "still streaming" signal. We strip the glyph (any
  // block-element flavor) and render our own caret instead.
  const CURSOR_RE = /\s*[█-▏]$/;

  function splitStreamCursor(text) {
    const raw = String(text || "");
    const stripped = raw.replace(CURSOR_RE, "");
    return { text: stripped, streaming: stripped !== raw };
  }

  // Streamed frames grow by appending; anything else (rewrites, tool-progress
  // rewordings) returns null and the caller repaints without a reveal.
  function appendedDelta(prev, next) {
    const a = String(prev || "");
    const b = String(next || "");
    if (b.length <= a.length || !b.startsWith(a)) return null;
    return b.slice(a.length);
  }

  // Reveal units: whitespace runs pass through as plain text; CJK reveals per
  // character (a whole Chinese sentence fading as one block reads cheap),
  // everything else per word.
  const TOKEN_RE = /(\s+)|([　-〿぀-ヿ㐀-䶿一-鿿가-힯豈-﫿＀-￯])|([^\s　-〿぀-ヿ㐀-䶿一-鿿가-힯豈-﫿＀-￯]+)/g;

  function revealTokens(text) {
    const out = [];
    const s = String(text || "");
    let m;
    TOKEN_RE.lastIndex = 0;
    while ((m = TOKEN_RE.exec(s))) {
      out.push({ text: m[0], space: Boolean(m[1]) });
    }
    return out;
  }

  // Per-unit stagger: a fixed cadence for short deltas, compressed so a big
  // 0.8s relay chunk still finishes revealing before the next frame lands.
  function revealStepMs(unitCount, { stepMs = 30, maxTotalMs = 420 } = {}) {
    const n = Math.max(1, Number(unitCount) || 0);
    return Math.min(stepMs, maxTotalMs / n);
  }

  const api = { splitStreamCursor, appendedDelta, revealTokens, revealStepMs };

  if (typeof module === "object" && module.exports) {
    module.exports = api;
  } else if (root && typeof root === "object") {
    root.ClawdChatStreamAnim = api;
  }
})(typeof window !== "undefined" ? window : (typeof self !== "undefined" ? self : globalThis));
