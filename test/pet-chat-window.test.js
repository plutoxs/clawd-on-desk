"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert");

const { __test, registerPetChatIpc } = require("../src/chat-window");
const { computeChatWindowBounds, computeResizedBounds, isShortReply, isWebUrl, hardenWebviewPrefs, stripEmbedderTokens } = __test;

describe("isShortReply (bubble vs open-window, §8.4)", () => {
  it("treats a 1-2 sentence, short message as short", () => {
    assert.equal(isShortReply("好的!"), true);
    assert.equal(isShortReply("在的,刚睡醒~"), true);
    assert.equal(isShortReply("Sure, on it."), true);
  });
  it("treats 3+ sentences as long", () => {
    assert.equal(isShortReply("第一句。第二句。第三句。"), false);
  });
  it("treats a long single sentence as long", () => {
    assert.equal(isShortReply("x".repeat(121)), false);
  });
  it("treats empty as not short (nothing to bubble)", () => {
    assert.equal(isShortReply(""), false);
    assert.equal(isShortReply("   "), false);
  });
});

const workArea = { x: 0, y: 0, width: 1920, height: 1040 };

describe("computeChatWindowBounds", () => {
  it("prefers the roomier side (right of pet)", () => {
    const bounds = computeChatWindowBounds({
      petBounds: { x: 100, y: 600, width: 160, height: 160 },
      workArea,
      width: 380,
      height: 520,
    });
    assert.strictEqual(bounds.x, 270); // pet right edge + gap
    assert.strictEqual(bounds.y, 240); // bottom-aligned with pet
    assert.strictEqual(bounds.width, 380);
  });

  it("flips to the left when the pet hugs the right edge", () => {
    const bounds = computeChatWindowBounds({
      petBounds: { x: 1700, y: 600, width: 160, height: 160 },
      workArea,
      width: 380,
      height: 520,
    });
    assert.ok(bounds.x + bounds.width <= 1700); // fully left of the pet
  });

  it("clamps into the work area", () => {
    const bounds = computeChatWindowBounds({
      petBounds: { x: 0, y: 0, width: 160, height: 160 },
      workArea,
      width: 380,
      height: 520,
    });
    assert.ok(bounds.x >= workArea.x);
    assert.ok(bounds.y >= workArea.y);
    assert.ok(bounds.x + bounds.width <= workArea.x + workArea.width);
    assert.ok(bounds.y + bounds.height <= workArea.y + workArea.height);
  });
});

describe("computeResizedBounds (custom grip resize)", () => {
  const base = { x: 100, y: 100, width: 400, height: 500 };

  it("east grip grows width, keeping the left edge anchored", () => {
    const b = computeResizedBounds({ base, edge: "e", dx: 60, dy: 0 });
    assert.deepStrictEqual(b, { x: 100, y: 100, width: 460, height: 500 });
  });

  it("west grip grows width leftwards, keeping the right edge anchored", () => {
    const b = computeResizedBounds({ base, edge: "w", dx: -60, dy: 0 });
    assert.deepStrictEqual(b, { x: 40, y: 100, width: 460, height: 500 });
  });

  it("north-west corner resizes both axes, anchoring bottom-right", () => {
    const b = computeResizedBounds({ base, edge: "nw", dx: -30, dy: -40 });
    assert.deepStrictEqual(b, { x: 70, y: 60, width: 430, height: 540 });
    assert.strictEqual(b.x + b.width, base.x + base.width);
    assert.strictEqual(b.y + b.height, base.y + base.height);
  });

  it("clamps to minimums and keeps the anchored edge fixed while clamped", () => {
    const b = computeResizedBounds({ base, edge: "nw", dx: 999, dy: 999, minWidth: 320, minHeight: 380 });
    assert.strictEqual(b.width, 320);
    assert.strictEqual(b.height, 380);
    assert.strictEqual(b.x + b.width, base.x + base.width);
    assert.strictEqual(b.y + b.height, base.y + base.height);
  });

  it("clamps to the provided maximums", () => {
    const b = computeResizedBounds({ base, edge: "se", dx: 9999, dy: 9999, maxWidth: 800, maxHeight: 900 });
    assert.strictEqual(b.width, 800);
    assert.strictEqual(b.height, 900);
    assert.strictEqual(b.x, base.x);
    assert.strictEqual(b.y, base.y);
  });
});

