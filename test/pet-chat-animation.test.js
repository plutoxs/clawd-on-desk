"use strict";

// Pet-chat animation lease (strategies 2 + 3): while a chat turn is in flight
// the pet "thinks", replies pulse "attention" silently, and agent-driven state
// is deferred (chat priority) then restored on turn end. Sleep / error /
// permission break the lease.

const { describe, it, beforeEach, afterEach, mock } = require("node:test");
const assert = require("node:assert");
const path = require("node:path");

const themeLoader = require("../src/theme-loader");
themeLoader.init(path.join(__dirname, "..", "src"));
const _theme = themeLoader.loadTheme("clawd");
const { createTranslator } = require("../src/i18n");

function makeCtx(overrides = {}) {
  const states = [];
  const sounds = [];
  const ctx = {
    lang: "en",
    theme: _theme,
    doNotDisturb: false,
    miniTransitioning: false,
    miniMode: false,
    mouseOverPet: false,
    idlePaused: false,
    forceEyeResend: false,
    eyePauseUntil: 0,
    mouseStillSince: Date.now(),
    miniSleepPeeked: false,
    playSound: (name) => sounds.push(name),
    flashTaskbar: () => sounds.push("flash"),
    sendToRenderer: (channel, state) => { if (channel === "state-change") states.push(state); },
    syncHitWin: () => {},
    sendToHitWin: () => {},
    miniPeekIn: () => {}, miniPeekOut: () => {},
    buildContextMenu: () => {}, buildTrayMenu: () => {},
    pendingPermissions: [],
    resolvePermissionEntry: () => {},
    dismissPermissionsForDnd: () => {},
    focusTerminalWindow: () => {},
    focusHostPlatform: "darwin",
    processKill: () => { const e = new Error("ESRCH"); e.code = "ESRCH"; throw e; },
    getCursorScreenPoint: () => ({ x: 100, y: 100 }),
    ...overrides,
  };
  ctx.t = createTranslator(() => ctx.lang);
  ctx._states = states;
  ctx._sounds = sounds;
  return ctx;
}

function currentState(ctx) {
  return ctx._states[ctx._states.length - 1];
}

describe("pet-chat animation lease", () => {
  let ctx, api;
  beforeEach(() => {
    mock.timers.enable({ apis: ["setTimeout"] });
    ctx = makeCtx();
    api = require("../src/state")(ctx);
  });
  afterEach(() => { mock.timers.reset(); });

  it("begin drives the pet to thinking", () => {
    api.petChatAnimBegin();
    assert.equal(currentState(ctx), "thinking");
  });

  it("pulse shows attention silently, then settles back to thinking", () => {
    api.petChatAnimBegin();
    ctx._sounds.length = 0;
    api.petChatAnimPulse();
    assert.equal(currentState(ctx), "attention");
    assert.equal(ctx._sounds.includes("complete"), false, "no completion chime on chat pulse");
    assert.equal(ctx._sounds.includes("flash"), false, "no taskbar flash on chat pulse");
    mock.timers.tick(1500);
    assert.equal(currentState(ctx), "thinking");
  });

  it("defers agent state while the lease is held (chat priority)", () => {
    api.petChatAnimBegin();
    assert.equal(currentState(ctx), "thinking");
    // An agent event tries to drive working — chat owns the pet, so it's deferred.
    api.setState("working");
    assert.equal(currentState(ctx), "thinking");
  });

  it("end celebrates then restores the resolved (agent) state", () => {
    // A real agent session is running (working) in the background.
    api.updateSession("s1", "working", "PreToolUse", { agentPid: 111, agentId: "claude-code", cwd: "/tmp" });
    api.petChatAnimBegin();
    assert.equal(currentState(ctx), "thinking"); // chat overrode working
    api.petChatAnimEnd({ celebrate: true });
    assert.equal(currentState(ctx), "attention"); // celebrate pulse
    mock.timers.tick(1500);
    // restored to what the sessions say now
    assert.equal(currentState(ctx), "working");
  });

  it("end without celebrate restores immediately", () => {
    api.petChatAnimBegin();
    api.petChatAnimEnd({ celebrate: false });
    assert.notEqual(currentState(ctx), "attention");
  });

  it("error breaks the lease and shows through", () => {
    // A session is in error; chat overrides to thinking, then the error breaks
    // the lease and re-resolves through (respecting thinking's MIN_DISPLAY).
    api.updateSession("s1", "error", "StopFailure", { agentPid: 111, agentId: "claude-code", cwd: "/tmp" });
    api.petChatAnimBegin();
    assert.equal(currentState(ctx), "thinking");
    api.setState("error"); // breaks lease; deferred by MIN_DISPLAY(thinking)
    mock.timers.tick(1200);
    assert.equal(currentState(ctx), "error");
  });

  it("permission notification breaks the lease", () => {
    api.updateSession("s1", "notification", "PermissionRequest", { agentPid: 111, agentId: "claude-code", cwd: "/tmp" });
    api.petChatAnimBegin();
    assert.equal(currentState(ctx), "thinking");
    api.setState("notification");
    mock.timers.tick(1200);
    assert.equal(currentState(ctx), "notification");
  });

  it("after end, agent state flows normally again", () => {
    api.petChatAnimBegin();
    api.petChatAnimEnd({ celebrate: false });
    api.setState("working");
    assert.equal(currentState(ctx), "working");
  });
});
