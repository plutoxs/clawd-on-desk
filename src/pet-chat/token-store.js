"use strict";

// Pet-chat OAuth token storage: single JSON file under userData, atomic
// temp+rename write, best-effort 0600 (same posture as telegram-token-store).
// Also carries the small chat config (model) so MVP needs no prefs surgery.

const fsDefault = require("fs");
const pathDefault = require("path");

const FILE_NAME = "pet-chat-oauth.json";

function createPetChatTokenStore({ dir, fs = fsDefault, path: pathModule = pathDefault } = {}) {
  if (typeof dir !== "string" || !dir) {
    throw new TypeError("createPetChatTokenStore: dir is required");
  }
  const filePath = pathModule.join(dir, FILE_NAME);

  function readAll() {
    try {
      const parsed = JSON.parse(String(fs.readFileSync(filePath, "utf8")));
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }

  function writeAll(data) {
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, filePath);
    try { fs.chmodSync(filePath, 0o600); } catch {}
  }

  return {
    filePath,

    async load() {
      const data = readAll();
      if (!data.tokens || typeof data.tokens.accessToken !== "string") return null;
      return {
        accessToken: data.tokens.accessToken,
        refreshToken: typeof data.tokens.refreshToken === "string" ? data.tokens.refreshToken : "",
        expiresAt: Number(data.tokens.expiresAt) || 0,
      };
    },

    async save(tokens) {
      if (!tokens || typeof tokens.accessToken !== "string" || !tokens.accessToken) {
        throw new Error("petChatTokenStore: refusing to save empty tokens");
      }
      const data = readAll();
      data.tokens = {
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken || "",
        expiresAt: Number(tokens.expiresAt) || 0,
      };
      writeAll(data);
    },

    async clear() {
      const data = readAll();
      delete data.tokens;
      writeAll(data);
    },

    async getConfig() {
      const data = readAll();
      return data.config && typeof data.config === "object" ? data.config : {};
    },

    async setConfig(patch) {
      const data = readAll();
      data.config = { ...(data.config || {}), ...(patch || {}) };
      writeAll(data);
    },
  };
}

module.exports = { createPetChatTokenStore, FILE_NAME };
