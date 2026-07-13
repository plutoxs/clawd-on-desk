"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert");

const { parseUiSpec, UI_PROMPT, __test } = require("../src/chat-ui-blocks");
const { fmtNum, chartDomain, sampleIndices, barPath, PALETTES, computeFireAt, specHash } = __test;

function chartSpec(props) {
  return JSON.stringify({
    root: "c1",
    elements: { c1: { type: "Chart", props, children: [] } },
  });
}

describe("parseUiSpec", () => {
  it("accepts a valid line chart", () => {
    const r = parseUiSpec(chartSpec({ kind: "line", title: "t", series: [{ label: "a", data: [1, 2, 3] }] }));
    assert.equal(r.ok, true);
    assert.equal(r.spec.root, "c1");
  });

  it("accepts a Stack composing Chart + Actions", () => {
    const r = parseUiSpec(JSON.stringify({
      root: "s",
      elements: {
        s: { type: "Stack", props: {}, children: ["c", "a"] },
        c: { type: "Chart", props: { series: [{ data: [1] }] }, children: [] },
        a: { type: "Actions", props: { buttons: [{ label: "查看详情", value: "给我详情" }] }, children: [] },
      },
    }));
    assert.equal(r.ok, true);
  });

  it("flags truncated JSON as partial (streaming state)", () => {
    const r = parseUiSpec('{"root":"c1","elements":{"c1":{"type":"Cha');
    assert.equal(r.ok, false);
    assert.equal(r.partial, true);
  });

  it("rejects unknown components", () => {
    const r = parseUiSpec(JSON.stringify({
      root: "x", elements: { x: { type: "Script", props: {}, children: [] } },
    }));
    assert.equal(r.ok, false);
    assert.match(r.error, /unknown component/);
    assert.notEqual(r.partial, true);
  });

  it("rejects a root that points at a missing element", () => {
    const r = parseUiSpec(JSON.stringify({ root: "nope", elements: {} }));
    assert.equal(r.ok, false);
    assert.match(r.error, /missing element/);
  });

  it("rejects cycles", () => {
    const r = parseUiSpec(JSON.stringify({
      root: "s1",
      elements: {
        s1: { type: "Stack", props: {}, children: ["s2"] },
        s2: { type: "Stack", props: {}, children: ["s1"] },
      },
    }));
    assert.equal(r.ok, false);
    assert.match(r.error, /cycle/);
  });

  it("rejects non-numeric chart data", () => {
    const r = parseUiSpec(chartSpec({ series: [{ data: [1, "2"] }] }));
    assert.equal(r.ok, false);
    assert.match(r.error, /finite numbers/);
  });

  it("rejects NaN and Infinity even when JSON smuggles them as null", () => {
    const r = parseUiSpec(chartSpec({ series: [{ data: [1, null] }] }));
    assert.equal(r.ok, false);
  });

  it("caps series, buttons and element counts", () => {
    const tooManySeries = parseUiSpec(chartSpec({ series: Array.from({ length: 7 }, () => ({ data: [1] })) }));
    assert.equal(tooManySeries.ok, false);

    const tooManyButtons = parseUiSpec(JSON.stringify({
      root: "a",
      elements: { a: { type: "Actions", props: { buttons: Array.from({ length: 9 }, (_, i) => ({ label: `b${i}` })) }, children: [] } },
    }));
    assert.equal(tooManyButtons.ok, false);

    const elements = { s: { type: "Stack", props: {}, children: ["e0"] } };
    for (let i = 0; i < 40; i++) elements[`e${i}`] = { type: "Chart", props: { series: [{ data: [1] }] }, children: [] };
    const tooManyElements = parseUiSpec(JSON.stringify({ root: "s", elements }));
    assert.equal(tooManyElements.ok, false);
    assert.match(tooManyElements.error, /too many elements/);
  });

  it("rejects empty button labels", () => {
    const r = parseUiSpec(JSON.stringify({
      root: "a",
      elements: { a: { type: "Actions", props: { buttons: [{ label: "   " }] }, children: [] } },
    }));
    assert.equal(r.ok, false);
  });
});

describe("chart math helpers", () => {
  it("formats axis numbers compactly", () => {
    assert.equal(fmtNum(1500), "1.5k");
    assert.equal(fmtNum(2000000), "2M");
    assert.equal(fmtNum(0.256), "0.26");
    assert.equal(fmtNum(-1200), "-1.2k");
  });

  it("anchors bar domains at zero, pads flat domains", () => {
    assert.deepStrictEqual(chartDomain([{ data: [5, 10] }], "bar"), { min: 0, max: 10 });
    assert.deepStrictEqual(chartDomain([{ data: [5, 10] }], "line"), { min: 5, max: 10 });
    assert.deepStrictEqual(chartDomain([{ data: [3, 3] }], "line"), { min: 2, max: 4 });
  });

  it("samples label indices keeping first and last", () => {
    const idx = sampleIndices(100, 6);
    assert.equal(idx[0], 0);
    assert.equal(idx[idx.length - 1], 99);
    assert.ok(idx.length <= 6);
    assert.deepStrictEqual(sampleIndices(3, 6), [0, 1, 2]);
  });
});

