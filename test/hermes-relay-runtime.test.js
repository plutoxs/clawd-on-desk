"use strict";

const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const net = require("net");
const crypto = require("crypto");

const { initHermesRelay } = require("../src/hermes-relay");
const { createRelayWsServer, CLOSE_UNAUTHORIZED } = require("../src/hermes-relay/ws-server");
const { makeUpgradeToken } = require("../src/hermes-relay/token");
const { OPCODE, encodeCloseFrame, createFrameParser } = require("../src/hermes-relay/ws-frame");
const { createRelayHistory } = require("../src/hermes-relay/relay-history");

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "hermes-relay-"));
}

let nextPort = 24500 + (process.pid % 500);
function freshPort() {
  nextPort += 1;
  return nextPort;
}

// Minimal WS *client* imitating the gateway's `websockets` library: performs
// the upgrade, sends masked frames, parses server frames with the shared codec.
function gatewayClient({ port, token }) {
  const socket = net.connect(port, "127.0.0.1");
  const frames = [];
  const waiting = [];
  const closes = [];
  let established = false;
  let closeCode = null;
  let buffered = Buffer.alloc(0);

  const parser = createFrameParser({
    onMessage(opcode, payload) {
      if (opcode === OPCODE.TEXT) {
        for (const line of payload.toString("utf8").split("\n")) {
          if (!line.trim()) continue;
          const frame = JSON.parse(line);
          const waiter = waiting.shift();
          if (waiter) waiter(frame);
          else frames.push(frame);
        }
      } else if (opcode === OPCODE.CLOSE) {
        closeCode = payload.length >= 2 ? payload.readUInt16BE(0) : null;
        for (const cb of closes.splice(0)) cb(closeCode);
      }
    },
    onError() {},
  });

  const key = crypto.randomBytes(16).toString("base64");
  const ready = new Promise((resolve, reject) => {
    socket.on("connect", () => {
      socket.write(
        `GET /relay HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n` +
          "Upgrade: websocket\r\nConnection: Upgrade\r\n" +
          `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n` +
          (token ? `Authorization: Bearer ${token}\r\n` : "") +
          "\r\n"
      );
    });
    socket.on("data", (chunk) => {
      if (established) { parser(chunk); return; }
      buffered = Buffer.concat([buffered, chunk]);
      const headerEnd = buffered.indexOf("\r\n\r\n");
      if (headerEnd < 0) return;
      const header = buffered.subarray(0, headerEnd).toString("utf8");
      const rest = buffered.subarray(headerEnd + 4);
      established = true;
      if (!/HTTP\/1\.1 101/.test(header)) { reject(new Error(`upgrade failed: ${header.split("\r\n")[0]}`)); return; }
      resolve(header);
      if (rest.length) parser(rest);
    });
    socket.on("error", reject);
  });

  function sendMasked(opcode, payloadBuf) {
    const maskKey = crypto.randomBytes(4);
    const len = payloadBuf.length;
    let header;
    if (len < 126) header = Buffer.from([0x80 | opcode, 0x80 | len]);
    else {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 126;
      header.writeUInt16BE(len, 2);
    }
    const masked = Buffer.alloc(len);
    for (let i = 0; i < len; i++) masked[i] = payloadBuf[i] ^ maskKey[i & 3];
    socket.write(Buffer.concat([header, maskKey, masked]));
  }

  return {
    ready,
    socket,
    sendJson(frame) { sendMasked(OPCODE.TEXT, Buffer.from(JSON.stringify(frame) + "\n", "utf8")); },
    ping(payload = "hb") { sendMasked(OPCODE.PING, Buffer.from(payload)); },
    nextFrame(timeoutMs = 2000) {
      if (frames.length) return Promise.resolve(frames.shift());
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("nextFrame timeout")), timeoutMs);
        waiting.push((frame) => { clearTimeout(timer); resolve(frame); });
      });
    },
    waitClose(timeoutMs = 2000) {
      if (closeCode !== null) return Promise.resolve(closeCode);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("close timeout")), timeoutMs);
        closes.push((code) => { clearTimeout(timer); resolve(code); });
      });
    },
    end() { try { socket.destroy(); } catch {} },
  };
}

