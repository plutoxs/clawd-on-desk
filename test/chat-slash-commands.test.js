"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert");

const { HERMES_COMMANDS, filterHermesCommands } = require("../src/chat-slash-commands");

describe("HERMES_COMMANDS registry", () => {
  it("entries are well-formed", () => {
    assert.ok(HERMES_COMMANDS.length > 30);
    for (const cmd of HERMES_COMMANDS) {
      assert.match(cmd.name, /^[a-z0-9-]+$/, `name: ${cmd.name}`);
      assert.ok(Array.isArray(cmd.aliases), `aliases: ${cmd.name}`);
      assert.strictEqual(typeof cmd.args, "string", `args: ${cmd.name}`);
      assert.ok(cmd.description && typeof cmd.description === "string", `description: ${cmd.name}`);
    }
  });

  it("names and aliases never collide", () => {
    const seen = new Set();
    for (const cmd of HERMES_COMMANDS) {
      for (const key of [cmd.name, ...cmd.aliases]) {
        assert.ok(!seen.has(key), `duplicate command key: ${key}`);
        seen.add(key);
      }
    }
  });

  it("excludes CLI-only and platform-internal hermes commands", () => {
    const names = new Set(HERMES_COMMANDS.map((c) => c.name));
    for (const excluded of ["quit", "history", "config", "cron", "start", "topic"]) {
      assert.ok(!names.has(excluded), `should not surface /${excluded}`);
    }
  });

  it("keeps the approval keywords the relay approval cards reply with", () => {
    // protocol.js APPROVAL_CHOICES sends /approve and /deny as plain text; the
    // menu should agree these exist so a manual reply is discoverable too.
    const names = new Set(HERMES_COMMANDS.map((c) => c.name));
    assert.ok(names.has("approve"));
    assert.ok(names.has("deny"));
  });
});

describe("filterHermesCommands", () => {
  it("lists every command on a bare slash", () => {
    assert.strictEqual(filterHermesCommands("/").length, HERMES_COMMANDS.length);
  });

  it("filters by name prefix", () => {
    const names = filterHermesCommands("/comp").map((c) => c.name);
    assert.deepStrictEqual(names, ["compress"]);
  });

  it("matches aliases too", () => {
    assert.ok(filterHermesCommands("/bg").some((c) => c.name === "background"));
    assert.ok(filterHermesCommands("/fork").some((c) => c.name === "branch"));
    assert.ok(filterHermesCommands("/reset").some((c) => c.name === "new"));
  });

  it("is case-insensitive", () => {
    assert.ok(filterHermesCommands("/HELP").some((c) => c.name === "help"));
  });

  it("closes once the draft grows past the command token", () => {
    assert.deepStrictEqual(filterHermesCommands("/deny all"), []);
    assert.deepStrictEqual(filterHermesCommands("/new\nx"), []);
  });

  it("ignores non-slash drafts and unknown commands", () => {
    assert.deepStrictEqual(filterHermesCommands(""), []);
    assert.deepStrictEqual(filterHermesCommands("hello"), []);
    assert.deepStrictEqual(filterHermesCommands("say /help"), []);
    assert.deepStrictEqual(filterHermesCommands("/zzzz"), []);
  });

  it("accepts a custom command list", () => {
    const list = [{ name: "x", aliases: [], args: "", description: "d" }];
    assert.strictEqual(filterHermesCommands("/x", list).length, 1);
    assert.strictEqual(filterHermesCommands("/y", list).length, 0);
  });
});
