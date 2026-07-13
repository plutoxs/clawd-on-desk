"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert");

const { __test } = require("../src/app-window-capture");
const { filterWindowSources, screenAccessStatusFor } = __test;

describe("filterWindowSources (work-with-apps picker)", () => {
  const src = (id, name) => ({ id, name });

  it("keeps ordinary app windows", () => {
    const out = filterWindowSources([src("window:1:0", "VS Code"), src("window:2:0", "Safari")], []);
    assert.deepStrictEqual(out.map((s) => s.name), ["VS Code", "Safari"]);
  });

  it("drops our own windows by title", () => {
    const out = filterWindowSources(
      [src("window:1:0", "Clawd"), src("window:2:0", "Terminal")],
      ["Clawd", ""],
    );
    assert.deepStrictEqual(out.map((s) => s.name), ["Terminal"]);
  });

  it("drops unnamed / malformed sources", () => {
    const out = filterWindowSources(
      [src("window:1:0", ""), src("window:2:0", "   "), src("", "Ghost"), null, src("window:3:0", "Notes")],
      [],
    );
    assert.deepStrictEqual(out.map((s) => s.name), ["Notes"]);
  });

  it("tolerates missing inputs", () => {
    assert.deepStrictEqual(filterWindowSources(null, null), []);
  });
});

describe("screenAccessStatusFor", () => {
  it("is implicitly granted off macOS", () => {
    assert.equal(screenAccessStatusFor("win32", () => "denied"), "granted");
    assert.equal(screenAccessStatusFor("linux", () => "denied"), "granted");
  });

  it("asks the system on macOS", () => {
    assert.equal(screenAccessStatusFor("darwin", () => "denied"), "denied");
    assert.equal(screenAccessStatusFor("darwin", () => "granted"), "granted");
  });

  it("degrades to unknown when the probe throws", () => {
    assert.equal(screenAccessStatusFor("darwin", () => { throw new Error("boom"); }), "unknown");
  });
});
