"use strict";

// Loopback-only WebSocket server the Hermes gateway dials into (the gateway is
// the WS *client*; see plan-pet-assistant-capabilities.md §4.1). One live
// gateway connection at a time — a new successful upgrade supersedes the
// previous socket, mirroring the single-user desktop model.

const http = require("http");
const crypto = require("crypto");
const {
  OPCODE,
  encodeFrame,
  encodeTextFrame,
  encodeCloseFrame,
  createFrameParser,
} = require("./ws-frame");
const { verifyUpgradeToken } = require("./token");

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const RELAY_PATH = "/relay";
const CLOSE_UNAUTHORIZED = 4401; // relay contract: connector rejects a bad upgrade with 4401

function noop() {}

// createRelayWsServer({ port, host, getSecrets, onConnection, onLog })
//   getSecrets(): string[] — accepted upgrade secrets; empty/[] disables auth.
//   onConnection(conn): called per accepted gateway socket. conn:
//     { sendJson(frame), close(code, reason), onFrame(cb), onClose(cb), remoteAuth }
function createRelayWsServer({
  port,
  host = "127.0.0.1",
  getSecrets = () => [],
  onConnection = noop,
  onLog = noop,
} = {}) {
  if (!Number.isInteger(port) || port <= 0) throw new TypeError("createRelayWsServer: port is required");

  let httpServer = null;
  let active = null; // { socket, frameCbs, closeCbs, closed }
  let listening = false;

  function log(event, extra) {
    try { onLog({ event, ...(extra || {}) }); } catch {}
  }

  function destroyActive(code, reason) {
    const conn = active;
    if (!conn || conn.closed) return;
    conn.closed = true;
    try { conn.socket.write(encodeCloseFrame(code || 1001, reason || "")); } catch {}
    try { conn.socket.end(); } catch {}
  }

  function handleUpgrade(req, socket) {
    const url = String(req.url || "");
    if (!url.startsWith(RELAY_PATH)) {
      socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      socket.destroy();
      return;
    }
    const key = req.headers["sec-websocket-key"];
    const version = req.headers["sec-websocket-version"];
    if (!key || String(version) !== "13") {
      socket.write("HTTP/1.1 400 Bad Request\r\nSec-WebSocket-Version: 13\r\n\r\n");
      socket.destroy();
      return;
    }

    // Auth: when secrets are configured, require a valid HMAC bearer token
    // (relay contract §6.1). No secrets configured → open loopback upgrade,
    // matching a gateway that hasn't enrolled (it dials without Authorization).
    const secrets = (getSecrets() || []).filter(Boolean);
    let remoteAuth = { verified: false, gatewayId: null };
    if (secrets.length) {
      const header = String(req.headers.authorization || "");
      const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
      const verdict = verifyUpgradeToken(token, { secrets });
      if (!verdict.ok) {
        log("upgrade-rejected", { reason: verdict.reason });
        // Complete the upgrade, then close 4401 — the contract's revocation
        // signal rides the WS close code, which needs an established socket.
        acceptSocket(req, socket, key, { verified: false, gatewayId: null }, true);
        return;
      }
      remoteAuth = { verified: true, gatewayId: verdict.gatewayId };
    }
    acceptSocket(req, socket, key, remoteAuth, false);
  }

  function acceptSocket(req, socket, key, remoteAuth, rejectAfterAccept) {
    const accept = crypto.createHash("sha1").update(key + WS_GUID).digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n` +
        "\r\n"
    );
    socket.setNoDelay(true);

    if (rejectAfterAccept) {
      try { socket.write(encodeCloseFrame(CLOSE_UNAUTHORIZED, "unauthorized")); } catch {}
      try { socket.end(); } catch {}
      return;
    }

    // A fresh gateway socket supersedes the previous one (gateway restart /
    // reconnect race): close the old one quietly first.
    if (active && !active.closed) {
      log("superseded");
      destroyActive(1001, "superseded");
    }

    const conn = {
      socket,
      closed: false,
      remoteAuth,
      frameCbs: [],
      closeCbs: [],
      sendJson(frame) {
        if (conn.closed) return false;
        try {
          socket.write(encodeTextFrame(JSON.stringify(frame) + "\n"));
          return true;
        } catch {
          return false;
        }
      },
      close(code, reason) {
        destroyActive(code, reason);
      },
      onFrame(cb) { conn.frameCbs.push(cb); },
      onClose(cb) { conn.closeCbs.push(cb); },
    };
    active = conn;

    const feed = createFrameParser({
      onMessage(opcode, payload) {
        if (opcode === OPCODE.TEXT) {
          // newline-delimited JSON; in practice one frame per WS message, but
          // tolerate several lines per message.
          for (const line of payload.toString("utf8").split("\n")) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            let frame;
            try { frame = JSON.parse(trimmed); } catch {
              log("bad-json", { sample: trimmed.slice(0, 120) });
              continue;
            }
            for (const cb of conn.frameCbs) {
              try { cb(frame); } catch (err) { log("frame-cb-error", { message: err && err.message }); }
            }
          }
        } else if (opcode === OPCODE.PING) {
          try { socket.write(encodeFrame(OPCODE.PONG, payload)); } catch {}
        } else if (opcode === OPCODE.CLOSE) {
          if (!conn.closed) {
            conn.closed = true;
            try { socket.write(encodeCloseFrame(1000)); } catch {}
            try { socket.end(); } catch {}
          }
        }
        // PONG / BINARY: ignored (relay protocol is text-only)
      },
      onError(err) {
        log("frame-error", { message: err && err.message });
        destroyActive(1002, "protocol error");
      },
    });

    socket.on("data", feed);
    socket.on("error", (err) => log("socket-error", { message: err && err.message }));
    // Half-close from the peer means the gateway is gone; don't linger.
    socket.on("end", () => { try { socket.end(); } catch {} });
    socket.on("close", () => {
      conn.closed = true;
      if (active === conn) active = null;
      for (const cb of conn.closeCbs) {
        try { cb(); } catch {}
      }
      log("closed");
    });

    log("connected", { verified: remoteAuth.verified, gatewayId: remoteAuth.gatewayId });
    try { onConnection(conn); } catch (err) { log("on-connection-error", { message: err && err.message }); }
  }

  return {
    start() {
      if (httpServer) return Promise.resolve(listening);
      httpServer = http.createServer((req, res) => {
        // Plain HTTP on this port is not a service surface; /healthz aids debugging.
        if (req.url === "/healthz") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            ok: true,
            service: "clawd-hermes-relay",
            gatewayConnected: Boolean(active && !active.closed),
          }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
      httpServer.on("upgrade", handleUpgrade);
      return new Promise((resolve) => {
        httpServer.once("error", (err) => {
          log("listen-error", { message: err && err.message });
          listening = false;
          resolve(false);
        });
        httpServer.listen(port, host, () => {
          listening = true;
          log("listening", { port, host });
          resolve(true);
        });
      });
    },

    stop() {
      destroyActive(1001, "server stopping");
      if (httpServer) {
        try { httpServer.close(); } catch {}
        httpServer = null;
      }
      listening = false;
    },

    isListening: () => listening,
    hasConnection: () => Boolean(active && !active.closed),
    getConnection: () => (active && !active.closed ? active : null),
  };
}

module.exports = { createRelayWsServer, RELAY_PATH, CLOSE_UNAUTHORIZED };