describe("Todo / Reminder components", () => {
  it("accepts a todo list and a minutes reminder", () => {
    const r = parseUiSpec(JSON.stringify({
      root: "s",
      elements: {
        s: { type: "Stack", props: {}, children: ["td", "rm"] },
        td: { type: "Todo", props: { title: "今天", items: [{ text: "写周报" }, { text: "回邮件", done: true }] }, children: [] },
        rm: { type: "Reminder", props: { label: "站起来活动", minutes: 45 }, children: [] },
      },
    }));
    assert.equal(r.ok, true);
  });

  it("accepts an HH:MM reminder and rejects bad clock strings", () => {
    const at = (v) => parseUiSpec(JSON.stringify({
      root: "r", elements: { r: { type: "Reminder", props: { label: "x", at: v }, children: [] } },
    }));
    assert.equal(at("18:30").ok, true);
    assert.equal(at("7:05").ok, true);
    assert.equal(at("24:00").ok, false);
    assert.equal(at("18:61").ok, false);
    assert.equal(at("evening").ok, false);
  });

  it("rejects a reminder without a time and out-of-range minutes", () => {
    const mk = (props) => parseUiSpec(JSON.stringify({
      root: "r", elements: { r: { type: "Reminder", props, children: [] } },
    }));
    assert.equal(mk({ label: "x" }).ok, false);
    assert.equal(mk({ label: "x", minutes: 0 }).ok, false);
    assert.equal(mk({ label: "x", minutes: 50 * 24 * 60 }).ok, false);
    assert.equal(mk({ label: "", minutes: 5 }).ok, false);
  });

  it("rejects empty or oversized todo lists", () => {
    const mk = (items) => parseUiSpec(JSON.stringify({
      root: "t", elements: { t: { type: "Todo", props: { items }, children: [] } },
    }));
    assert.equal(mk([]).ok, false);
    assert.equal(mk([{ text: "  " }]).ok, false);
    assert.equal(mk(Array.from({ length: 21 }, (_, i) => ({ text: `i${i}` }))).ok, false);
  });

  it("computes fire times: minutes offset, HH:MM today, HH:MM rolls to tomorrow", () => {
    const noon = new Date(2026, 6, 13, 12, 0, 0, 0).getTime();
    assert.equal(computeFireAt({ minutes: 30 }, noon), noon + 30 * 60000);
    const at1830 = computeFireAt({ at: "18:30" }, noon);
    assert.equal(new Date(at1830).getHours(), 18);
    assert.equal(at1830 > noon, true);
    const at0800 = computeFireAt({ at: "08:00" }, noon); // already past → tomorrow
    assert.equal(at0800 - noon > 12 * 3600e3, true);
    assert.equal(new Date(at0800).getHours(), 8);
  });

  it("hashes props stably for idempotent reminder ids", () => {
    const props = { label: "x", minutes: 5 };
    assert.equal(specHash(props), specHash({ label: "x", minutes: 5 }));
    assert.notEqual(specHash(props), specHash({ label: "y", minutes: 5 }));
  });
});

describe("chart mark + palette invariants (dataviz rules)", () => {
  it("rounds only the data end of a bar (two arcs, square baseline)", () => {
    const up = barPath(10, 12, 20, 100, true);
    assert.equal((up.match(/Q/g) || []).length, 2);
    assert.ok(up.startsWith("M10,100")); // baseline corner is square
    const down = barPath(10, 12, 100, 180, false);
    assert.equal((down.match(/Q/g) || []).length, 2);
    assert.ok(down.startsWith("M10,100"));
  });

  it("ships two surface-selected palettes of 6 distinct slots in fixed order", () => {
    for (const mode of ["light", "dark"]) {
      assert.equal(PALETTES[mode].length, 6);
      assert.equal(new Set(PALETTES[mode]).size, 6);
      for (const hex of PALETTES[mode]) assert.match(hex, /^#[0-9a-f]{6}$/i);
    }
  });
});

describe("UI_PROMPT", () => {
  it("teaches the ```ui fence and both first-party components", () => {
    assert.match(UI_PROMPT, /```ui/);
    assert.match(UI_PROMPT, /Chart/);
    assert.match(UI_PROMPT, /Actions/);
  });
});
