const { RETRYABLE_ERRORS } = require("../constants");

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildRetryablePattern(marker) {
  if (/^\d+$/.test(String(marker))) {
    return new RegExp(`\\b${marker}\\b`, "i");
  }
  return new RegExp(escapeRegExp(marker), "i");
}

function classifyError(error) {
  const message = String(error && error.message ? error.message : error || "");
  if (error && typeof error.retryable === "boolean") {
    return {
      retryable: error.retryable,
      reason: message || "Unknown error",
      resumeState: error.resumeState,
      resumePatch: error.resumePatch || {}
    };
  }

  const retryable = RETRYABLE_ERRORS.some((marker) => buildRetryablePattern(marker).test(message));
  return {
    retryable,
    reason: message || "Unknown error",
    resumeState: error && error.resumeState ? error.resumeState : undefined,
    resumePatch: error && error.resumePatch ? error.resumePatch : {}
  };
}

function buildNextRetryAt(retryCount, baseMs = 30_000, maxMs = 30 * 60_000) {
  const backoff = Math.min(baseMs * Math.pow(2, Math.max(0, retryCount - 1)), maxMs);
  return new Date(Date.now() + backoff).toISOString();
}

module.exports = {
  classifyError,
  buildNextRetryAt
};
