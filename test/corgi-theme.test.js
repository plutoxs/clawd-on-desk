"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const themeLoader = require("../src/theme-loader");
const { collectRequiredAssetFiles } = require("../src/theme-schema");

themeLoader.init(path.join(__dirname, "..", "src"));

const MINI_STATES = [
  "mini-idle",
  "mini-enter",
  "mini-enter-sleep",
  "mini-crabwalk",
  "mini-peek",
  "mini-alert",
  "mini-happy",
  "mini-sleep",
];

describe("built-in Corgi theme", () => {
  it("loads with tracked idle, full sleep, reactions, tiers, and mini mode", () => {
    const theme = themeLoader.loadTheme("corgi", { strict: true });

    assert.strictEqual(theme._builtin, true);
    assert.strictEqual(theme.schemaVersion, 1);
    assert.strictEqual(theme.eyeTracking.enabled, true);
    assert.deepStrictEqual(theme.eyeTracking.states, ["idle"]);
    assert.deepStrictEqual(theme.states.idle, ["idle-follow.svg"]);
    assert.strictEqual(theme.sleepSequence.mode, "full");

    for (const state of ["yawning", "dozing", "collapsing", "sleeping", "waking"]) {
      assert.ok(theme.states[state] && theme.states[state].length > 0, `${state} should have a visual`);
    }

    assert.deepStrictEqual(theme.workingTiers.map((tier) => tier.file), [
      "building.apng",
      "juggling.apng",
      "working.apng",
    ]);
    assert.deepStrictEqual(theme.jugglingTiers.map((tier) => tier.file), [
      "conducting.apng",
      "juggling.apng",
    ]);
    assert.ok(theme.reactions.drag.fileLeft);
    assert.ok(theme.reactions.drag.fileRight);
    assert.ok(theme.reactions.clickLeft.file);
    assert.ok(theme.reactions.clickRight.file);
    assert.ok(theme.reactions.annoyed.file);
    assert.ok(theme.reactions.double.files.length > 0);
    assert.strictEqual(theme.miniMode.supported, true);
    for (const state of MINI_STATES) {
      assert.ok(theme.miniMode.states[state] && theme.miniMode.states[state].length > 0, `${state} should exist`);
    }
    assert.deepStrictEqual(theme.miniMode.states["mini-working"], ["mini-working.apng"]);
  });

  it("ships real multi-frame APNG files for every declared APNG asset", () => {
    const theme = themeLoader.loadTheme("corgi", { strict: true });
    const assetsDir = path.join(__dirname, "..", "themes", "corgi", "assets");
    const declared = [...collectRequiredAssetFiles(theme)].filter((file) => file.endsWith(".apng"));

    assert.ok(declared.length >= 30, "the complete theme should declare the full animation set");
    for (const file of declared) {
      const contents = fs.readFileSync(path.join(assetsDir, file));
      const animationChunk = contents.indexOf(Buffer.from("acTL"));
      assert.ok(animationChunk >= 0, `${file} should contain an APNG animation control chunk`);
      assert.ok(contents.readUInt32BE(animationChunk + 4) > 1, `${file} should contain multiple frames`);
    }
  });
});
