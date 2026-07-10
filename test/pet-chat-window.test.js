"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert");

const { __test, registerPetChatIpc } = require("../src/chat-window");
const { computeChatWindowBounds } = __test;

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

describe("registerPetChatIpc", () => {
  it("registers channels and disposes them all", () => {
    const listeners = new Map();
    const ipcMain = {
      on: (channel, listener) => listeners.set(channel, listener),
      removeListener: (channel) => listeners.delete(channel),
    };
    const calls = [];
    const petChat = new Proxy({}, {
      get: (_, prop) => (...args) => calls.push([prop, args.length]),
    });
    const registration = registerPetChatIpc({ ipcMain, petChat });
    assert.ok(listeners.has("pet-chat-send"));
    assert.ok(listeners.has("pet-chat-approval"));
    assert.ok(listeners.has("pet-chat-oauth-complete"));

    listeners.get("pet-chat-send")({ sender: {} }, "hi");
    assert.deepStrictEqual(calls[0], ["handleSend", 2]);

    registration.dispose();
    assert.strictEqual(listeners.size, 0);
  });
});
