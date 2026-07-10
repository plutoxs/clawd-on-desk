"use strict";

// Claude subscription OAuth (PKCE authorization-code flow).
//
// Protocol matches Claude Code's own flow (same client_id): hosted callback
// page shows the user a `code#state` string to paste back. state = verifier.
// Token exchange/refresh use a JSON body, not form-urlencoded.

const crypto = require("crypto");

const CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
const AUTHORIZE_URL = "https://claude.ai/oauth/authorize";
const TOKEN_URL = "https://platform.claude.com/v1/oauth/token";
const REDIRECT_URI = "https://platform.claude.com/oauth/code/callback";
const SCOPES = "org:create_api_key user:profile user:inference";
// Refresh this long before expiry so an in-flight turn never straddles it.
const EXPIRY_BUFFER_MS = 5 * 60 * 1000;

function base64url(buf) {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function generatePkcePair(randomBytes = crypto.randomBytes) {
  const verifier = base64url(randomBytes(32));
  const challenge = base64url(crypto.createHash("sha256").update(verifier).digest());
  return { verifier, challenge };
}

function buildAuthorizeUrl({ verifier, challenge }) {
  const params = new URLSearchParams({
    code: "true",
    client_id: CLIENT_ID,
    response_type: "code",
    redirect_uri: REDIRECT_URI,
    scope: SCOPES,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: verifier,
  });
  return `${AUTHORIZE_URL}?${params.toString()}`;
}

// Accepts: full callback URL, `code#state`, or `code=X&state=Y`.
// Returns { code, state } or null if unparseable.
function parseCallbackInput(raw) {
  const text = String(raw || "").trim();
  if (!text) return null;

  if (/^https?:\/\//i.test(text)) {
    try {
      const url = new URL(text);
      const fromQuery = { code: url.searchParams.get("code"), state: url.searchParams.get("state") };
      if (fromQuery.code && fromQuery.state) return fromQuery;
      const frag = new URLSearchParams(url.hash.replace(/^#/, ""));
      const code = fromQuery.code || frag.get("code");
      const state = fromQuery.state || frag.get("state");
      if (code && state) return { code, state };
    } catch {}
    return null;
  }

  if (text.includes("code=") && text.includes("state=")) {
    const qs = new URLSearchParams(text);
    const code = qs.get("code");
    const state = qs.get("state");
    if (code && state) return { code, state };
  }

  const hashIdx = text.indexOf("#");
  if (hashIdx > 0 && hashIdx < text.length - 1) {
    return { code: text.slice(0, hashIdx).trim(), state: text.slice(hashIdx + 1).trim() };
  }
  return null;
}

function normalizeTokenResponse(data, now = Date.now()) {
  if (!data || typeof data.access_token !== "string" || !data.access_token) {
    throw new Error("oauth: token response missing access_token");
  }
  const expiresInSec = Number.isFinite(Number(data.expires_in)) ? Number(data.expires_in) : 3600;
  return {
    accessToken: data.access_token,
    refreshToken: typeof data.refresh_token === "string" ? data.refresh_token : "",
    expiresAt: now + expiresInSec * 1000,
  };
}

async function postTokenEndpoint(body, { fetchImpl = globalThis.fetch, now = Date.now } = {}) {
  const res = await fetchImpl(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    let detail = "";
    try { detail = (await res.text()).slice(0, 300); } catch {}
    throw new Error(`oauth: token endpoint ${res.status}${detail ? ` — ${detail}` : ""}`);
  }
  return normalizeTokenResponse(await res.json(), now());
}

function exchangeCode({ code, state, verifier }, opts = {}) {
  return postTokenEndpoint({
    grant_type: "authorization_code",
    client_id: CLIENT_ID,
    code,
    state,
    redirect_uri: REDIRECT_URI,
    code_verifier: verifier,
  }, opts);
}

function refreshTokens(refreshToken, opts = {}) {
  return postTokenEndpoint({
    grant_type: "refresh_token",
    client_id: CLIENT_ID,
    refresh_token: refreshToken,
  }, opts);
}

function tokenNeedsRefresh(tokens, now = Date.now()) {
  if (!tokens || !tokens.accessToken) return true;
  return !(Number(tokens.expiresAt) > now + EXPIRY_BUFFER_MS);
}

// Single-flight valid-token accessor over a token store ({load, save}).
// Returns the access token string, or throws if not connected / refresh fails.
function createTokenAccessor({ store, fetchImpl = globalThis.fetch, now = Date.now }) {
  let inflight = null;

  async function ensure() {
    const tokens = await store.load();
    if (!tokens || !tokens.accessToken) throw new Error("oauth: not connected");
    if (!tokenNeedsRefresh(tokens, now())) return tokens.accessToken;
    if (!tokens.refreshToken) throw new Error("oauth: token expired and no refresh token");
    const fresh = await refreshTokens(tokens.refreshToken, { fetchImpl, now });
    // Anthropic rotates refresh tokens; keep the old one only if none returned.
    if (!fresh.refreshToken) fresh.refreshToken = tokens.refreshToken;
    await store.save(fresh);
    return fresh.accessToken;
  }

  return async function getAccessToken() {
    if (inflight) return inflight;
    inflight = ensure().finally(() => { inflight = null; });
    return inflight;
  };
}

module.exports = {
  CLIENT_ID,
  AUTHORIZE_URL,
  TOKEN_URL,
  REDIRECT_URI,
  EXPIRY_BUFFER_MS,
  generatePkcePair,
  buildAuthorizeUrl,
  parseCallbackInput,
  normalizeTokenResponse,
  exchangeCode,
  refreshTokens,
  tokenNeedsRefresh,
  createTokenAccessor,
};
