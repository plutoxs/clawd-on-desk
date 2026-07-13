"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert");

const {
  splitStreamCursor,
  appendedDelta,
  revealTokens,
  revealStepMs,
} = require("../src/chat-stream-anim");

describe("splitStreamCursor", () => {
  it("strips the gateway's default ' ▉' cursor and flags streaming", () => {
    assert.deepStrictEqual(splitStreamCursor("你好，我在 ▉"), { text: "你好，我在", streaming: true });
  });
  it("handles other block-element glyphs and no leading space", () => {
    assert.deepStrictEqual(splitStreamCursor("partial█"), { text: "partial", streaming: true });
    assert.deepStrictEqual(splitStreamCursor("thin ▏"), { text: "thin", streaming: true });
  });
  it("leaves final (cursorless) text untouched", () => {
    assert.deepStrictEqual(splitStreamCursor("完整回复。"), { text: "完整回复。", streaming: false });
    assert.deepStrictEqual(splitStreamCursor(""), { text: "", streaming: false });
  });
  it("only strips at the very end", () => {
    const mid = "块字符 ▉ 出现在中间";
    assert.deepStrictEqual(splitStreamCursor(mid), { text: mid, streaming: false });
  });
});

describe("appendedDelta", () => {
  it("returns the appended tail for pure-append growth", () => {
    assert.strictEqual(appendedDelta("你好", "你好，世界"), "，世界");
    assert.strictEqual(appendedDelta("", "first"), "first");
  });
  it("returns null for rewrites, shrinks and no-ops", () => {
    assert.strictEqual(appendedDelta("abc", "abX"), null);
    assert.strictEqual(appendedDelta("abc", "ab"), null);
    assert.strictEqual(appendedDelta("abc", "abc"), null);
  });
});

describe("revealTokens", () => {
  it("splits CJK per character and latin per word, whitespace as space runs", () => {
    const tokens = revealTokens("好的 sure 啦");
    assert.deepStrictEqual(tokens, [
      { text: "好", space: false },
      { text: "的", space: false },
      { text: " ", space: true },
      { text: "sure", space: false },
      { text: " ", space: true },
      { text: "啦", space: false },
    ]);
  });
  it("keeps punctuation attached to latin words and round-trips the text", () => {
    const src = "Done! 收到，continue…\nnext";
    const tokens = revealTokens(src);
    assert.strictEqual(tokens.map((t) => t.text).join(""), src);
  });
  it("returns [] for empty input", () => {
    assert.deepStrictEqual(revealTokens(""), []);
  });
});

describe("revealStepMs", () => {
  it("keeps the base cadence for short deltas", () => {
    assert.strictEqual(revealStepMs(3), 30);
  });
  it("compresses so long deltas finish within the budget", () => {
    assert.strictEqual(revealStepMs(140), 3);
    assert.ok(revealStepMs(140) * 140 <= 420);
  });
  it("tolerates zero/garbage counts", () => {
    assert.strictEqual(revealStepMs(0), 30);
    assert.strictEqual(revealStepMs(NaN), 30);
  });
});
