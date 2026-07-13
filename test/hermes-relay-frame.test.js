"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert");

const {
  OPCODE,
  encodeFrame,
  encodeTextFrame,
  encodeCloseFrame,
  createFrameParser,
} = require("../src/hermes-relay/ws-frame");

// Build a masked client→server frame the way a real WS client does.
function clientFrame(opcode, payload, { fin = true, maskKey = Buffer.from([1, 2, 3, 4]) } = {}) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), "utf8");
  const len = body.length;
  let header;
  if (len < 126) {
    header = Buffer.from([(fin ? 0x80 : 0x00) | opcode, 0x80 | len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = (fin ? 0x80 : 0x00) | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = (fin ? 0x80 : 0x00) | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  const masked = Buffer.alloc(len);
  for (let i = 0; i < len; i++) masked[i] = body[i] ^ maskKey[i & 3];
  return Buffer.concat([header, maskKey, masked]);
}

function collect() {
  const messages = [];
  const errors = [];
  const feed = createFrameParser({
    onMessage: (opcode, payload) => messages.push({ opcode, payload }),
    onError: (err) => errors.push(err),
  });
  return { feed, messages, errors };
}

describe("hermes-relay ws-frame", () => {
  it("round-trips a masked text frame", () => {
    const { feed, messages, errors } = collect();
    feed(clientFrame(OPCODE.TEXT, "hello 宠物"));
    assert.equal(errors.length, 0);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].opcode, OPCODE.TEXT);
    assert.equal(messages[0].payload.toString("utf8"), "hello 宠物");
  });

  it("handles frames split across TCP chunks", () => {
    const { feed, messages } = collect();
    const frame = clientFrame(OPCODE.TEXT, "chunked-payload");
    feed(frame.subarray(0, 3));
    assert.equal(messages.length, 0);
    feed(frame.subarray(3, 9));
    assert.equal(messages.length, 0);
    feed(frame.subarray(9));
    assert.equal(messages.length, 1);
    assert.equal(messages[0].payload.toString("utf8"), "chunked-payload");
  });

  it("handles multiple frames in one chunk", () => {
    const { feed, messages } = collect();
    feed(Buffer.concat([clientFrame(OPCODE.TEXT, "a"), clientFrame(OPCODE.TEXT, "b")]));
    assert.equal(messages.length, 2);
    assert.equal(messages[0].payload.toString("utf8"), "a");
    assert.equal(messages[1].payload.toString("utf8"), "b");
  });

  it("supports 16-bit extended payload length", () => {
    const { feed, messages } = collect();
    const big = "x".repeat(60000);
    feed(clientFrame(OPCODE.TEXT, big));
    assert.equal(messages.length, 1);
    assert.equal(messages[0].payload.length, 60000);
  });

  it("reassembles fragmented messages onto the initial opcode", () => {
    const { feed, messages, errors } = collect();
    feed(clientFrame(OPCODE.TEXT, "part1-", { fin: false }));
    feed(clientFrame(OPCODE.CONTINUATION, "part2", { fin: true }));
    assert.equal(errors.length, 0);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].opcode, OPCODE.TEXT);
    assert.equal(messages[0].payload.toString("utf8"), "part1-part2");
  });

  it("lets control frames interleave a fragmented message", () => {
    const { feed, messages } = collect();
    feed(clientFrame(OPCODE.TEXT, "frag-", { fin: false }));
    feed(clientFrame(OPCODE.PING, "keepalive"));
    feed(clientFrame(OPCODE.CONTINUATION, "end", { fin: true }));
    assert.equal(messages.length, 2);
    assert.equal(messages[0].opcode, OPCODE.PING);
    assert.equal(messages[1].payload.toString("utf8"), "frag-end");
  });

  it("rejects continuation without an initial frame", () => {
    const { feed, errors } = collect();
    feed(clientFrame(OPCODE.CONTINUATION, "orphan", { fin: true }));
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /continuation/);
  });

  it("rejects fragmented control frames", () => {
    const { feed, errors } = collect();
    feed(clientFrame(OPCODE.PING, "bad", { fin: false }));
    assert.equal(errors.length, 1);
  });

  it("rejects RSV bits (no extensions negotiated)", () => {
    const { feed, errors } = collect();
    const frame = clientFrame(OPCODE.TEXT, "x");
    frame[0] |= 0x40; // RSV1
    feed(frame);
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /RSV/);
  });

  it("tolerates unmasked client frames", () => {
    const { feed, messages, errors } = collect();
    feed(encodeTextFrame("unmasked")); // server-encoding == unmasked
    assert.equal(errors.length, 0);
    assert.equal(messages[0].payload.toString("utf8"), "unmasked");
  });

  it("encodes close frames with code + reason", () => {
    const frame = encodeCloseFrame(4401, "unauthorized");
    assert.equal(frame[0], 0x80 | OPCODE.CLOSE);
    const payload = frame.subarray(2);
    assert.equal(payload.readUInt16BE(0), 4401);
    assert.equal(payload.subarray(2).toString("utf8"), "unauthorized");
  });

  it("encodeFrame produces 16-bit and 64-bit lengths", () => {
    const mid = encodeFrame(OPCODE.TEXT, Buffer.alloc(300));
    assert.equal(mid[1], 126);
    assert.equal(mid.readUInt16BE(2), 300);
    const big = encodeFrame(OPCODE.TEXT, Buffer.alloc(70000));
    assert.equal(big[1], 127);
    assert.equal(Number(big.readBigUInt64BE(2)), 70000);
  });
});
