"use strict";

// Hermes relay connector protocol layer (contract: hermes-agent
// docs/relay-connector-contract.md, spike record in
// docs/plans/plan-pet-assistant-capabilities.md §11.4).
//
// Frames — gateway → connector: hello, outbound{requestId, action},
// interrupt, going_idle. Connector → gateway: descriptor, inbound{event},
// outbound_result{requestId, result}, interrupt_inbound, going_idle_ack.
//
// This module is transport-agnostic and UI-agnostic: it takes a connection
// (sendJson/onFrame/onClose from ws-server.js) and emits normalized events;
// index.js maps them onto the pet-chat window and bubbles.

const CONTRACT_VERSION = 1;
const PLATFORM = "clawd";
const CHAT_ID = "pet";
// gateway/session.py build_session_key(): "clawd" is not in the Platform enum,
// so SessionSource falls back to Platform.RELAY → ns "agent:main", dm keyed by
// chat_id. Deterministic, verified against the spike gateway.
const SESSION_KEY = "agent:main:relay:dm:pet";

const DESCRIPTOR = {
  contract_version: CONTRACT_VERSION,
  platform: PLATFORM,
  label: "Clawd Desktop Pet",
  max_message_length: 0, // no limit (gateway maps 0 → its default chunking bound)
  supports_draft_streaming: false,
  supports_edit: true, // gateway edit-streams into the chat window when streaming is enabled
  supports_threads: false,
  markdown_dialect: "markdown",
  len_unit: "chars",
  emoji: "🐾",
  platform_hint: "You are chatting with your owner through Clawd, a cute pixel desktop pet on their screen. Keep replies conversational and reasonably short unless asked for detail.",
};

// ── in-chat approval prompt detection (spike sample §11.4) ──
// ⚠️ **Dangerous command requires approval:**
// ```
// <command>
// ```
// Reason: <reason>
//
// Reply `/approve` to execute, ... `/deny` to cancel.
const APPROVAL_ANCHOR = "Dangerous command requires approval";

const APPROVAL_CHOICES = [
  { id: "approve", reply: "/approve" },
  { id: "approve-session", reply: "/approve session" },
  { id: "approve-always", reply: "/approve always" },
  { id: "deny", reply: "/deny" },
];

function parseApprovalPrompt(content) {
  const text = String(content || "");
  if (!text.includes(APPROVAL_ANCHOR)) return null;
  let command = "";
  const fence = text.match(/```[a-zA-Z]*\n([\s\S]*?)\n?```/);
  if (fence) command = fence[1].trim();
  let reason = "";
  const reasonMatch = text.match(/^Reason:\s*(.+)$/m);
  if (reasonMatch) reason = reasonMatch[1].trim();
  return { command, reason, raw: text };
}

function approvalReplyFor(choiceId) {
  const choice = APPROVAL_CHOICES.find((c) => c.id === choiceId);
  return choice ? choice.reply : null;
}

// ── message classification ──
// The gateway sends three kinds of things through `send`:
//  - agent replies: metadata.notify === true and/or reply_to set → "assistant"
//  - approval prompts: matched by anchor → "approval"
//  - operational notices (sethome guidance, compaction info…) → "system"
function classifySend(action) {
  const approval = parseApprovalPrompt(action && action.content);
  if (approval) return { kind: "approval", approval };
  const meta = (action && action.metadata) || {};
  if (meta.notify === true || (action && action.reply_to)) return { kind: "assistant" };
  return { kind: "system" };
}

// ── connector ──

function noop() {}

