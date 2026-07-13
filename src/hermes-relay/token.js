"use strict";

// Upgrade-token verification for the Hermes relay WS server, mirroring the
// gateway's `make_upgrade_token` (hermes-agent gateway/relay/auth.py):
//   token = base64url(`${gateway_id}:${exp}:${sig}`)
//   sig   = HMAC_SHA256(`${gateway_id}:${exp}`, secret).hexdigest()
// where exp is a unix-seconds expiry. The gateway sends it as
// `Authorization: Bearer <token>` on the WS upgrade when enrolled with a
// secret; without enrollment it dials unauthenticated.

const crypto = require("crypto");

function base64UrlDecode(input) {
  const normalized = String(input || "").replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  return Buffer.from(padded, "base64").toString("utf8");
}

function hmacHex(payload, secret) {
  return crypto.createHmac("sha256", Buffer.from(String(secret), "utf8"))
    .update(Buffer.from(String(payload), "utf8"))
    .digest("hex");
}

// Parse a bearer token into {gatewayId, exp, sig}; null when malformed.
function parseUpgradeToken(token) {
  if (typeof token !== "string" || !token) return null;
  let decoded;
  try { decoded = base64UrlDecode(token); } catch { return null; }
  // gateway_id may itself contain ':'; exp and sig never do, so split from the right.
  const lastColon = decoded.lastIndexOf(":");
  const midColon = decoded.lastIndexOf(":", lastColon - 1);
  if (lastColon < 0 || midColon < 0) return null;
  const gatewayId = decoded.slice(0, midColon);
  const expRaw = decoded.slice(midColon + 1, lastColon);
  const sig = decoded.slice(lastColon + 1);
  const exp = Number(expRaw);
  if (!gatewayId || !sig || !Number.isFinite(exp)) return null;
  return { gatewayId, exp, sig };
}

// Verify a bearer token against one or more accepted secrets (a list supports
// rotation, same as the connector's multi-secret verify list). Returns
// { ok, gatewayId?, reason? }.
function verifyUpgradeToken(token, { secrets, now = Math.floor(Date.now() / 1000) } = {}) {
  const secretList = (Array.isArray(secrets) ? secrets : [secrets]).filter(Boolean);
  if (!secretList.length) return { ok: false, reason: "no-secret-configured" };
  const parsed = parseUpgradeToken(token);
  if (!parsed) return { ok: false, reason: "malformed" };
  if (parsed.exp < now) return { ok: false, reason: "expired" };
  const payload = `${parsed.gatewayId}:${parsed.exp}`;
  for (const secret of secretList) {
    const expected = hmacHex(payload, secret);
    const a = Buffer.from(parsed.sig, "utf8");
    const b = Buffer.from(expected, "utf8");
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
      return { ok: true, gatewayId: parsed.gatewayId };
    }
  }
  return { ok: false, reason: "bad-signature" };
}

// Mint a token (test parity with the gateway side; Clawd itself never dials).
function makeUpgradeToken(gatewayId, secret, { ttlSeconds = 300, now = Math.floor(Date.now() / 1000) } = {}) {
  const exp = now + ttlSeconds;
  const sig = hmacHex(`${gatewayId}:${exp}`, secret);
  return Buffer.from(`${gatewayId}:${exp}:${sig}`, "utf8")
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function generateRelaySecret() {
  return crypto.randomBytes(24).toString("hex");
}

module.exports = {
  parseUpgradeToken,
  verifyUpgradeToken,
  makeUpgradeToken,
  generateRelaySecret,
};
