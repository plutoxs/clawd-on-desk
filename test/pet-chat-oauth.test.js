"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert");

const {
  generatePkcePair,
  buildAuthorizeUrl,
  parseCallbackInput,
  normalizeTokenResponse,
  tokenNeedsRefresh,
  createTokenAccessor,
  EXPIRY_BUFFER_MS,
  CLIENT_ID,
  REDIRECT_URI,
} = require("../src/pet-chat/oauth");

describe("generatePkcePair / buildAuthorizeUrl", () => {
  it("produces base64url verifier and S256 challenge", () => {
    const { verifier, challenge } = generatePkcePair();
    assert.match(verifier, /^[A-Za-z0-9_-]{40,}$/);
    assert.match(challenge, /^[A-Za-z0-9_-]{40,}$/);
    assert.notStrictEqual(verifier, challenge);
  });

  it("builds authorize url with state=verifier and required params", () => {
    const url = new URL(buildAuthorizeUrl({ verifier: "ver123", challenge: "cha456" }));
    assert.strictEqual(url.origin + url.pathname, "https://claude.ai/oauth/authorize");
    assert.strictEqual(url.searchParams.get("client_id"), CLIENT_ID);
    assert.strictEqual(url.searchParams.get("state"), "ver123");
    assert.strictEqual(url.searchParams.get("code_challenge"), "cha456");
    assert.strictEqual(url.searchParams.get("code_challenge_method"), "S256");
    assert.strictEqual(url.searchParams.get("redirect_uri"), REDIRECT_URI);
    assert.strictEqual(url.searchParams.get("code"), "true");
  });
});

describe("parseCallbackInput", () => {
  it("parses code#state", () => {
    assert.deepStrictEqual(parseCallbackInput("  abc#def "), { code: "abc", state: "def" });
  });

  it("parses full callback URL", () => {
    const parsed = parseCallbackInput(
      "https://platform.claude.com/oauth/code/callback?code=abc&state=def",
    );
    assert.deepStrictEqual(parsed, { code: "abc", state: "def" });
  });

  it("parses query-string style", () => {
    assert.deepStrictEqual(parseCallbackInput("code=abc&state=def"), { code: "abc", state: "def" });
  });

  it("rejects garbage", () => {
    assert.strictEqual(parseCallbackInput(""), null);
    assert.strictEqual(parseCallbackInput("just-a-code"), null);
    assert.strictEqual(parseCallbackInput("https://example.com/no-params"), null);
  });
});

describe("normalizeTokenResponse / tokenNeedsRefresh", () => {
  it("computes expiresAt from expires_in", () => {
    const now = 1_000_000;
    const t = normalizeTokenResponse(
      { access_token: "at", refresh_token: "rt", expires_in: 60 },
      now,
    );
    assert.deepStrictEqual(t, { accessToken: "at", refreshToken: "rt", expiresAt: now + 60_000 });
  });

  it("throws without access_token", () => {
    assert.throws(() => normalizeTokenResponse({}), /access_token/);
  });

  it("needs refresh inside the buffer window", () => {
    const now = 1_000_000;
    const fresh = { accessToken: "a", expiresAt: now + EXPIRY_BUFFER_MS + 1000 };
    const stale = { accessToken: "a", expiresAt: now + EXPIRY_BUFFER_MS - 1000 };
    assert.strictEqual(tokenNeedsRefresh(fresh, now), false);
    assert.strictEqual(tokenNeedsRefresh(stale, now), true);
    assert.strictEqual(tokenNeedsRefresh(null, now), true);
  });
});

describe("createTokenAccessor", () => {
  function memStore(initial) {
    let tokens = initial;
    return {
      load: async () => tokens,
      save: async (t) => { tokens = t; },
      current: () => tokens,
    };
  }

  it("returns token directly when fresh", async () => {
    const now = 1_000_000;
    const store = memStore({ accessToken: "fresh", refreshToken: "r", expiresAt: now + 10 * 60_000 });
    const get = createTokenAccessor({ store, now: () => now, fetchImpl: () => { throw new Error("no fetch expected"); } });
    assert.strictEqual(await get(), "fresh");
  });

  it("refreshes when stale, saves rotated tokens, single-flights", async () => {
    const now = 1_000_000;
    const store = memStore({ accessToken: "old", refreshToken: "r1", expiresAt: now + 1000 });
    let calls = 0;
    const fetchImpl = async (url, init) => {
      calls += 1;
      const body = JSON.parse(init.body);
      assert.strictEqual(body.grant_type, "refresh_token");
      assert.strictEqual(body.refresh_token, "r1");
      return {
        ok: true,
        json: async () => ({ access_token: "new", refresh_token: "r2", expires_in: 3600 }),
      };
    };
    const get = createTokenAccessor({ store, now: () => now, fetchImpl });
    const [a, b] = await Promise.all([get(), get()]);
    assert.strictEqual(a, "new");
    assert.strictEqual(b, "new");
    assert.strictEqual(calls, 1); // single-flight
    assert.strictEqual(store.current().refreshToken, "r2");
  });

  it("throws when not connected", async () => {
    const get = createTokenAccessor({ store: memStore(null) });
    await assert.rejects(() => get(), /not connected/);
  });
});