describe("hermes-relay ws-server (real TCP loopback)", () => {
  let server;
  afterEach(() => { if (server) { server.stop(); server = null; } });

  it("completes the upgrade handshake and answers hello with a descriptor via runtime", async () => {
    const dir = tmpDir();
    const port = freshPort();
    const relay = initHermesRelay({ userDataDir: dir, port });
    server = { stop: () => relay.stop() };
    assert.equal(await relay.start(), true);

    const client = gatewayClient({ port });
    const header = await client.ready;
    assert.match(header, /sec-websocket-accept/i);

    client.sendJson({ type: "hello", platform: "clawd", botId: "" });
    const descriptor = await client.nextFrame();
    assert.equal(descriptor.type, "descriptor");
    assert.equal(descriptor.descriptor.platform, "clawd");
    assert.equal(relay.isConnected(), true);
    client.end();
  });

  it("rejects a bad bearer token with close 4401 when a secret is configured", async () => {
    const port = freshPort();
    server = createRelayWsServer({ port, getSecrets: () => ["real-secret"] });
    await server.start();

    const bad = gatewayClient({ port, token: makeUpgradeToken("gw", "wrong-secret", {}) });
    await bad.ready;
    assert.equal(await bad.waitClose(), CLOSE_UNAUTHORIZED);
    bad.end();

    const good = gatewayClient({ port, token: makeUpgradeToken("gw", "real-secret", {}) });
    await good.ready;
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(server.hasConnection(), true);
    assert.equal(server.getConnection().remoteAuth.verified, true);
    good.end();
  });

  it("accepts an unauthenticated upgrade when no secret is configured", async () => {
    const port = freshPort();
    server = createRelayWsServer({ port, getSecrets: () => [] });
    await server.start();
    const client = gatewayClient({ port });
    await client.ready;
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(server.hasConnection(), true);
    client.end();
  });

  it("answers ping with pong (gateway keepalive)", async () => {
    const port = freshPort();
    server = createRelayWsServer({ port });
    await server.start();
    const client = gatewayClient({ port });
    await client.ready;
    const pong = new Promise((resolve) => {
      const parser = createFrameParser({
        onMessage(opcode, payload) { if (opcode === OPCODE.PONG) resolve(payload.toString()); },
        onError() {},
      });
      // piggyback on the raw socket: frames already parsed by client's parser
      // won't include PONG (client parser drops it), so listen separately.
      client.socket.on("data", parser);
    });
    client.ping("hb-1");
    assert.equal(await pong, "hb-1");
    client.end();
  });

  it("a second gateway socket supersedes the first", async () => {
    const port = freshPort();
    server = createRelayWsServer({ port });
    await server.start();
    const first = gatewayClient({ port });
    await first.ready;
    const second = gatewayClient({ port });
    await second.ready;
    const firstClose = await first.waitClose();
    assert.equal(firstClose, 1001);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(server.hasConnection(), true);
    first.end();
    second.end();
  });
});

