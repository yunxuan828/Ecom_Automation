const test = require("node:test");
const assert = require("node:assert/strict");

const {
  createLazadaReauthState,
  verifyLazadaReauthState
} = require("../src/auth/lazadaReauthState");

test("create/verify Lazada reauth state roundtrip", () => {
  const nowMs = Date.parse("2026-03-19T10:00:00.000Z");
  const state = createLazadaReauthState({
    shopId: "DemoShopE",
    secret: "state-secret",
    issuedAtMs: nowMs
  });

  const verified = verifyLazadaReauthState({
    state,
    secret: "state-secret",
    maxAgeMs: 60 * 60 * 1000,
    nowMs: nowMs + 5 * 60 * 1000
  });

  assert.equal(verified.shopId, "DemoShopE");
  assert.equal(verified.iat, nowMs);
  assert.equal(typeof verified.nonce, "string");
  assert.ok(verified.nonce.length > 0);
});

test("verify Lazada reauth state rejects tampered state", () => {
  const state = createLazadaReauthState({
    shopId: "DemoShopE",
    secret: "state-secret",
    issuedAtMs: Date.now()
  });
  const [payload, signature] = state.split(".");
  const tampered = `${payload}x.${signature}`;
  assert.throws(
    () =>
      verifyLazadaReauthState({
        state: tampered,
        secret: "state-secret",
        maxAgeMs: 60 * 60 * 1000,
        nowMs: Date.now()
      }),
    /Invalid OAuth state signature/
  );
});
