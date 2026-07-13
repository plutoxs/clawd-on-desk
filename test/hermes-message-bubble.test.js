"use strict";

// Hermes proactive message bubble: passive-notify entry lifecycle (show /
// merge / DND suppress / resolve-to-open-chat) plus the DND backlog queue.

const assert = require("node:assert");
const Module = require("node:module");
const { describe, it, afterEach } = require("node:test");

const { createProactiveQueue } = require("../src/hermes-relay/proactive-queue");

const PERMISSION_MODULE_PATH = require.resolve("../src/permission");

function loadPermissionWithElectron(fakeElectron) {
  delete require.cache[PERMISSION_MODULE_PATH];
  const originalLoad = Module._load;
  Module._load = function patchedLoad(request) {
    if (request === "electron") return fakeElectron;
    return originalLoad.apply(this, arguments);
  };
  try {
    return require("../src/permission");
  } finally {
    Module._load = originalLoad;
  }
}

function createHarness(ctxOverrides = {}) {
  class FakeBrowserWindow {
    constructor() {
      this.destroyed = false;
      this._didFinishLoad = null;
      this._closedHandler = null;
      this.sentEvents = [];
      this.webContents = {
        once: (event, cb) => { if (event === "did-finish-load") this._didFinishLoad = cb; },
        send: (...args) => { this.sentEvents.push(args); },
      };
    }
    setAlwaysOnTop() {}
    setBounds() {}
    loadFile() { if (typeof this._didFinishLoad === "function") this._didFinishLoad(); }
    showInactive() {}
    setSkipTaskbar() {}
    on(event, cb) { if (event === "closed") this._closedHandler = cb; }
    isDestroyed() { return this.destroyed; }
    destroy() {
      this.destroyed = true;
      if (typeof this._closedHandler === "function") this._closedHandler();
    }
  }
  const fakeElectron = {
    BrowserWindow: Object.assign(FakeBrowserWindow, { fromWebContents() { return null; } }),
    globalShortcut: { register() { return true; }, unregister() {}, isRegistered() { return false; } },
  };
  const permissionFactory = loadPermissionWithElectron(fakeElectron);
  const openPetChatCalls = [];
  const ctx = {
    win: { isDestroyed() { return false; } },
    permDebugLog: null,
    hideBubbles: false,
    doNotDisturb: false,
    bubbleFollowPet: false,
    sessions: new Map(),
    getBubblePolicy: (kind) => (kind === "notification"
      ? { enabled: true, autoCloseMs: 30000 }
      : { enabled: true, autoCloseMs: 0 }),
    getSettingsSnapshot: () => ({ shortcuts: {} }),
    subscribeShortcuts: () => () => {},
    clearShortcutFailure: () => {},
    reportShortcutFailure: () => {},
    getPetWindowBounds: () => ({ x: 200, y: 200, width: 128, height: 128 }),
    getNearestWorkArea: () => ({ x: 0, y: 0, width: 1920, height: 1080 }),
    getHitRectScreen: () => null,
    getHudReservedOffset: () => 0,
    repositionUpdateBubble: () => {},
    focusTerminalForSession: () => {},
    guardAlwaysOnTop: () => {},
    reapplyMacVisibility: () => {},
    openPetChat: () => { openPetChatCalls.push(1); },
    ...ctxOverrides,
  };
  const api = permissionFactory(ctx);
  harnesses.push(api);
  return { api, ctx, openPetChatCalls };
}

const harnesses = [];

afterEach(() => {
  // Drop lingering auto-expire timers so the test process exits promptly.
  for (const api of harnesses.splice(0)) {
    try { api.clearHermesMessageBubbles("test-cleanup"); } catch {}
  }
  delete require.cache[PERMISSION_MODULE_PATH];
});

