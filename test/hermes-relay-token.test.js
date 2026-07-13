"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert");
const crypto = require("crypto");

const {
  parseUpgradeToken,
  verifyUpgradeToken,
  makeUpgradeToken,
  generateRelaySecret,
} = require("../src/hermes-relay/token");

// Byte-parity vector with the gateway's auth.py:
//   payload = f"{gateway_id}:{exp}"
//   sig     = HMAC_SHA256(payload, secret).hexdigest()
//   token   = base64url(f"{payload}:{sig}") without padding
function pythonStyleToken(gatewayId, exp, secret) {
  const payload = `${gatewayId}:${exp}`;
  const sig = crypto.createHmac("sha256", secret).update(payload).digest("hex");
  return Buffer.from(`${payload}:${sig}`, "utf8")
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

describe("hermes-relay token", () => {
  it("verifies a token minted the way gateway auth.py does", () => {
    const now = 1_800_000_000;
    const token = pythonStyleToken("gw-1", now + 300, "s3cret");
    const verdict = verifyUpgradeToken(token, { secrets: ["s3cret"], now });
    assert.equal(verdict.ok, true);
    assert.equal(verdict.gatewayId, "gw-1");
  });

  it("makeUpgradeToken matches the python-style construction", () => {
    const now = 1_800_000_000;
    assert.equal(
      makeUpgradeToken("gw-1", "s3cret", { ttlSeconds: 300, now }),
      pythonStyleToken("gw-1", now + 300, "s3cret"),
    );
  });

  it("rejects expired tokens", () => {
    const now = 1_800_000_000;
    const token = makeUpgradeToken("gw-1", "s3cret", { ttlSeconds: 300, now: now - 600 });
    const verdict = verifyUpgradeToken(token, { secrets: ["s3cret"], now });
    assert.equal(verdict.ok, false);
    assert.equal(verdict.reason, "expired");
  });

  it("rejects a bad signature", () => {
    const now = 1_800_000_000;
    const token = makeUpgradeToken("gw-1", "other-secret", { now });
    const verdict = verifyUpgradeToken(token, { secrets: ["s3cret"], now });
    assert.equal(verdict.ok, false);
    assert.equal(verdict.reason, "bad-signature");
  });

  it("accepts the secondary secret during rotation", () => {
    const now = 1_800_000_000;
    const token = makeUpgradeToken("gw-1", "old-secret", { now });
    const verdict = verifyUpgradeToken(token, { secrets: ["new-secret", "old-secret"], now });
    assert.equal(verdict.ok, true);
  });

  it("supports gateway ids containing colons", () => {
    const now = 1_800_000_000;
    const token = makeUpgradeToken("org:team:gw", "s", { now });
    assert.equal(parseUpgradeToken(token).gatewayId, "org:team:gw");
    assert.equal(verifyUpgradeToken(token, { secrets: ["s"], now }).ok, true);
  });

  it("rejects malformed tokens without throwing", () => {
    for (const bad of ["", "not-base64!!!", Buffer.from("nocolons").toString("base64"), null, undefined]) {
      const verdict = verifyUpgradeToken(bad, { secrets: ["s"] });
      assert.equal(verdict.ok, false);
    }
  });

  it("fails closed when no secret is configured", () => {
    const token = makeUpgradeToken("gw", "s", {});
    assert.equal(verifyUpgradeToken(token, { secrets: [] }).ok, false);
  });

  it("generateRelaySecret yields distinct 48-hex-char secrets", () => {
    const a = generateRelaySecret();
    const b = generateRelaySecret();
    assert.match(a, /^[0-9a-f]{48}$/);
    assert.notEqual(a, b);
  });
});