// createRelayProtocol({ onEvent, onLog }) → protocol
//   protocol.attach(conn): bind to a ws-server connection.
//   protocol.sendUserMessage(text) → message_id (or null when not connected).
//   protocol.sendInterrupt(reason)
//   Events via onEvent(name, payload):
//     'connected' {}
//     'disconnected' {}
//     'message' { kind: 'assistant'|'system', mid, text, replyTo }
//     'message-edit' { mid, text }
//     'approval' { mid, command, reason, raw }
//     'typing' {}
//     'interrupt' { sessionKey, reason }   (gateway-initiated /stop)
function createRelayProtocol({ onEvent = noop, onLog = noop } = {}) {
  let conn = null;
  let helloSeen = false;
  let outMsgCounter = 0; // ids for messages the pet displays (gateway edits by this id)
  let inMsgCounter = 0; // ids for messages the user sends (gateway replies reference them)

  function log(event, extra) {
    try { onLog({ event, ...(extra || {}) }); } catch {}
  }

  function emit(name, payload) {
    try { onEvent(name, payload || {}); } catch (err) {
      log("event-handler-error", { name, message: err && err.message });
    }
  }

  function handleOutbound(frame) {
    const action = frame.action || {};
    const requestId = frame.requestId;
    let result = { success: true };

    if (action.op === "send") {
      outMsgCounter += 1;
      const mid = `clawd-m${outMsgCounter}`;
      result.message_id = mid;
      const cls = classifySend(action);
      if (cls.kind === "approval") {
        emit("approval", { mid, ...cls.approval });
      } else {
        emit("message", {
          kind: cls.kind,
          mid,
          text: String(action.content || ""),
          replyTo: action.reply_to || null,
        });
      }
    } else if (action.op === "edit") {
      emit("message-edit", {
        mid: String(action.message_id || ""),
        text: String(action.content || ""),
      });
    } else if (action.op === "typing") {
      emit("typing", {});
    } else if (action.op === "get_chat_info") {
      result = { success: true, chat_info: { name: "Pet", type: "dm" } };
    } else {
      // Unknown ops (follow_up, future media…): structured failure, per contract.
      log("unsupported-op", { op: action.op });
      result = { success: false, error: `unsupported op: ${action.op}` };
    }
    if (conn) conn.sendJson({ type: "outbound_result", requestId, result });
  }

  function handleFrame(frame) {
    const type = frame && frame.type;
    if (type === "hello") {
      log("hello", { platform: frame.platform });
      helloSeen = true;
      if (conn) conn.sendJson({ type: "descriptor", descriptor: DESCRIPTOR });
      emit("connected", {});
      return;
    }
    if (type === "outbound") {
      handleOutbound(frame);
      return;
    }
    if (type === "interrupt") {
      emit("interrupt", { sessionKey: frame.session_key, reason: frame.reason || null });
      return;
    }
    if (type === "going_idle") {
      if (conn) conn.sendJson({ type: "going_idle_ack" });
      return;
    }
    log("unknown-frame", { type });
  }

  return {
    SESSION_KEY,
    DESCRIPTOR,

    attach(connection) {
      conn = connection;
      helloSeen = false;
      connection.onFrame(handleFrame);
      connection.onClose(() => {
        if (conn === connection) {
          conn = null;
          if (helloSeen) emit("disconnected", {});
        }
      });
    },

    isConnected: () => Boolean(conn && helloSeen),

    // User (or approval card) speaks → inbound MessageEvent to the gateway.
    // media = [{ path, mime }]: local file paths ride media_urls (Hermes runs
    // on this machine, so paths feed the vision pipeline directly) with
    // per-attachment MIMEs in media_types.
    sendUserMessage(text, media) {
      if (!conn || !helloSeen) return null;
      const attachments = Array.isArray(media)
        ? media.filter((m) => m && typeof m.path === "string" && m.path)
        : [];
      inMsgCounter += 1;
      const messageId = `pet-msg-${inMsgCounter}`;
      const event = {
        text: String(text || ""),
        message_type: "text",
        message_id: messageId,
        source: {
          platform: PLATFORM,
          chat_id: CHAT_ID,
          chat_type: "dm",
          chat_name: "Pet",
          user_id: "owner",
          user_name: "Owner",
          thread_id: null,
          chat_topic: null,
        },
      };
      if (attachments.length) {
        event.media_urls = attachments.map((m) => m.path);
        event.media_types = attachments.map((m) => String(m.mime || ""));
        // Message-level type is the fallback when a MIME is missing; pick the
        // dominant kind so untyped attachments still route sensibly.
        const kinds = attachments.map((m) => String(m.mime || "").split("/")[0]);
        event.message_type = kinds.every((k) => k === "image") ? "photo"
          : kinds.every((k) => k === "video") ? "video"
            : "document";
      }
      const ok = conn.sendJson({ type: "inbound", event });
      return ok ? messageId : null;
    },

    // /stop for the pet session (mid-turn cancel).
    sendInterrupt() {
      if (!conn || !helloSeen) return false;
      return conn.sendJson({
        type: "interrupt_inbound",
        session_key: SESSION_KEY,
        chat_id: CHAT_ID,
      });
    },
  };
}

module.exports = {
  createRelayProtocol,
  parseApprovalPrompt,
  approvalReplyFor,
  classifySend,
  APPROVAL_CHOICES,
  DESCRIPTOR,
  SESSION_KEY,
  PLATFORM,
  CHAT_ID,
};
