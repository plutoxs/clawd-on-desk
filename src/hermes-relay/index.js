"use strict";

// Hermes-relay runtime for the Electron main process: owns the loopback WS
// server the gateway dials into, the protocol layer, the display history and
// the turn/approval state machine. Emits UI events in the pet-chat window's
// event vocabulary (plus relay-* additions) so chat-window.js can forward
// them verbatim; proactive events (window closed) go to the proactive sink
// (wired to the bubble pipeline in Phase 2).

const { createRelayWsServer } = require("./ws-server");
const { createRelayProtocol, approvalReplyFor } = require("./protocol");
const { createRelayHistory } = require("./relay-history");

const DEFAULT_RELAY_PORT = 23343;
// A turn with no reply is unlocked after this long; approvals extend it to the
// gateway's own approval window (~300s) plus slack.
const TURN_TIMEOUT_MS = 180 * 1000;
const APPROVAL_TURN_TIMEOUT_MS = 380 * 1000;

function noop() {}

function initHermesRelay({
  userDataDir,
  port = Number(process.env.CLAWD_HERMES_RELAY_PORT) || DEFAULT_RELAY_PORT,
  getSecrets = () => [],
  onLog = noop,
} = {}) {
  if (!userDataDir) throw new TypeError("initHermesRelay requires userDataDir");

  const history = createRelayHistory({ dir: userDataDir });
  const uiSinks = new Set(); // chat window forwarders
  const proactiveSinks = new Set(); // bubble pipeline (Phase 2)

  let running = false; // a user turn is awaiting the agent
  let turnTimer = null;
  const pendingApprovals = new Map(); // approval id (mid) → true

  function log(payload) {
    try { onLog(payload); } catch {}
  }

  function emitUi(name, payload) {
    for (const sink of uiSinks) {
      try { sink(name, payload || {}); } catch {}
    }
  }

  function emitProactive(payload) {
    for (const sink of proactiveSinks) {
      try { sink(payload); } catch {}
    }
  }

  function clearTurnTimer() {
    if (turnTimer) { clearTimeout(turnTimer); turnTimer = null; }
  }

  function armTurnTimer(ms) {
    clearTurnTimer();
    turnTimer = setTimeout(() => {
      turnTimer = null;
      if (!running) return;
      running = false;
      emitUi("turn-done", {});
    }, ms);
    if (typeof turnTimer.unref === "function") turnTimer.unref();
  }

  function endTurn() {
    if (!running) return;
    running = false;
    clearTurnTimer();
    emitUi("turn-done", {});
  }

  const protocol = createRelayProtocol({
    onLog: (p) => log({ scope: "protocol", ...p }),
    onEvent(name, payload) {
      if (name === "connected") {
        emitUi("relay-status", { connected: true });
        return;
      }
      if (name === "disconnected") {
        // The gateway went away mid-turn: unlock the input and say so.
        if (running) {
          running = false;
          clearTurnTimer();
          emitUi("turn-error", { message: "Hermes 断开了连接" });
        }
        for (const id of pendingApprovals.keys()) {
          emitUi("approval-resolved", { id, decision: "deny", reason: "disconnected" });
        }
        pendingApprovals.clear();
        emitUi("relay-status", { connected: false });
        return;
      }
      if (name === "typing") {
        if (running) armTurnTimer(TURN_TIMEOUT_MS);
        emitUi("relay-typing", {});
        return;
      }
      if (name === "message") {
        const { kind, mid, text } = payload;
        if (kind === "assistant") {
          history.append("asst", text, { mid });
          emitUi("relay-asst", { mid, text });
          const wasTurn = running;
          endTurn();
          if (!wasTurn) emitProactive({ kind: "assistant", mid, text });
        } else {
          // System sends include tool-progress bubbles (no notify metadata);
          // the mid rides along so later gateway edits update them in place.
          history.append("sys", text, { mid });
          emitUi("relay-sys", { mid, text });
          if (!running) emitProactive({ kind: "system", mid, text });
        }
        return;
      }
      if (name === "message-edit") {
        const { mid, text } = payload;
        const updated = history.updateByMid(mid, text);
        if (updated && updated.role === "sys") {
          // Tool-progress bubble grew a line: keep it a system entry (it must
          // not end the turn or paint as an assistant reply) and keep the
          // turn alive — edits prove the agent is still working.
          emitUi("relay-sys-edit", { mid, text });
          if (running) armTurnTimer(TURN_TIMEOUT_MS);
          return;
        }
        if (!updated) history.append("asst", text, { mid });
        emitUi("relay-asst-edit", { mid, text });
        if (running) armTurnTimer(TURN_TIMEOUT_MS);
        return;
      }
      if (name === "approval") {
        const { mid, command, reason, raw } = payload;
        pendingApprovals.set(mid, true);
        history.append("sys", raw, { mid, approval: true });
        emitUi("relay-approval", { id: mid, command, reason });
        if (running) armTurnTimer(APPROVAL_TURN_TIMEOUT_MS);
        if (!running) emitProactive({ kind: "approval", mid, text: command || raw });
        return;
      }
      if (name === "interrupt") {
        // gateway-initiated /stop for this session: reflect it in the UI
        if (running) {
          running = false;
          clearTurnTimer();
          emitUi("turn-aborted", {});
        }
        return;
      }
    },
  });

  const server = createRelayWsServer({
    port,
    getSecrets,
    onLog: (p) => log({ scope: "ws", ...p }),
    onConnection: (conn) => protocol.attach(conn),
  });

  return {
    DEFAULT_RELAY_PORT,

    start: () => server.start(),
    stop() {
      clearTurnTimer();
      server.stop();
    },

    isConnected: () => protocol.isConnected(),
    getStatus: () => ({
      listening: server.isListening(),
      connected: protocol.isConnected(),
      port,
    }),

    onUiEvent(sink) {
      uiSinks.add(sink);
      return () => uiSinks.delete(sink);
    },

    onProactive(sink) {
      proactiveSinks.add(sink);
      return () => proactiveSinks.delete(sink);
    },

    // → gateway. Returns false when Hermes is not connected (caller falls back
    // to the direct provider). media = [{ path, mime }] local attachments; a
    // media-only message (no text) is legal, mirroring photo sends elsewhere.
    sendUserMessage(text, media) {
      const trimmed = String(text || "").trim();
      const attachments = Array.isArray(media)
        ? media.filter((m) => m && typeof m.path === "string" && m.path)
        : [];
      if ((!trimmed && !attachments.length) || !protocol.isConnected()) return false;
      const mid = protocol.sendUserMessage(trimmed, attachments);
      if (!mid) return false;
      history.append("user", trimmed, attachments.length
        ? { media: attachments.map((m) => m.path) }
        : undefined);
      running = true;
      armTurnTimer(TURN_TIMEOUT_MS);
      emitUi("turn-start", {});
      return true;
    },

    resolveApproval(id, choiceId) {
      if (!pendingApprovals.has(id)) return false;
      const reply = approvalReplyFor(choiceId);
      if (!reply) return false;
      pendingApprovals.delete(id);
      if (!protocol.sendUserMessage(reply)) {
        emitUi("approval-resolved", { id, decision: "deny", reason: "disconnected" });
        return false;
      }
      history.append("sys", reply, { approvalReply: true });
      emitUi("approval-resolved", { id, decision: choiceId });
      // the gateway's follow-up ("❌ Command denied." / execution output)
      // arrives as a normal message; keep the turn open to receive it
      running = true;
      armTurnTimer(TURN_TIMEOUT_MS);
      return true;
    },

    stopTurn() {
      const sent = protocol.sendInterrupt();
      if (running) {
        running = false;
        clearTurnTimer();
        emitUi("turn-aborted", {});
      }
      return sent;
    },

    isRunning: () => running,
    getHistory: () => history.all(),
    clearHistory: () => history.clear(),
  };
}

module.exports = { initHermesRelay, DEFAULT_RELAY_PORT };
