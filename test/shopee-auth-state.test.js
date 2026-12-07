const test = require("node:test");
const assert = require("node:assert/strict");

const {
  createShopeeAuthState,
  verifyShopeeAuthState
} = require("../src/auth/shopeeAuthState");

test("create/verify Shopee auth state roundtrip", () => {
  const nowMs = Date.parse("2026-03-25T02:00:00.000Z");
  const state = createShopeeAuthState({
    shopId: "sp_shop_01",
    secret: "state-secret",
    issuedAtMs: nowMs
  });

  const verified = verifyShopeeAuthState({
    state,
    secret: "state-secret",
    maxAgeMs: 60 * 60 * 1000,
    nowMs: nowMs + 5 * 60 * 1000
  });

  assert.equal(verified.shopId, "sp_shop_01");
  assert.equal(verified.iat, nowMs);
  assert.equal(typeof verified.nonce, "string");
  assert.ok(verified.nonce.length > 0);
});

test("verify Shopee auth state rejects tampered state", () => {
  const state = createShopeeAuthState({
    shopId: "sp_shop_01",
    secret: "state-secret",
    issuedAtMs: Date.now()
  });
  // Flip the last signature character to something it is not, so the tampering is never a no-op.
  const lastChar = state.slice(-1);
  const tampered = `${state.slice(0, -1)}${lastChar === "x" ? "y" : "x"}`;

  assert.throws(
    () =>
      verifyShopeeAuthState({
        state: tampered,
        secret: "state-secret",
        maxAgeMs: 60 * 60 * 1000,
        nowMs: Date.now()
      }),
    /Invalid OAuth state signature/
  );
});
