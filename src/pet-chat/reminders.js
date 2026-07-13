"use strict";

// Persistent reminder service behind the chat's Reminder UI card. Reminders
// live in a JSON file under userData so they survive restarts; on startup
// every stored reminder is re-armed, and one whose time passed while the app
// was closed fires immediately (a late reminder beats a silent one). Firing
// is delegated to onFire — the pet surface (speech bubble / notification)
// stays out of this module. All effects are injectable for tests, same style
// as attachment-stash.

const fsDefault = require("fs");
const pathDefault = require("path");

const FILE_NAME = "pet-chat-reminders.json";
const MAX_LABEL = 400;
const MAX_AHEAD_MS = 31 * 24 * 60 * 60 * 1000;
const MAX_TIMEOUT_MS = 0x7fffffff; // setTimeout's ceiling; longer waits re-arm

function createReminderService({
  dir,
  onFire,
  fs = fsDefault,
  path = pathDefault,
  now = Date.now,
  schedule = setTimeout,
  cancelTimer = clearTimeout,
} = {}) {
  if (typeof dir !== "string" || !dir) throw new TypeError("createReminderService: dir is required");
  if (typeof onFire !== "function") throw new TypeError("createReminderService: onFire is required");

  const file = path.join(dir, FILE_NAME);
  const items = new Map(); // id → { id, label, fireAt }
  const timers = new Map(); // id → timer handle

  function load() {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      return;
    }
    if (!Array.isArray(parsed)) return;
    for (const entry of parsed) {
      if (!entry || typeof entry !== "object") continue;
      const id = String(entry.id || "");
      const label = String(entry.label || "");
      const fireAt = Number(entry.fireAt);
      if (id && label && Number.isFinite(fireAt)) items.set(id, { id, label, fireAt });
    }
  }

  function save() {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file, JSON.stringify([...items.values()]));
    } catch {}
  }

  function fire(id) {
    const reminder = items.get(id);
    disarm(id);
    if (!reminder) return;
    items.delete(id);
    save();
    try { onFire(reminder); } catch {}
  }

  function disarm(id) {
    const timer = timers.get(id);
    if (timer != null) {
      try { cancelTimer(timer); } catch {}
      timers.delete(id);
    }
  }

  function arm(reminder) {
    disarm(reminder.id);
    const delay = reminder.fireAt - now();
    if (delay <= 0) { fire(reminder.id); return; } // missed while closed → fire now
    const timer = schedule(() => {
      // setTimeout can't span >~24.8 days; re-arm until the moment arrives.
      if (reminder.fireAt - now() <= 0) fire(reminder.id);
      else arm(reminder);
    }, Math.min(delay, MAX_TIMEOUT_MS));
    if (timer && typeof timer.unref === "function") timer.unref();
    timers.set(reminder.id, timer);
  }

  // Idempotent by id: re-setting from a repainted card replaces, never stacks.
  function set({ id, label, fireAt } = {}) {
    const cleanId = String(id || "").trim();
    const cleanLabel = String(label || "").trim();
    const at = Number(fireAt);
    if (!cleanId || cleanId.length > 80) return { ok: false, error: "bad id" };
    if (!cleanLabel || cleanLabel.length > MAX_LABEL) return { ok: false, error: "bad label" };
    if (!Number.isFinite(at) || at <= now() || at > now() + MAX_AHEAD_MS) {
      return { ok: false, error: "bad fireAt" };
    }
    const reminder = { id: cleanId, label: cleanLabel, fireAt: at };
    items.set(cleanId, reminder);
    save();
    arm(reminder);
    return { ok: true, fireAt: at };
  }

  function cancel(id) {
    const cleanId = String(id || "");
    if (!items.has(cleanId)) return false;
    disarm(cleanId);
    items.delete(cleanId);
    save();
    return true;
  }

  function list() {
    return [...items.values()].map((r) => ({ ...r }));
  }

  function dispose() {
    for (const id of [...timers.keys()]) disarm(id);
  }

  load();
  for (const reminder of [...items.values()]) arm(reminder);

  return { set, cancel, list, dispose, file };
}

module.exports = { createReminderService, FILE_NAME, MAX_AHEAD_MS };
