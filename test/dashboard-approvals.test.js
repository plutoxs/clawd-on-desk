"use strict";

// Dashboard approval surface on permission.js: getDashboardApprovals()
// projects pendingPermissions into approval cards (permission / elicitation /
// plan), and decideDashboardApproval() routes decisions through the shared
// resolvePermissionEntry path. Electron is stubbed so the module loads headless.

const assert = require("node:assert");
const Module = require("node:module");
const { describe, it, afterEach } = require("node:test");

const PERMISSION_MODULE_PATH = require.resolve("../src/permission");

function loadPermission() {
  delete require.cache[PERMISSION_MODULE_PATH];
  const originalLoad = Module._load;
  Module._load = function patched(request) {
    if (request === "electron") {
      return {
        BrowserWindow: Object.assign(function FakeWin() {}, { fromWebContents() { return null; } }),
        globalShortcut: { register() { return true; }, unregister() {}, isRegistered() { return false; } },
      };
    }
    return originalLoad.apply(this, arguments);
  };
  try { return require("../src/permission"); } finally { Module._load = originalLoad; }
}

function makeApi() {
  const resolved = [];
  const factory = loadPermission();
  const api = factory({
    win: { isDestroyed() { return false; } },
    lang: "en",
    sessions: new Map([["sess-1", { cwd: "/home/me/proj" }]]),
    getBubblePolicy: () => ({ enabled: true, autoCloseMs: 0 }),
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
    // resolvePermissionEntry is internal; observe via the entry's res callback.
  });
  return { api, resolved };
}

// A pending entry as permission.js stores them. res captures the final reply.
function pushEntry(api, overrides = {}) {
  const replies = [];
  const entry = {
    res: {
      writableEnded: false,
      headersSent: false,
      writeHead() { return this; },
      end(body) { replies.push(body || ""); this.writableEnded = true; },
      on() {}, removeListener() {}, destroy() {},
    },
    replies,
    abortHandler: null,
    suggestions: [],
    sessionId: "sess-1",
    bubble: null,
    hideTimer: null,
    toolName: "Bash",
    toolInput: { command: "rm -rf /tmp/x", description: "clean tmp" },
    agentId: "claude-code",
    createdAt: Date.now(),
    ...overrides,
  };
  api.addPendingPermission(entry, "test");
  return entry;
}

afterEach(() => { delete require.cache[PERMISSION_MODULE_PATH]; });

describe("getDashboardApprovals", () => {
  it("projects a permission entry with title/detail/command and a stable id", () => {
    const { api } = makeApi();
    const entry = pushEntry(api);
    const approvals = api.getDashboardApprovals();
    assert.equal(approvals.length, 1);
    const ap = approvals[0];
    assert.equal(ap.kind, "permission");
    assert.equal(ap.sessionId, "sess-1");
    assert.ok(ap.approvalId && ap.approvalId === entry.approvalId);
    assert.ok(ap.title.includes("Bash"));
    assert.ok(ap.detail.includes("clean tmp")); // summary from description
    assert.equal(ap.command, "clean tmp"); // formatDetail prefers description
  });

  it("marks irreversible actions", () => {
    const { api } = makeApi();
    pushEntry(api, { toolName: "Bash", toolInput: { command: "rm -rf /important" } });
    const ap = api.getDashboardApprovals()[0];
    // detectIrreversible flags rm -rf; command inlines the real command.
    assert.ok(ap.irreversible);
    assert.equal(ap.command, "rm -rf /important");
  });

  it("projects suggestions when present", () => {
    const { api } = makeApi();
    pushEntry(api, {
      toolName: "Edit",
      toolInput: { file_path: "/a.js" },
      suggestions: [{ index: 0, type: "addRules", rules: [{ toolName: "Edit", behavior: "allow" }] }],
    });
    const ap = api.getDashboardApprovals()[0];
    assert.ok(Array.isArray(ap.suggestions) && ap.suggestions.length === 1);
    assert.equal(ap.suggestions[0].index, 0);
    assert.ok(ap.suggestions[0].label);
  });

  it("projects an elicitation entry with questions", () => {
    const { api } = makeApi();
    pushEntry(api, {
      isElicitation: true,
      toolName: "AskUserQuestion",
      toolInput: {
        description: "pick one",
        questions: [{ question: "Color?", header: "color", options: [{ label: "red" }, { label: "blue" }] }],
      },
    });
    const ap = api.getDashboardApprovals()[0];
    assert.equal(ap.kind, "elicitation");
    assert.equal(ap.questions.length, 1);
    assert.equal(ap.questions[0].options.length, 2);
  });

  it("projects a plan entry with plan text", () => {
    const { api } = makeApi();
    pushEntry(api, { toolName: "ExitPlanMode", toolInput: { plan: "1. do X\n2. do Y" } });
    const ap = api.getDashboardApprovals()[0];
    assert.equal(ap.kind, "plan");
    assert.ok(ap.plan.includes("do X"));
  });

  it("skips passive-notify and passthrough entries", () => {
    const { api } = makeApi();
    pushEntry(api, { toolName: "CodexExec", isCodexNotify: true });
    pushEntry(api, { toolName: "TaskCreate" });
    assert.equal(api.getDashboardApprovals().length, 0);
  });
});

describe("decideDashboardApproval", () => {
  it("returns not-found for an unknown id", () => {
    const { api } = makeApi();
    assert.deepEqual(api.decideDashboardApproval("nope", "allow"), { ok: false, status: "not-found" });
  });

  it("allow resolves the entry and clears it from pending", () => {
    const { api } = makeApi();
    const entry = pushEntry(api);
    const res = api.decideDashboardApproval(entry.approvalId, "allow");
    assert.deepEqual(res, { ok: true, status: "decided" });
    assert.equal(api.getDashboardApprovals().length, 0);
    assert.ok(entry.res.writableEnded);
  });

  it("deny resolves the entry", () => {
    const { api } = makeApi();
    const entry = pushEntry(api);
    api.decideDashboardApproval(entry.approvalId, "deny");
    assert.equal(api.pendingPermissions.length, 0);
  });

  it("plan approve/revise route correctly", () => {
    const { api } = makeApi();
    const approve = pushEntry(api, { toolName: "ExitPlanMode", toolInput: { plan: "p" } });
    api.decideDashboardApproval(approve.approvalId, "allow");
    assert.equal(api.pendingPermissions.length, 0);

    const revise = pushEntry(api, { toolName: "ExitPlanMode", toolInput: { plan: "p" }, sessionId: "sess-1" });
    api.decideDashboardApproval(revise.approvalId, { type: "plan-feedback", feedback: "use fewer steps" });
    assert.equal(api.pendingPermissions.length, 0);
    assert.ok(revise.replies.length > 0);
  });

  it("elicitation-submit resolves with updated input", () => {
    const { api } = makeApi();
    const entry = pushEntry(api, {
      isElicitation: true,
      toolName: "AskUserQuestion",
      toolInput: { questions: [{ question: "Color?", header: "color", options: [{ label: "red" }] }] },
    });
    api.decideDashboardApproval(entry.approvalId, { type: "elicitation-submit", answers: { color: "red" } });
    assert.equal(api.pendingPermissions.length, 0);
  });
});
