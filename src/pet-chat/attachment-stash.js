"use strict";

// Attachment path triage for the Hermes relay chat. media_urls carries local
// file paths (the gateway reads them straight off disk), and for normal files
// the ORIGINAL path is the right thing to send: no duplicate storage, and
// when the agent edits the file it edits the real one. But some drag sources
// hand us paths the gateway can never read — a macOS Photos drag materializes
// under a TCC-protected NSItemProvider temp dir that other processes get
// EPERM on and that vanishes right after the drag. Only those (and path-less
// drops) get their bytes copied into an app-owned stash.

const fsDefault = require("fs");
const pathDefault = require("path");

const DIR_NAME = "pet-chat-attachments";
const STASH_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_STASH_BYTES = 512 * 1024 * 1024;

// Drag-lifetime temp locations whose permissions/lifetime we don't control.
// Readability alone can't catch these: the drop target itself CAN read them
// during the drag, but they are gone (or EPERM to the gateway) moments later.
const EPHEMERAL_PATH_RE = /NSItemProvider|[\\/]TemporaryItems[\\/]/i;

function isEphemeralPath(p) {
  return EPHEMERAL_PATH_RE.test(String(p || ""));
}

function sanitizeName(name, pathModule = pathDefault) {
  const base = pathModule.basename(String(name || "")).replace(/[^\w.\- ]+/g, "_").trim();
  return base || "attachment.bin";
}

function createAttachmentStash({
  dir,
  fs = fsDefault,
  path: pathModule = pathDefault,
  now = Date.now,
} = {}) {
  if (typeof dir !== "string" || !dir) throw new TypeError("createAttachmentStash: dir is required");
  const stashDir = pathModule.join(dir, DIR_NAME);
  let seq = 0; // disambiguates same-millisecond stashes

  // True when the original path can go into media_urls as-is.
  function pathUsable(p) {
    const target = String(p || "");
    if (!target || isEphemeralPath(target)) return false;
    try {
      fs.accessSync(target, fs.constants.R_OK);
      return true;
    } catch {
      return false;
    }
  }

  // Best-effort TTL sweep so one-off copies don't accumulate forever.
  function cleanup() {
    let entries;
    try { entries = fs.readdirSync(stashDir); } catch { return; }
    const cutoff = now() - STASH_TTL_MS;
    for (const entry of entries) {
      const full = pathModule.join(stashDir, entry);
      try {
        if (fs.statSync(full).mtimeMs < cutoff) fs.unlinkSync(full);
      } catch {}
    }
  }

  // Persist attachment bytes under an app-owned path; returns "" on refusal.
  // Keeps the original extension so downstream MIME-by-extension keeps working.
  function stash(name, bytes) {
    const data = Buffer.isBuffer(bytes)
      ? bytes
      : ArrayBuffer.isView(bytes) ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
        : bytes instanceof ArrayBuffer ? Buffer.from(bytes)
          : null;
    if (!data || !data.length || data.length > MAX_STASH_BYTES) return "";
    try {
      fs.mkdirSync(stashDir, { recursive: true });
      cleanup();
      seq += 1;
      const file = pathModule.join(stashDir, `${now()}-${seq}-${sanitizeName(name, pathModule)}`);
      fs.writeFileSync(file, data);
      return file;
    } catch {
      return "";
    }
  }

  return { dir: stashDir, pathUsable, stash };
}

module.exports = {
  createAttachmentStash,
  isEphemeralPath,
  sanitizeName,
  DIR_NAME,
  STASH_TTL_MS,
  MAX_STASH_BYTES,
};