describe("hermes message bubble", () => {
  it("shows a passive HermesMessage entry", () => {
    const { api } = createHarness();
    api.showHermesMessageBubble({ text: "⏰ 该喝水了!" });
    assert.equal(api.pendingPermissions.length, 1);
    const entry = api.pendingPermissions[0];
    assert.equal(entry.toolName, "HermesMessage");
    assert.equal(entry.isHermesMessage, true);
    assert.equal(entry.toolInput.text, "⏰ 该喝水了!");
    assert.equal(entry.agentId, "hermes");
  });

  it("merges repeat messages into one bubble with a running count", () => {
    const { api } = createHarness();
    api.showHermesMessageBubble({ text: "第一条" });
    api.showHermesMessageBubble({ text: "第二条" });
    assert.equal(api.pendingPermissions.length, 1);
    const entry = api.pendingPermissions[0];
    assert.equal(entry.hermesCount, 2);
    assert.equal(entry.toolInput.count, 2);
    assert.equal(entry.toolInput.text, "第二条");
  });

  it("suppresses under DND and disabled notification policy", () => {
    const dnd = createHarness({ doNotDisturb: true });
    dnd.api.showHermesMessageBubble({ text: "x" });
    assert.equal(dnd.api.pendingPermissions.length, 0);

    const off = createHarness({ getBubblePolicy: () => ({ enabled: false, autoCloseMs: 0 }) });
    off.api.showHermesMessageBubble({ text: "x" });
    assert.equal(off.api.pendingPermissions.length, 0);
  });

  it("allow (打开聊天) opens the pet chat and dismisses; deny only dismisses", () => {
    const { api, openPetChatCalls } = createHarness();
    api.showHermesMessageBubble({ text: "看看我" });
    const entry = api.pendingPermissions[0];
    api.resolvePermissionEntry(entry, "allow");
    assert.equal(openPetChatCalls.length, 1);
    assert.equal(api.pendingPermissions.length, 0);

    api.showHermesMessageBubble({ text: "再来一条" });
    const entry2 = api.pendingPermissions[0];
    api.resolvePermissionEntry(entry2, "deny");
    assert.equal(openPetChatCalls.length, 1);
    assert.equal(api.pendingPermissions.length, 0);
  });

  it("dismissPermissionsForDnd clears hermes entries", () => {
    const { api } = createHarness();
    api.showHermesMessageBubble({ text: "dnd 来了" });
    assert.equal(api.pendingPermissions.length, 1);
    api.dismissPermissionsForDnd();
    assert.equal(api.pendingPermissions.length, 0);
  });

  it("clearHermesMessageBubbles removes only hermes entries", () => {
    const { api } = createHarness();
    api.showHermesMessageBubble({ text: "a" });
    api.pendingPermissions.push({
      res: null, suggestions: [], sessionId: "s", bubble: null,
      toolName: "Bash", toolInput: {}, createdAt: Date.now(), agentId: "claude-code",
    });
    api.clearHermesMessageBubbles();
    assert.equal(api.pendingPermissions.length, 1);
    assert.equal(api.pendingPermissions[0].toolName, "Bash");
  });

  it("summary count carries through toolInput for the renderer", () => {
    const { api } = createHarness();
    api.showHermesMessageBubble({ text: "最近一条", count: 5 });
    assert.equal(api.pendingPermissions[0].toolInput.count, 5);
  });
});

describe("hermes proactive queue", () => {
  it("queues and flushes a summary with the latest text", () => {
    const q = createProactiveQueue();
    assert.equal(q.flush(), null);
    q.push({ kind: "system", text: "提醒 1" });
    q.push({ kind: "assistant", text: "提醒 2" });
    const summary = q.flush();
    assert.deepEqual(summary, { count: 2, latestText: "提醒 2" });
    assert.equal(q.flush(), null);
  });

  it("caps the backlog", () => {
    const q = createProactiveQueue({ maxItems: 3 });
    for (let i = 0; i < 6; i++) q.push({ text: `m${i}` });
    const summary = q.flush();
    assert.equal(summary.count, 3);
    assert.equal(summary.latestText, "m5");
  });

  it("clear drops everything", () => {
    const q = createProactiveQueue();
    q.push({ text: "x" });
    q.clear();
    assert.equal(q.flush(), null);
  });
});
