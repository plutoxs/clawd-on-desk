"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert");

const {
  createRelayProtocol,
  parseApprovalPrompt,
  approvalReplyFor,
  classifySend,
  DESCRIPTOR,
  SESSION_KEY,
} = require("../src/hermes-relay/protocol");

// The exact in-chat approval prompt captured from the real gateway
// (plan-pet-assistant-capabilities.md §11.4).
const APPROVAL_SAMPLE =
  "⚠️ **Dangerous command requires approval:**\n" +
  "```\nchmod 777 /tmp/clawd-spike-test2.txt\n```\n" +
  "Reason: world/other-writable permissions\n\n" +
  "Reply `/approve` to execute, `/approve session` to approve this pattern for the session, " +
  "`/approve always` to approve permanently, or `/deny` to cancel.";

// Fake ws-server connection: captures sent frames, lets tests inject frames.
function fakeConnection() {
  const sent = [];
  const frameCbs = [];
  const closeCbs = [];
  return {
    sent,
    sendJson(frame) { sent.push(frame); return true; },
    onFrame(cb) { frameCbs.push(cb); },
    onClose(cb) { closeCbs.push(cb); },
    inject(frame) { for (const cb of frameCbs) cb(frame); },
    closeFromRemote() { for (const cb of closeCbs) cb(); },
  };
}

function attachEvents() {
  const events = [];
  const protocol = createRelayProtocol({
    onEvent: (name, payload) => events.push({ name, payload }),
  });
  const conn = fakeConnection();
  protocol.attach(conn);
  return { protocol, conn, events };
}

describe("hermes-relay approval prompt parsing", () => {
  it("parses the real gateway sample", () => {
    const parsed = parseApprovalPrompt(APPROVAL_SAMPLE);
    assert.ok(parsed);
    assert.equal(parsed.command, "chmod 777 /tmp/clawd-spike-test2.txt");
    assert.equal(parsed.reason, "world/other-writable permissions");
  });

  it("returns null for ordinary messages", () => {
    assert.equal(parseApprovalPrompt("你好，我是 Hermes"), null);
    assert.equal(parseApprovalPrompt(""), null);
  });

  it("still matches when the code fence carries a language tag", () => {
    const parsed = parseApprovalPrompt(
      "⚠️ **Dangerous command requires approval:**\n```bash\nrm -rf build\n```\nReason: recursive delete\n\nReply `/approve`…",
    );
    assert.equal(parsed.command, "rm -rf build");
  });

  it("survives a missing code fence (falls back to raw)", () => {
    const parsed = parseApprovalPrompt("⚠️ Dangerous command requires approval: something odd");
    assert.ok(parsed);
    assert.equal(parsed.command, "");
    assert.ok(parsed.raw.includes("something odd"));
  });

  it("maps approval choices onto gateway reply keywords", () => {
    assert.equal(approvalReplyFor("approve"), "/approve");
    assert.equal(approvalReplyFor("approve-session"), "/approve session");
    assert.equal(approvalReplyFor("approve-always"), "/approve always");
    assert.equal(approvalReplyFor("deny"), "/deny");
    assert.equal(approvalReplyFor("nonsense"), null);
  });
});

describe("hermes-relay send classification", () => {
  it("notify metadata → assistant", () => {
    assert.equal(classifySend({ content: "hi", metadata: { notify: true } }).kind, "assistant");
  });
  it("reply_to → assistant", () => {
    assert.equal(classifySend({ content: "hi", reply_to: "pet-msg-1", metadata: {} }).kind, "assistant");
  });
  it("bare notices → system", () => {
    assert.equal(classifySend({ content: "ℹ compaction raised", reply_to: null, metadata: { user_id: "owner" } }).kind, "system");
  });
  it("approval prompt wins over metadata", () => {
    assert.equal(classifySend({ content: APPROVAL_SAMPLE, metadata: { notify: true } }).kind, "approval");
  });
});

