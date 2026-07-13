"use strict";

// Minimal RFC6455 frame codec for the Hermes relay WS server. Server-side
// only: outgoing frames are unmasked, incoming (client) frames must be masked
// per spec but we tolerate unmasked for resilience. No extensions (we never
// negotiate permessage-deflate at the upgrade, so none can be in play).
// Hand-written to keep Clawd dependency-free — same ethos as
// telegram-fetch-transport.js and the lite-kanban server's hand-rolled MCP.

const OPCODE = {
  CONTINUATION: 0x0,
  TEXT: 0x1,
  BINARY: 0x2,
  CLOSE: 0x8,
  PING: 0x9,
  PONG: 0xa,
};

const MAX_FRAME_PAYLOAD = 16 * 1024 * 1024; // relay frames are small JSON; 16MB is a generous DoS bound
const MAX_MESSAGE_PAYLOAD = 32 * 1024 * 1024;

// Encode one server→client frame (FIN=1, unmasked).
function encodeFrame(opcode, payload = Buffer.alloc(0)) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), "utf8");
  const len = body.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, body]);
}

function encodeTextFrame(text) {
  return encodeFrame(OPCODE.TEXT, Buffer.from(text, "utf8"));
}

function encodeCloseFrame(code = 1000, reason = "") {
  const reasonBuf = Buffer.from(reason, "utf8");
  const payload = Buffer.alloc(2 + reasonBuf.length);
  payload.writeUInt16BE(code, 0);
  reasonBuf.copy(payload, 2);
  return encodeFrame(OPCODE.CLOSE, payload);
}

// Stateful incremental parser. Feed TCP chunks; complete messages surface via
// onMessage(opcode, payloadBuffer) with continuation frames reassembled onto
// the initiating opcode. Protocol violations surface via onError(err) — the
// caller should close the socket.
function createFrameParser({ onMessage, onError }) {
  let buf = Buffer.alloc(0);
  let fragOpcode = null;
  let fragParts = [];
  let fragBytes = 0;
  let dead = false;

  function fail(message) {
    dead = true;
    onError(new Error(message));
  }

  return function feed(chunk) {
    if (dead) return;
    buf = buf.length ? Buffer.concat([buf, chunk]) : Buffer.from(chunk);
    for (;;) {
      if (dead || buf.length < 2) return;
      const fin = (buf[0] & 0x80) !== 0;
      const rsv = buf[0] & 0x70;
      const opcode = buf[0] & 0x0f;
      if (rsv !== 0) return fail("unexpected RSV bits (no extension negotiated)");
      const masked = (buf[1] & 0x80) !== 0;
      let payloadLen = buf[1] & 0x7f;
      let offset = 2;
      if (payloadLen === 126) {
        if (buf.length < offset + 2) return;
        payloadLen = buf.readUInt16BE(offset);
        offset += 2;
      } else if (payloadLen === 127) {
        if (buf.length < offset + 8) return;
        const big = buf.readBigUInt64BE(offset);
        if (big > BigInt(MAX_FRAME_PAYLOAD)) return fail("frame payload too large");
        payloadLen = Number(big);
        offset += 8;
      }
      if (payloadLen > MAX_FRAME_PAYLOAD) return fail("frame payload too large");
      let maskKey = null;
      if (masked) {
        if (buf.length < offset + 4) return;
        maskKey = buf.subarray(offset, offset + 4);
        offset += 4;
      }
      if (buf.length < offset + payloadLen) return;
      let payload;
      if (maskKey) {
        payload = Buffer.alloc(payloadLen);
        for (let i = 0; i < payloadLen; i++) payload[i] = buf[offset + i] ^ maskKey[i & 3];
      } else {
        payload = Buffer.from(buf.subarray(offset, offset + payloadLen));
      }
      buf = buf.subarray(offset + payloadLen);

      const isControl = opcode >= 0x8;
      if (isControl) {
        if (!fin) return fail("fragmented control frame");
        if (payloadLen > 125) return fail("control frame payload too large");
        onMessage(opcode, payload);
        continue;
      }

      if (opcode === OPCODE.CONTINUATION) {
        if (fragOpcode === null) return fail("continuation without initial frame");
        fragParts.push(payload);
        fragBytes += payload.length;
        if (fragBytes > MAX_MESSAGE_PAYLOAD) return fail("fragmented message too large");
        if (fin) {
          const full = Buffer.concat(fragParts);
          const op = fragOpcode;
          fragOpcode = null;
          fragParts = [];
          fragBytes = 0;
          onMessage(op, full);
        }
        continue;
      }

      // data frame (text/binary)
      if (fragOpcode !== null) return fail("new data frame during fragmented message");
      if (fin) {
        onMessage(opcode, payload);
      } else {
        fragOpcode = opcode;
        fragParts = [payload];
        fragBytes = payload.length;
      }
    }
  };
}

module.exports = {
  OPCODE,
  MAX_FRAME_PAYLOAD,
  encodeFrame,
  encodeTextFrame,
  encodeCloseFrame,
  createFrameParser,
};
