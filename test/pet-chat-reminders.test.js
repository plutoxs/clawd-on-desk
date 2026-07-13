"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert");

const { createReminderService, FILE_NAME } = require("../src/pet-chat/reminders");

// In-memory fs + manual timer harness: fires are driven by advancing `clock`
// and flushing due timers, so tests never sleep.
function harness({ initialFile } = {}) {
  const files = new Map();
  if (initialFile) files.set(`/data/${FILE_NAME}`, initialFile);
  const fs = {
    readFileSync: (p) => {
      if (!files.has(p)) { const e = new Error("ENOENT"); e.code = "ENOENT"; throw e; }
      return files.get(p);
    },
    writeFileSync: (p, data) => { files.set(p, String(data)); },
    mkdirSync: () => {},
  };
  let clock = 1_000_000;
  let nextTimer = 1;
  const pending = new Map(); // handle → { at, fn }
  const fired = [];
  const service = createReminderService({
    dir: "/data",
    onFire: (r) => fired.push(r),
    fs,
    now: () => clock,
    schedule: (fn, delay) => {
      const handle = nextTimer++;
      pending.set(handle, { at: clock + delay, fn });
      return handle;
    },
    cancelTimer: (handle) => pending.delete(handle),
  });
  function advance(ms) {
    clock += ms;
    for (const [handle, timer] of [...pending]) {
      if (timer.at <= clock) { pending.delete(handle); timer.fn(); }
    }
  }
  return { service, files, fired, pending, advance, clockNow: () => clock };
}

describe("createReminderService", () => {
  it("sets, persists and fires a reminder", () => {
    const h = harness();
    const res = h.service.set({ id: "r1", label: "喝水", fireAt: h.clockNow() + 60_000 });
    assert.equal(res.ok, true);
    assert.match(h.files.get(`/data/${FILE_NAME}`), /喝水/);

    h.advance(60_001);
    assert.equal(h.fired.length, 1);
    assert.equal(h.fired[0].label, "喝水");
    // fired reminders are pruned from disk
    assert.doesNotMatch(h.files.get(`/data/${FILE_NAME}`), /喝水/);
    assert.equal(h.service.list().length, 0);
  });

  it("is idempotent by id — re-setting replaces instead of stacking", () => {
    const h = harness();
    h.service.set({ id: "r1", label: "开会", fireAt: h.clockNow() + 60_000 });
    h.service.set({ id: "r1", label: "开会", fireAt: h.clockNow() + 120_000 });
    assert.equal(h.service.list().length, 1);
    h.advance(200_000);
    assert.equal(h.fired.length, 1);
  });

  it("cancel disarms and unpersists", () => {
    const h = harness();
    h.service.set({ id: "r1", label: "x", fireAt: h.clockNow() + 60_000 });
    assert.equal(h.service.cancel("r1"), true);
    assert.equal(h.service.cancel("r1"), false);
    h.advance(120_000);
    assert.equal(h.fired.length, 0);
    assert.equal(h.pending.size, 0);
  });

  it("re-arms stored reminders on startup and fires missed ones immediately", () => {
    const stored = JSON.stringify([
      { id: "future", label: "later", fireAt: 1_000_000 + 60_000 },
      { id: "missed", label: "while closed", fireAt: 999_999 },
    ]);
    const h = harness({ initialFile: stored });
    // the past-due reminder fired during construction
    assert.deepStrictEqual(h.fired.map((r) => r.id), ["missed"]);
    h.advance(60_001);
    assert.deepStrictEqual(h.fired.map((r) => r.id), ["missed", "future"]);
  });

  it("rejects bad input", () => {
    const h = harness();
    assert.equal(h.service.set({ id: "", label: "x", fireAt: h.clockNow() + 1000 }).ok, false);
    assert.equal(h.service.set({ id: "a", label: "  ", fireAt: h.clockNow() + 1000 }).ok, false);
    assert.equal(h.service.set({ id: "a", label: "x", fireAt: h.clockNow() - 1 }).ok, false);
    assert.equal(h.service.set({ id: "a", label: "x", fireAt: Number.NaN }).ok, false);
    assert.equal(h.service.set({ id: "a", label: "x", fireAt: h.clockNow() + 400 * 24 * 3600e3 }).ok, false);
  });

  it("dispose cancels every armed timer", () => {
    const h = harness();
    h.service.set({ id: "a", label: "x", fireAt: h.clockNow() + 1000 });
    h.service.set({ id: "b", label: "y", fireAt: h.clockNow() + 2000 });
    h.service.dispose();
    assert.equal(h.pending.size, 0);
  });
});