describe("link-preview webview guest policy", () => {
  it("accepts only http(s) URLs", () => {
    assert.equal(isWebUrl("https://example.com/a?b=1"), true);
    assert.equal(isWebUrl("http://example.com"), true);
    assert.equal(isWebUrl("file:///etc/passwd"), false);
    assert.equal(isWebUrl("javascript:alert(1)"), false);
    assert.equal(isWebUrl("about:blank"), false);
    assert.equal(isWebUrl(""), false);
    assert.equal(isWebUrl(null), false);
  });

  it("blocks attach for non-web srcs", () => {
    assert.equal(hardenWebviewPrefs({}, { src: "https://example.com" }), true);
    assert.equal(hardenWebviewPrefs({}, { src: "file:///Users/me/secret.txt" }), false);
    assert.equal(hardenWebviewPrefs({}, {}), false);
    assert.equal(hardenWebviewPrefs({}, null), false);
  });

  it("scrubs embedder tokens from the UA so login providers don't reject popups", () => {
    const ua = "Mozilla/5.0 (Macintosh) AppleWebKit/537.36 (KHTML, like Gecko) clawd-on-desk/1.2.3 Chrome/120.0.0.0 Electron/28.1.0 Safari/537.36";
    const clean = stripEmbedderTokens(ua);
    assert.doesNotMatch(clean, /Electron/);
    assert.doesNotMatch(clean, /clawd-on-desk/);
    assert.match(clean, /Chrome\/120\.0\.0\.0/);
    assert.equal(stripEmbedderTokens(null), "");
  });

  it("strips preload and node powers from guest prefs even if the renderer asked", () => {
    const prefs = {
      preload: "/evil.js",
      preloadURL: "file:///evil.js",
      nodeIntegration: true,
      contextIsolation: false,
      sandbox: false,
    };
    hardenWebviewPrefs(prefs, { src: "https://example.com" });
    assert.equal("preload" in prefs, false);
    assert.equal("preloadURL" in prefs, false);
    assert.equal(prefs.nodeIntegration, false);
    assert.equal(prefs.nodeIntegrationInSubFrames, false);
    assert.equal(prefs.contextIsolation, true);
    assert.equal(prefs.sandbox, true);
  });
});

describe("registerPetChatIpc", () => {
  it("registers channels and disposes them all", () => {
    const listeners = new Map();
    const handlers = new Map();
    const ipcMain = {
      on: (channel, listener) => listeners.set(channel, listener),
      removeListener: (channel) => listeners.delete(channel),
      handle: (channel, listener) => handlers.set(channel, listener),
      removeHandler: (channel) => handlers.delete(channel),
    };
    const calls = [];
    const petChat = new Proxy({}, {
      get: (_, prop) => (...args) => calls.push([prop, args.length]),
    });
    const registration = registerPetChatIpc({ ipcMain, petChat });
    assert.ok(listeners.has("pet-chat-send"));
    assert.ok(listeners.has("pet-chat-approval"));
    assert.ok(listeners.has("pet-chat-oauth-complete"));
    assert.ok(handlers.has("pet-chat-check-path"));
    assert.ok(handlers.has("pet-chat-stash-file"));

    listeners.get("pet-chat-send")({ sender: {} }, "hi");
    assert.deepStrictEqual(calls[0], ["handleSend", 2]);

    registration.dispose();
    assert.strictEqual(listeners.size, 0);
    assert.strictEqual(handlers.size, 0);
  });
});
