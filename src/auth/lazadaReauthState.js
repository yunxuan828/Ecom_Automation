const crypto = require("node:crypto");

function toBase64Url(input) {
  return Buffer.from(input)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function fromBase64Url(input) {
  const normalized = String(input).replace(/-/g, "+").replace(/_/g, "/");
  const paddingLength = (4 - (normalized.length % 4 || 4)) % 4;
  return Buffer.from(`${normalized}${"=".repeat(paddingLength)}`, "base64");
}

function signPayload(payloadEncoded, secret) {
  return toBase64Url(
    crypto.createHmac("sha256", String(secret)).update(String(payloadEncoded)).digest()
  );
}

function createLazadaReauthState({ shopId, secret, issuedAtMs = Date.now() }) {
  const normalizedShopId = String(shopId || "").trim();
  if (!normalizedShopId) {
    throw new Error("createLazadaReauthState requires shopId");
  }
  const normalizedSecret = String(secret || "").trim();
  if (!normalizedSecret) {
    throw new Error("createLazadaReauthState requires secret");
  }
  const payload = {
    shopId: normalizedShopId,
    iat: Number(issuedAtMs),
    nonce: crypto.randomBytes(8).toString("hex")
  };
  const payloadEncoded = toBase64Url(JSON.stringify(payload));
  const signatureEncoded = signPayload(payloadEncoded, normalizedSecret);
  return `${payloadEncoded}.${signatureEncoded}`;
}

function verifyLazadaReauthState({ state, secret, maxAgeMs = 30 * 60 * 1000, nowMs = Date.now() }) {
  const normalizedSecret = String(secret || "").trim();
  if (!normalizedSecret) {
    throw new Error("verifyLazadaReauthState requires secret");
  }
  const rawState = String(state || "").trim();
  if (!rawState) {
    throw new Error("Missing OAuth state");
  }
  const parts = rawState.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error("Invalid OAuth state format");
  }

  const payloadEncoded = parts[0];
  const signatureEncoded = parts[1];
  const expectedSignature = fromBase64Url(signPayload(payloadEncoded, normalizedSecret));
  const receivedSignature = fromBase64Url(signatureEncoded);
  if (
    expectedSignature.length !== receivedSignature.length ||
    !crypto.timingSafeEqual(expectedSignature, receivedSignature)
  ) {
    throw new Error("Invalid OAuth state signature");
  }

  let payload;
  try {
    payload = JSON.parse(fromBase64Url(payloadEncoded).toString("utf8"));
  } catch (error) {
    throw new Error("Invalid OAuth state payload");
  }
  const shopId = String(payload && payload.shopId ? payload.shopId : "").trim();
  const issuedAtMs = Number(payload && payload.iat);
  if (!shopId) {
    throw new Error("OAuth state is missing shop id");
  }
  if (!Number.isFinite(issuedAtMs) || issuedAtMs <= 0) {
    throw new Error("OAuth state has invalid issued-at timestamp");
  }
  if (issuedAtMs - nowMs > 5 * 60 * 1000) {
    throw new Error("OAuth state issued-at is in the future");
  }
  if (nowMs - issuedAtMs > Number(maxAgeMs || 0)) {
    throw new Error("OAuth state expired");
  }

  return {
    shopId,
    iat: issuedAtMs,
    nonce: payload.nonce || null
  };
}

module.exports = {
  createLazadaReauthState,
  verifyLazadaReauthState
};
