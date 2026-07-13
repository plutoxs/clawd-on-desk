"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { describe, it } = require("node:test");

const ROOT = path.join(__dirname, "..");
const CHAT_HTML = fs.readFileSync(path.join(ROOT, "src", "chat.html"), "utf8");
const THEME_CSS = fs.readFileSync(path.join(ROOT, "src", "chat-theme-tokens.css"), "utf8");
const SKINS = ["clawd", "calico", "cloudling"];
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

describe("chat theme assets", () => {
  it("loads the theme override stylesheet under the chat CSP", () => {
    assert.match(CHAT_HTML, /style-src 'self' 'unsafe-inline'/);
    assert.match(CHAT_HTML, /<link rel="stylesheet" href="chat-theme-tokens\.css">/);
  });

  for (const skin of SKINS) {
    it(`ships and references the ${skin} seamless background`, () => {
      const filename = `${skin}-chat-background.png`;
      const assetPath = path.join(ROOT, "assets", "backgrounds", "chat", filename);
      const png = fs.readFileSync(assetPath);

      assert.match(THEME_CSS, new RegExp(`data-skin="${skin}"`));
      assert.ok(THEME_CSS.includes(`url("../assets/backgrounds/chat/${filename}")`));
      assert.ok(png.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE));
    });
  }

  it("keeps explicit send-action states in the shared component skin", () => {
    for (const state of ["is-hover", "is-focus", "is-active", "is-loading", "is-error", "is-success"]) {
      assert.ok(THEME_CSS.includes(state), `missing ${state}`);
    }
    assert.match(THEME_CSS, /\[data-chat-action="send"\]:disabled/);
    assert.match(THEME_CSS, /prefers-reduced-motion: reduce/);
  });
});
