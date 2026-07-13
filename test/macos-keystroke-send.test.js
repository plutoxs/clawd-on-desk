"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert");

const initMacKeystrokeSend = require("../src/macos-keystroke-send");
const { sanitizeLine, appleScriptString, classifyOsaError } = require("../src/macos-keystroke-send").__test;

describe("macos-keystroke pure helpers", () => {
  it("sanitizeLine collapses newlines and strips control chars", () => {
    assert.equal(sanitizeLine("a\nb\r\nc"), "a b c");
    assert.equal(sanitizeLine("x\x03y\x1by"), "xyy");
    assert.equal(sanitizeLine("z".repeat(20), 5), "zzzzz");
  });

  it("appleScriptString escapes backslash and quote", () => {
    assert.equal(appleScriptString('say "hi"'), '"say \\"hi\\""');
    assert.equal(appleScriptString("a\\b"), '"a\\\\b"');
    assert.equal(appleScriptString("plain"), '"plain"');
  });

  it("classifyOsaError detects the missing-accessibility case", () => {
    assert.equal(classifyOsaError("osascript is not allowed assistive access.", null), "no-accessibility");
    assert.equal(classifyOsaError("", new Error("... -1719 ...")), "no-accessibility");
    assert.equal(classifyOsaError("Accessibility not enabled", null), "no-accessibility");
    assert.equal(classifyOsaError("command timed out", null), "timeout");
    assert.equal(classifyOsaError("some other error", null), "keystroke-failed");
  });
});

// Fake execFile so send() runs without touching a real osascript.
function makeHarness({ fail = null } = {}) {
  const calls = [];
  const execFileImpl = (cmd, args, opts, cb) => {
    calls.push({ cmd, args });
    if (fail) return cb(new Error(fail), "", fail);
    cb(null, "", "");
  };
  return { api: initMacKeystrokeSend({ execFileImpl, focusSettleMs: 0 }), calls };
}

describe("macos-keystroke send()", () => {
  const isMac = process.platform === "darwin";

  it("isAvailable reflects macOS", () => {
    assert.equal(initMacKeystrokeSend({}).isAvailable(), isMac);
  });

  it("empty text short-circuits", async () => {
    const { api } = makeHarness();
    const r = await api.send({ text: "   " });
    if (isMac) assert.equal(r.status, "empty");
    else assert.equal(r.status, "unsupported-platform");
  });

  if (isMac) {
    it("focuses first, then keystrokes the line + Return", async () => {
      const { api, calls } = makeHarness();
      const order = [];
      const r = await api.send({ text: "继续", focus: async () => order.push("focus") });
      order.push("keystroke");
      assert.equal(r.ok, true);
      assert.deepEqual(order, ["focus", "keystroke"]);
      const script = calls[0].args[1];
      assert.match(script, /System Events/);
      assert.match(script, /keystroke "继续"/);
      assert.match(script, /key code 36/); // Return
    });

    it("omits Return when submit=false", async () => {
      const { api, calls } = makeHarness();
      await api.send({ text: "draft", submit: false });
      assert.doesNotMatch(calls[0].args[1], /key code 36/);
    });

    it("maps a permission failure to no-accessibility", async () => {
      const { api } = makeHarness({ fail: "not allowed assistive access" });
      const r = await api.send({ text: "hi" });
      assert.equal(r.ok, false);
      assert.equal(r.status, "no-accessibility");
    });
  }
});
