"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert");

const {
  buildHeaders,
  buildRequestBody,
  createSseParser,
  createMessageAssembler,
  streamMessage,
  IDENTITY,
} = require("../src/pet-chat/provider");

describe("buildHeaders / buildRequestBody", () => {
  it("uses Bearer auth and the oauth beta, never x-api-key", () => {
    const headers = buildHeaders("tok");
    assert.strictEqual(headers.Authorization, "Bearer tok");
    assert.match(headers["anthropic-beta"], /oauth-2025-04-20/);
    assert.strictEqual(Object.keys(headers).some((k) => /x-api-key/i.test(k)), false);
  });

  it("puts the Claude Code identity as the FIRST system block", () => {
    const body = buildRequestBody({ systemText: "persona", messages: [], tools: [] });
    assert.strictEqual(body.system[0].text, IDENTITY);
    assert.strictEqual(body.system[1].text, "persona");
    assert.strictEqual(body.stream, true);
    assert.strictEqual("tools" in body, false); // empty tools omitted
  });
});

describe("createSseParser", () => {
  it("handles frames split across chunks and ignores non-data lines", () => {
    const events = [];
    const feed = createSseParser((ev) => events.push(ev));
    feed('event: message_start\ndata: {"type":"messa');
    feed('ge_start"}\n\nevent: ping\ndata: {"type":"ping"}\n\n');
    assert.deepStrictEqual(events, [{ type: "message_start" }, { type: "ping" }]);
  });
});

function playStandardToolStream(assembler) {
  const events = [
    { type: "message_start", message: { usage: { input_tokens: 10 } } },
    { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "hmm" } },
    { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "我看" } },
    { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "看" } },
    { type: "content_block_stop", index: 1 },
    { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "tu1", name: "get_work_status" } },
    { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: "{}" } },
    { type: "content_block_stop", index: 2 },
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } },
    { type: "message_stop" },
  ];
  for (const ev of events) assembler.handleEvent(ev);
}

describe("createMessageAssembler", () => {
  it("assembles text + thinking + tool_use and fires handlers", () => {
    const seen = { text: "", thinking: "", tools: [] };
    const assembler = createMessageAssembler({
      textDelta: (p) => { seen.text += p.text; },
      thinkingDelta: (p) => { seen.thinking += p.text; },
      toolUse: (p) => seen.tools.push(p),
    });
    playStandardToolStream(assembler);
    const { content, stopReason, usage } = assembler.finish();

    assert.strictEqual(seen.text, "我看看");
    assert.strictEqual(seen.thinking, "hmm");
    assert.deepStrictEqual(seen.tools, [{ index: 2, id: "tu1", name: "get_work_status", input: {} }]);
    assert.strictEqual(stopReason, "tool_use");
    assert.deepStrictEqual(usage, { input_tokens: 10, output_tokens: 5 });
    assert.deepStrictEqual(content, [
      { type: "thinking", thinking: "hmm" },
      { type: "text", text: "我看看" },
      { type: "tool_use", id: "tu1", name: "get_work_status", input: {} },
    ]);
  });

  it("tolerates malformed tool input json", () => {
    const assembler = createMessageAssembler();
    assembler.handleEvent({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t", name: "x" } });
    assembler.handleEvent({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{broken" } });
    assembler.handleEvent({ type: "content_block_stop", index: 0 });
    assert.deepStrictEqual(assembler.finish().content[0].input, {});
  });

  it("throws on error events", () => {
    const assembler = createMessageAssembler();
    assert.throws(
      () => assembler.handleEvent({ type: "error", error: { type: "overloaded_error", message: "busy" } }),
      /busy/,
    );
  });
});

describe("streamMessage", () => {
  function sseResponse(frames) {
    const encoder = new TextEncoder();
    let sent = false;
    return {
      ok: true,
      body: {
        getReader() {
          return {
            async read() {
              if (sent) return { done: true, value: undefined };
              sent = true;
              return { done: false, value: encoder.encode(frames) };
            },
          };
        },
      },
    };
  }

  it("streams a full round trip via injected fetch", async () => {
    const frames = [
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
      "",
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}',
      "",
      'data: {"type":"content_block_stop","index":0}',
      "",
      'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}',
      "",
      'data: {"type":"message_stop"}',
      "",
      "",
    ].join("\n");
    const result = await streamMessage({
      accessToken: "tok",
      body: { model: "m" },
      fetchImpl: async () => sseResponse(frames),
    });
    assert.strictEqual(result.stopReason, "end_turn");
    assert.deepStrictEqual(result.content, [{ type: "text", text: "hi" }]);
  });

  it("surfaces API error body messages", async () => {
    await assert.rejects(
      () => streamMessage({
        accessToken: "tok",
        body: {},
        fetchImpl: async () => ({ ok: false, status: 401, json: async () => ({ error: { message: "invalid bearer" } }) }),
      }),
      /invalid bearer/,
    );
  });
});
