"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { createChatHistory, trimWindow, toApiMessages } = require("../src/pet-chat/history");
const { summarizeWorkStatus, readTextFile, createToolExecutor, looksBinary } = require("../src/pet-chat/tools");
const { createPetChatTokenStore } = require("../src/pet-chat/token-store");

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pet-chat-test-"));
}

const userMsg = (text) => ({ role: "user", content: [{ type: "text", text }] });
const toolResultMsg = { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "x" }] };

describe("history trimWindow / toApiMessages", () => {
  it("keeps last N and never starts on a tool_result", () => {
    const msgs = [userMsg("1"), userMsg("2"), toolResultMsg, userMsg("3"), userMsg("4")];
    const trimmed = trimWindow(msgs, 3);
    // window would start at tool_result → shifted past it
    assert.deepStrictEqual(trimmed.map((m) => m.content[0].type), ["text", "text"]);
  });

  it("strips thinking blocks for the API", () => {
    const api = toApiMessages([
      { role: "assistant", content: [{ type: "thinking", thinking: "..." }, { type: "text", text: "hi" }] },
    ]);
    assert.deepStrictEqual(api[0].content, [{ type: "text", text: "hi" }]);
  });

  it("persists as jsonl and reloads", () => {
    const dir = tmpDir();
    const h1 = createChatHistory({ dir });
    h1.append(userMsg("你好"));
    h1.append({ role: "assistant", content: [{ type: "text", text: "喵" }] });
    const h2 = createChatHistory({ dir });
    assert.strictEqual(h2.size(), 2);
    assert.strictEqual(h2.all()[1].content[0].text, "喵");
    h2.clear();
    assert.strictEqual(createChatHistory({ dir }).size(), 0);
  });

  it("compacts past the persisted cap", () => {
    const dir = tmpDir();
    const h = createChatHistory({ dir, maxPersistedLines: 10 });
    for (let i = 0; i < 12; i++) h.append(userMsg(String(i)));
    // append #11 trips the cap → keeps floor(10/2)=5, then #12 lands on top
    assert.strictEqual(h.size(), 6);
    assert.strictEqual(createChatHistory({ dir }).size(), 6);
  });
});

describe("tools", () => {
  it("summarizes session snapshot entries and skips headless", () => {
    const text = summarizeWorkStatus([
      { agentId: "claude-code", displayTitle: "fix bug", badge: "running", assistantLastOutput: "editing  file" },
      { agentId: "codex", headless: true },
    ]);
    assert.match(text, /共 1 个会话/);
    assert.match(text, /\[claude-code\] fix bug — running/);
    assert.match(text, /editing file/);
  });

  it("summarizes empty snapshot", () => {
    assert.match(summarizeWorkStatus([]), /没有正在跟踪/);
  });

  it("readTextFile reads, truncates, and refuses binary", () => {
    const dir = tmpDir();
    const p = path.join(dir, "a.txt");
    fs.writeFileSync(p, "hello 文件");
    assert.deepStrictEqual(readTextFile(p), { ok: true, text: "hello 文件" });

    const big = path.join(dir, "big.txt");
    fs.writeFileSync(big, "x".repeat(100));
    const truncated = readTextFile(big, { maxBytes: 10 });
    assert.match(truncated.text, /已截断/);

    const bin = path.join(dir, "b.dat");
    fs.writeFileSync(bin, Buffer.from([0, 1, 2, 3, 0, 0, 5]));
    assert.strictEqual(readTextFile(bin).ok, false);
    assert.strictEqual(readTextFile(path.join(dir, "img.png")).ok, false);
    assert.strictEqual(readTextFile(path.join(dir, "missing.txt")).ok, false);
    assert.strictEqual(looksBinary(Buffer.from("plain text")), false);
  });

  it("read_file is approval-gated; deny short-circuits without reading", async () => {
    const decisions = [];
    const exec = createToolExecutor({
      getSessionSnapshot: () => [],
      requestApproval: async (req) => { decisions.push(req.label); return "deny"; },
    });
    const result = await exec({ id: "t1", name: "read_file", input: { path: "/etc/hosts" } });
    assert.strictEqual(result.isError, true);
    assert.match(result.content, /拒绝/);
    assert.deepStrictEqual(decisions, ["/etc/hosts"]);
  });

  it("get_work_status needs no approval", async () => {
    const exec = createToolExecutor({
      getSessionSnapshot: () => [{ agentId: "claude-code", displayTitle: "t", badge: "done" }],
      requestApproval: async () => { throw new Error("should not be called"); },
    });
    const result = await exec({ id: "t2", name: "get_work_status", input: {} });
    assert.strictEqual(result.isError, false);
    assert.match(result.content, /claude-code/);
  });
});

describe("token store", () => {
  it("round-trips tokens and config, clears tokens only", async () => {
    const dir = tmpDir();
    const store = createPetChatTokenStore({ dir });
    assert.strictEqual(await store.load(), null);
    await store.save({ accessToken: "a", refreshToken: "r", expiresAt: 123 });
    await store.setConfig({ model: "claude-haiku-4-5-20251001" });
    assert.deepStrictEqual(await store.load(), { accessToken: "a", refreshToken: "r", expiresAt: 123 });
    assert.deepStrictEqual(await store.getConfig(), { model: "claude-haiku-4-5-20251001" });
    await store.clear();
    assert.strictEqual(await store.load(), null);
    assert.deepStrictEqual(await store.getConfig(), { model: "claude-haiku-4-5-20251001" });
    await assert.rejects(() => store.save({}), /refusing/);
  });
});