describe("hermes-relay protocol", () => {
  it("answers hello with the descriptor and emits connected", () => {
    const { conn, events } = attachEvents();
    conn.inject({ type: "hello", platform: "clawd", botId: "" });
    assert.deepEqual(conn.sent[0], { type: "descriptor", descriptor: DESCRIPTOR });
    assert.equal(events[0].name, "connected");
    assert.equal(DESCRIPTOR.platform, "clawd");
    assert.equal(DESCRIPTOR.supports_edit, true);
  });

  it("acks send actions with a message_id and emits the message", () => {
    const { conn, events } = attachEvents();
    conn.inject({ type: "hello" });
    conn.inject({
      type: "outbound",
      requestId: "r1",
      action: { op: "send", chat_id: "pet", content: "你好", reply_to: "pet-msg-1", metadata: { notify: true } },
    });
    const result = conn.sent.find((f) => f.type === "outbound_result");
    assert.equal(result.requestId, "r1");
    assert.equal(result.result.success, true);
    assert.ok(result.result.message_id);
    const msg = events.find((e) => e.name === "message");
    assert.equal(msg.payload.kind, "assistant");
    assert.equal(msg.payload.text, "你好");
    assert.equal(msg.payload.mid, result.result.message_id);
  });

  it("emits approval for a dangerous-command prompt", () => {
    const { conn, events } = attachEvents();
    conn.inject({ type: "hello" });
    conn.inject({ type: "outbound", requestId: "r2", action: { op: "send", chat_id: "pet", content: APPROVAL_SAMPLE } });
    const appr = events.find((e) => e.name === "approval");
    assert.ok(appr);
    assert.equal(appr.payload.command, "chmod 777 /tmp/clawd-spike-test2.txt");
  });

  it("routes edit and typing actions", () => {
    const { conn, events } = attachEvents();
    conn.inject({ type: "hello" });
    conn.inject({ type: "outbound", requestId: "r3", action: { op: "edit", message_id: "clawd-m1", content: "更新" } });
    conn.inject({ type: "outbound", requestId: "r4", action: { op: "typing", chat_id: "pet" } });
    assert.ok(events.some((e) => e.name === "message-edit" && e.payload.text === "更新"));
    assert.ok(events.some((e) => e.name === "typing"));
    assert.equal(conn.sent.filter((f) => f.type === "outbound_result").length, 2);
  });

  it("answers get_chat_info and rejects unknown ops with a structured failure", () => {
    const { conn } = attachEvents();
    conn.inject({ type: "hello" });
    conn.inject({ type: "outbound", requestId: "r5", action: { op: "get_chat_info", chat_id: "pet" } });
    conn.inject({ type: "outbound", requestId: "r6", action: { op: "follow_up", session_key: "x", kind: "y" } });
    const info = conn.sent.find((f) => f.requestId === "r5");
    assert.equal(info.result.chat_info.name, "Pet");
    const unknown = conn.sent.find((f) => f.requestId === "r6");
    assert.equal(unknown.result.success, false);
  });

  it("acks going_idle", () => {
    const { conn } = attachEvents();
    conn.inject({ type: "hello" });
    conn.inject({ type: "going_idle" });
    assert.ok(conn.sent.some((f) => f.type === "going_idle_ack"));
  });

  it("sendUserMessage builds the inbound MessageEvent with the fixed pet source", () => {
    const { protocol, conn } = attachEvents();
    conn.inject({ type: "hello" });
    const mid = protocol.sendUserMessage("在忙什么?");
    assert.ok(mid);
    const inbound = conn.sent.find((f) => f.type === "inbound");
    assert.equal(inbound.event.text, "在忙什么?");
    assert.equal(inbound.event.message_id, mid);
    assert.deepEqual(inbound.event.source, {
      platform: "clawd",
      chat_id: "pet",
      chat_type: "dm",
      chat_name: "Pet",
      user_id: "owner",
      user_name: "Owner",
      thread_id: null,
      chat_topic: null,
    });
  });

  it("refuses to send before hello and after disconnect", () => {
    const { protocol, conn, events } = attachEvents();
    assert.equal(protocol.sendUserMessage("early"), null);
    conn.inject({ type: "hello" });
    assert.ok(protocol.sendUserMessage("ok"));
    conn.closeFromRemote();
    assert.equal(protocol.isConnected(), false);
    assert.equal(protocol.sendUserMessage("late"), null);
    assert.ok(events.some((e) => e.name === "disconnected"));
  });

  it("sendInterrupt emits interrupt_inbound with the deterministic session key", () => {
    const { protocol, conn } = attachEvents();
    conn.inject({ type: "hello" });
    assert.equal(protocol.sendInterrupt(), true);
    const frame = conn.sent.find((f) => f.type === "interrupt_inbound");
    assert.equal(frame.session_key, SESSION_KEY);
    assert.equal(frame.session_key, "agent:main:relay:dm:pet");
    assert.equal(frame.chat_id, "pet");
  });

  it("forwards gateway-initiated interrupt", () => {
    const { conn, events } = attachEvents();
    conn.inject({ type: "hello" });
    conn.inject({ type: "interrupt", session_key: SESSION_KEY, reason: "user-stop" });
    const evt = events.find((e) => e.name === "interrupt");
    assert.equal(evt.payload.reason, "user-stop");
  });
});
