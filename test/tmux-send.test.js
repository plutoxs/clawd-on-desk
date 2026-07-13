"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert");

const initTmuxSend = require("../src/tmux-send");
const {
  sanitizeLine,
  buildTmuxSocketArgs,
  panePidCandidates,
  parseTmuxPidsFromPs,
  parsePaneId,
} = require("../src/tmux-send").__test;

describe("tmux-send pure helpers", () => {
  it("sanitizeLine collapses newlines and strips control chars", () => {
    assert.equal(sanitizeLine("a\nb\r\nc"), "a b c");
    assert.equal(sanitizeLine("x\x03y\x1by"), "xyy");
    assert.equal(sanitizeLine("z".repeat(20), 5), "zzzzz");
  });

  it("buildTmuxSocketArgs handles path / name / default", () => {
    assert.deepEqual(buildTmuxSocketArgs("/tmp/tmux-501/default"), ["-S", "/tmp/tmux-501/default"]);
    assert.deepEqual(buildTmuxSocketArgs("work"), ["-L", "work"]);
    assert.deepEqual(buildTmuxSocketArgs("default"), []);
    assert.deepEqual(buildTmuxSocketArgs(""), []);
  });

  it("panePidCandidates finds the shell PID just before a tmux server", () => {
    // chain: agent(100) → shell(200) → tmux(300)
    const tmuxPids = new Set([300]);
    assert.deepEqual(panePidCandidates([100, 200, 300], tmuxPids), [200]);
  });

  it("panePidCandidates ignores chains without tmux", () => {
    assert.deepEqual(panePidCandidates([100, 200], new Set([999])), []);
  });

  it("parseTmuxPidsFromPs extracts tmux pids by comm basename", () => {
    const out = "  300 tmux\n 301 /usr/bin/tmux\n 200 node\n";
    const pids = parseTmuxPidsFromPs(out);
    assert.ok(pids.has(300) && pids.has(301) && !pids.has(200));
  });

  it("parsePaneId matches a pane pid to its pane id", () => {
    const out = "200 %3\n201 %4\n";
    assert.equal(parsePaneId(out, [201]), "%4");
    assert.equal(parsePaneId(out, [999]), null);
  });
});

// Fake execFile / fs so we can drive the whole send() flow without a real tmux.
function makeHarness({ psOut, panesOut, tmuxBin = "/opt/homebrew/bin/tmux", failOn = null }) {
  const calls = [];
  const execFileImpl = (cmd, args, opts, cb) => {
    calls.push({ cmd, args });
    const done = (err, stdout) => cb(err, stdout);
    if (failOn && `${cmd} ${args.join(" ")}`.includes(failOn)) return done(new Error("boom"), "");
    if (cmd === "ps") return done(null, psOut);
    if (cmd.endsWith("tmux") && args.includes("list-panes")) return done(null, panesOut);
    if (cmd.endsWith("tmux") && args.includes("send-keys")) return done(null, "");
    return done(null, "");
  };
  const fsImpl = { statSync: (p) => ({ isFile: () => p === tmuxBin }) };
  return { api: initTmuxSend({ execFileImpl, fsImpl }), calls };
}

describe("tmux-send send()", () => {
  it("resolves the pane and issues send-keys literal + Enter", async () => {
    const { api, calls } = makeHarness({
      psOut: "100 node\n200 zsh\n300 tmux\n",
      panesOut: "200 %2\n",
    });
    const result = await api.send({ pidChain: [100, 200, 300], tmuxSocket: "default", text: "继续" });
    assert.equal(result.ok, true);
    assert.equal(result.paneId, "%2");
    const sendKeys = calls.filter((c) => c.args.includes("send-keys"));
    assert.equal(sendKeys.length, 2);
    assert.ok(sendKeys[0].args.includes("-l") && sendKeys[0].args.includes("继续"));
    assert.ok(sendKeys[1].args.includes("Enter"));
  });

  it("does not press Enter when submit=false", async () => {
    const { api, calls } = makeHarness({ psOut: "200 zsh\n300 tmux\n", panesOut: "200 %2\n" });
    const result = await api.send({ pidChain: [200, 300], text: "draft", submit: false });
    assert.equal(result.ok, true);
    assert.equal(calls.filter((c) => c.args.includes("send-keys")).length, 1);
  });

  it("reports not-tmux when the chain has no tmux server", async () => {
    const { api } = makeHarness({ psOut: "100 node\n200 zsh\n", panesOut: "" });
    const result = await api.send({ pidChain: [100, 200], text: "x" });
    assert.equal(result.ok, false);
    assert.equal(result.status, "not-tmux");
  });

  it("reports empty for blank text", async () => {
    const { api } = makeHarness({ psOut: "", panesOut: "" });
    const result = await api.send({ pidChain: [1, 2], text: "   " });
    assert.equal(result.status, "empty");
  });

  it("reports no-tmux-pane when list-panes has no match", async () => {
    const { api } = makeHarness({ psOut: "200 zsh\n300 tmux\n", panesOut: "999 %9\n" });
    const result = await api.send({ pidChain: [200, 300], text: "x" });
    assert.equal(result.status, "no-tmux-pane");
  });

  it("isAvailable reflects tmux binary presence", () => {
    const present = initTmuxSend({ fsImpl: { statSync: () => ({ isFile: () => true }) } });
    assert.equal(present.isAvailable(), process.platform !== "win32");
    const absent = initTmuxSend({ fsImpl: { statSync: () => { throw new Error("nope"); } } });
    assert.equal(absent.isAvailable(), false);
  });
});