describe("hermes-relay runtime (turn/approval state machine)", () => {
  let relay;
  let client;
  let ui;
  let port;

  beforeEach(async () => {
    port = freshPort();
    relay = initHermesRelay({ userDataDir: tmpDir(), port });
    ui = [];
    relay.onUiEvent((name, payload) => ui.push({ name, payload }));
    await relay.start();
    client = gatewayClient({ port });
    await client.ready;
    client.sendJson({ type: "hello", platform: "clawd", botId: "" });
    await client.nextFrame(); // descriptor
  });

  afterEach(() => {
    if (client) client.end();
    if (relay) relay.stop();
  });

  function uiNames() {
    return ui.map((e) => e.name);
  }

  it("user message → inbound frame + turn-start; assistant send ends the turn", async () => {
    assert.equal(relay.sendUserMessage("在忙什么?"), true);
    const inbound = await client.nextFrame();
    assert.equal(inbound.type, "inbound");
    assert.equal(inbound.event.text, "在忙什么?");
    assert.ok(uiNames().includes("turn-start"));
    assert.equal(relay.isRunning(), true);

    client.sendJson({
      type: "outbound",
      requestId: "r1",
      action: { op: "send", chat_id: "pet", content: "刚睡醒~", reply_to: inbound.event.message_id, metadata: { notify: true } },
    });
    const result = await client.nextFrame();
    assert.equal(result.type, "outbound_result");
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(uiNames().includes("relay-asst"));
    assert.ok(uiNames().includes("turn-done"));
    assert.equal(relay.isRunning(), false);
    const hist = relay.getHistory();
    assert.equal(hist[0].role, "user");
    assert.equal(hist[1].role, "asst");
    assert.equal(hist[1].text, "刚睡醒~");
  });

  it("system notices render as syslines and do not end the turn", async () => {
    relay.sendUserMessage("hi");
    await client.nextFrame();
    client.sendJson({
      type: "outbound",
      requestId: "r2",
      action: { op: "send", chat_id: "pet", content: "ℹ compaction raised", reply_to: null, metadata: { user_id: "owner" } },
    });
    await client.nextFrame();
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(uiNames().includes("relay-sys"));
    assert.equal(relay.isRunning(), true);
  });

  it("approval prompt → relay-approval; resolveApproval replies with the keyword", async () => {
    relay.sendUserMessage("chmod 777 something");
    await client.nextFrame();
    const APPROVAL =
      "⚠️ **Dangerous command requires approval:**\n```\nchmod 777 /tmp/x\n```\nReason: world/other-writable permissions\n\nReply `/approve` … or `/deny` to cancel.";
    client.sendJson({ type: "outbound", requestId: "r3", action: { op: "send", chat_id: "pet", content: APPROVAL } });
    await client.nextFrame();
    await new Promise((r) => setTimeout(r, 20));
    const appr = ui.find((e) => e.name === "relay-approval");
    assert.ok(appr);
    assert.equal(appr.payload.command, "chmod 777 /tmp/x");

    assert.equal(relay.resolveApproval(appr.payload.id, "deny"), true);
    const reply = await client.nextFrame();
    assert.equal(reply.type, "inbound");
    assert.equal(reply.event.text, "/deny");
    assert.ok(ui.some((e) => e.name === "approval-resolved" && e.payload.decision === "deny"));
  });

  it("resolveApproval refuses unknown ids and bad choices", async () => {
    assert.equal(relay.resolveApproval("nope", "deny"), false);
    relay.sendUserMessage("x");
    await client.nextFrame();
    const APPROVAL = "⚠️ **Dangerous command requires approval:**\n```\nrm -rf /tmp/y\n```\nReason: recursive delete\n\nReply `/approve` or `/deny`.";
    client.sendJson({ type: "outbound", requestId: "r4", action: { op: "send", chat_id: "pet", content: APPROVAL } });
    await client.nextFrame();
    await new Promise((r) => setTimeout(r, 20));
    const appr = ui.find((e) => e.name === "relay-approval");
    assert.equal(relay.resolveApproval(appr.payload.id, "not-a-choice"), false);
  });

  it("edits update history in place", async () => {
    relay.sendUserMessage("stream something");
    const inbound = await client.nextFrame();
    client.sendJson({
      type: "outbound",
      requestId: "r5",
      action: { op: "send", chat_id: "pet", content: "第一", reply_to: inbound.event.message_id, metadata: { notify: true } },
    });
    const result = await client.nextFrame();
    const mid = result.result.message_id;
    client.sendJson({ type: "outbound", requestId: "r6", action: { op: "edit", message_id: mid, content: "第一段更新了" } });
    await client.nextFrame();
    await new Promise((r) => setTimeout(r, 20));
    const asst = relay.getHistory().find((m) => m.mid === mid);
    assert.equal(asst.text, "第一段更新了");
    assert.ok(ui.some((e) => e.name === "relay-asst-edit" && e.payload.text === "第一段更新了"));
  });

  it("sendUserMessage with media rides media_urls/media_types and message_type photo", async () => {
    assert.equal(relay.sendUserMessage("看这张图", [{ path: "/tmp/a.png", mime: "image/png" }]), true);
    const frame = await client.nextFrame();
    assert.equal(frame.type, "inbound");
    assert.deepStrictEqual(frame.event.media_urls, ["/tmp/a.png"]);
    assert.deepStrictEqual(frame.event.media_types, ["image/png"]);
    assert.equal(frame.event.message_type, "photo");
    const last = relay.getHistory()[relay.getHistory().length - 1];
    assert.deepStrictEqual(last.media, ["/tmp/a.png"]);
    // mixed attachments downgrade the message-level type to document
    assert.equal(relay.sendUserMessage("", [
      { path: "/tmp/b.png", mime: "image/png" },
      { path: "/tmp/c.pdf", mime: "application/pdf" },
    ]), true);
    const mixed = await client.nextFrame();
    assert.equal(mixed.event.message_type, "document");
    assert.equal(mixed.event.text, "");
  });

  it("tool-progress bubble (sys send + edits) stays sys, updates in place, keeps the turn open", async () => {
    relay.sendUserMessage("run something");
    await client.nextFrame();
    // Progress bubble: a plain send with no notify metadata → classified sys.
    client.sendJson({
      type: "outbound",
      requestId: "rp1",
      action: { op: "send", chat_id: "pet", content: "📚 Reading skill hermes-agent", reply_to: null, metadata: { user_id: "owner" } },
    });
    const sent = await client.nextFrame();
    const mid = sent.result.message_id;
    // The gateway accumulates tool lines by editing the same message.
    client.sendJson({
      type: "outbound",
      requestId: "rp2",
      action: { op: "edit", message_id: mid, content: "📚 Reading skill hermes-agent\n💻 terminal\n```\ncd /tmp && ls\n```" },
    });
    await client.nextFrame();
    await new Promise((r) => setTimeout(r, 20));
    const entry = relay.getHistory().find((m) => m.mid === mid);
    assert.equal(entry.role, "sys");
    assert.ok(entry.text.includes("💻 terminal"));
    assert.ok(ui.some((e) => e.name === "relay-sys" && e.payload.mid === mid));
    assert.ok(ui.some((e) => e.name === "relay-sys-edit" && e.payload.mid === mid));
    assert.ok(!ui.some((e) => e.name === "relay-asst-edit" && e.payload.mid === mid),
      "progress edits must not paint as assistant replies");
    assert.equal(relay.isRunning(), true, "progress edits must not end the turn");
  });

  it("proactive assistant message (no open turn) goes to the proactive sink", async () => {
    const proactive = [];
    relay.onProactive((p) => proactive.push(p));
    client.sendJson({
      type: "outbound",
      requestId: "r7",
      action: { op: "send", chat_id: "pet", content: "⏰ 该喝水了!", reply_to: null, metadata: { notify: true } },
    });
    await client.nextFrame();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(proactive.length, 1);
    assert.equal(proactive[0].kind, "assistant");
    assert.equal(proactive[0].text, "⏰ 该喝水了!");
    assert.ok(!uiNames().includes("turn-done"));
  });

  it("stopTurn sends interrupt_inbound and aborts the turn", async () => {
    relay.sendUserMessage("long task");
    await client.nextFrame();
    assert.equal(relay.stopTurn(), true);
    const frame = await client.nextFrame();
    assert.equal(frame.type, "interrupt_inbound");
    assert.equal(frame.session_key, "agent:main:relay:dm:pet");
    assert.ok(uiNames().includes("turn-aborted"));
    assert.equal(relay.isRunning(), false);
  });

  it("gateway disconnect mid-turn unlocks the UI and denies pending approvals", async () => {
    relay.sendUserMessage("hello?");
    await client.nextFrame();
    const APPROVAL = "⚠️ **Dangerous command requires approval:**\n```\nkill -9 -1\n```\nReason: kill all processes\n\nReply `/approve` or `/deny`.";
    client.sendJson({ type: "outbound", requestId: "r8", action: { op: "send", chat_id: "pet", content: APPROVAL } });
    await client.nextFrame();
    await new Promise((r) => setTimeout(r, 20));
    client.socket.write(encodeCloseFrame(1001, "gateway restart"));
    client.end();
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(relay.isConnected(), false);
    assert.ok(ui.some((e) => e.name === "turn-error"));
    assert.ok(ui.some((e) => e.name === "approval-resolved" && e.payload.reason === "disconnected"));
    assert.ok(ui.some((e) => e.name === "relay-status" && e.payload.connected === false));
  });

  it("sendUserMessage returns false when the gateway is not connected", async () => {
    client.socket.destroy();
    const deadline = Date.now() + 2000;
    while (relay.isConnected() && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(relay.isConnected(), false);
    assert.equal(relay.sendUserMessage("anyone?"), false);
  });
});

describe("hermes-relay history", () => {
  it("persists across instances and updates by mid", () => {
    const dir = tmpDir();
    const h1 = createRelayHistory({ dir });
    h1.append("user", "你好");
    h1.append("asst", "喵", { mid: "m1" });
    h1.updateByMid("m1", "喵喵");
    const h2 = createRelayHistory({ dir });
    assert.equal(h2.size(), 2);
    assert.equal(h2.all()[1].text, "喵喵");
    h2.clear();
    assert.equal(createRelayHistory({ dir }).size(), 0);
  });

  it("compacts past the persisted-line cap", () => {
    const dir = tmpDir();
    const h = createRelayHistory({ dir, maxPersistedLines: 10 });
    for (let i = 0; i < 12; i++) h.append("user", `m${i}`);
    assert.ok(h.size() <= 10);
    assert.equal(h.all()[h.size() - 1].text, "m11");
  });

  it("ignores malformed lines on load", () => {
    const dir = tmpDir();
    const h = createRelayHistory({ dir });
    h.append("user", "ok");
    fs.appendFileSync(h.filePath, "not-json\n{\"role\":\"weird\",\"text\":1}\n");
    const reloaded = createRelayHistory({ dir });
    assert.equal(reloaded.size(), 1);
  });
});
