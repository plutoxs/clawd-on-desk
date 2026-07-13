"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  createAttachmentStash,
  isEphemeralPath,
  sanitizeName,
  DIR_NAME,
  STASH_TTL_MS,
} = require("../src/pet-chat/attachment-stash");

function makeUserDataDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "clawd-att-stash-"));
}

describe("isEphemeralPath", () => {
  it("flags macOS Photos NSItemProvider drag temp paths", () => {
    assert.equal(isEphemeralPath(
      "/private/var/folders/rc/x0/T/TemporaryItems/com.apple.Photos.NSItemProvider/uuid=1&cap=true.png/IMG_9479.png",
    ), true);
  });
  it("flags TemporaryItems on either slash style", () => {
    assert.equal(isEphemeralPath("/var/x/TemporaryItems/foo.png"), true);
    assert.equal(isEphemeralPath("C:\\Users\\a\\TemporaryItems\\foo.png"), true);
  });
  it("leaves normal user paths alone", () => {
    assert.equal(isEphemeralPath("/Users/me/Desktop/photo.png"), false);
    assert.equal(isEphemeralPath("/Users/me/Documents/temporaryitems.md"), false);
    assert.equal(isEphemeralPath(""), false);
  });
});

describe("sanitizeName", () => {
  it("keeps the extension and strips path/odd characters", () => {
    assert.equal(sanitizeName("../..//IMG 9479.png"), "IMG 9479.png");
    assert.equal(sanitizeName("报告:final?.pdf"), "_final_.pdf");
  });
  it("falls back when nothing usable remains", () => {
    assert.equal(sanitizeName(""), "attachment.bin");
  });
});

describe("createAttachmentStash", () => {
  it("requires dir", () => {
    assert.throws(() => createAttachmentStash({}), TypeError);
  });

  it("pathUsable: readable real file yes, missing no, ephemeral no", () => {
    const dir = makeUserDataDir();
    const stash = createAttachmentStash({ dir });
    const real = path.join(dir, "real.png");
    fs.writeFileSync(real, "x");
    assert.equal(stash.pathUsable(real), true);
    assert.equal(stash.pathUsable(path.join(dir, "missing.png")), false);
    assert.equal(stash.pathUsable(""), false);
    // Ephemeral pattern wins even if the file happens to be readable now —
    // it will be gone / EPERM by the time the gateway reads it.
    const eph = path.join(dir, "TemporaryItems", "IMG.png");
    fs.mkdirSync(path.dirname(eph), { recursive: true });
    fs.writeFileSync(eph, "x");
    assert.equal(stash.pathUsable(eph), false);
  });

  it("stash writes bytes under the app dir, keeping the extension", () => {
    const dir = makeUserDataDir();
    const stash = createAttachmentStash({ dir, now: () => 1000 });
    const out = stash.stash("IMG_9479.png", new Uint8Array([1, 2, 3]));
    assert.ok(out.startsWith(path.join(dir, DIR_NAME)));
    assert.ok(out.endsWith("IMG_9479.png"));
    assert.deepEqual([...fs.readFileSync(out)], [1, 2, 3]);
  });

  it("stash disambiguates same-millisecond names", () => {
    const dir = makeUserDataDir();
    const stash = createAttachmentStash({ dir, now: () => 1000 });
    const a = stash.stash("a.png", new Uint8Array([1]));
    const b = stash.stash("a.png", new Uint8Array([2]));
    assert.notEqual(a, b);
    assert.deepEqual([...fs.readFileSync(a)], [1]);
    assert.deepEqual([...fs.readFileSync(b)], [2]);
  });

  it("stash refuses empty or non-binary payloads", () => {
    const stash = createAttachmentStash({ dir: makeUserDataDir() });
    assert.equal(stash.stash("a.png", new Uint8Array(0)), "");
    assert.equal(stash.stash("a.png", "not-bytes"), "");
    assert.equal(stash.stash("a.png", null), "");
  });

  it("cleans stale copies past the TTL on the next stash", () => {
    const dir = makeUserDataDir();
    // The sweep compares the injected clock against REAL file mtimes, so the
    // fake clock must live on the real epoch.
    let clock = Date.now();
    const stash = createAttachmentStash({ dir, now: () => clock });
    const old = stash.stash("old.png", new Uint8Array([1]));
    clock += STASH_TTL_MS + 60_000;
    const fresh = stash.stash("fresh.png", new Uint8Array([2]));
    assert.equal(fs.existsSync(old), false);
    assert.equal(fs.existsSync(fresh), true);
  });
});
