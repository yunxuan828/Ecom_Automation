const test = require("node:test");
const assert = require("node:assert/strict");

const { classifyError, buildNextRetryAt } = require("../src/utils/retry");

test("classifyError marks known transient errors as retryable", () => {
  assert.equal(classifyError(new Error("TOKEN_EXPIRED")).retryable, true);
  assert.equal(classifyError(new Error("HTTP 429 throttled")).retryable, true);
  assert.equal(classifyError(new Error("DOCUMENT_NOT_READY")).retryable, true);
  assert.equal(classifyError(new Error("HTTP 502 Bad Gateway")).retryable, true);
});

test("classifyError marks Shopee logistics.error_other as retryable", () => {
  assert.equal(
    classifyError(
      new Error("Shopee API error logistics.error_other: System error, please try again later.")
    ).retryable,
    true
  );
});

test("classifyError marks Shopee please-try-again-later hints as retryable", () => {
  assert.equal(
    classifyError(new Error("System error, please try again later.")).retryable,
    true
  );
});

test("classifyError marks Shopee error_server as retryable regardless of message wording", () => {
  assert.equal(
    classifyError(
      new Error("Shopee API error error_server: System error. Please try again later.")
    ).retryable,
    true
  );
  assert.equal(
    classifyError(
      new Error("Shopee API error error_server: Something wrong. Please try later.")
    ).retryable,
    true
  );
});

test("classifyError keeps Shopee logistics.order_not_exist as manual", () => {
  assert.equal(
    classifyError(
      new Error("Shopee API error logistics.order_not_exist: The order_sn 260917DEMO0006 is not exist.")
    ).retryable,
    false
  );
});

test("classifyError marks Lazada documented transient messages as retryable", () => {
  assert.equal(
    classifyError(
      new Error("Lazada fulfillment error 6 on /order/fulfill/pack: system is busy now ,pls try later")
    ).retryable,
    true
  );
  assert.equal(
    classifyError(new Error("Lazada API error 700024: failed get lock,pls try later.")).retryable,
    true
  );
  assert.equal(
    classifyError(
      new Error("Lazada API error 6: E1009: Query limit exceeded for seller 300000000001 and order 1")
    ).retryable,
    true
  );
  assert.equal(
    classifyError(new Error("Lazada API error 82: E082: All order items must have status Pending.")).retryable,
    false
  );
});

test("classifyError marks DNS ENOTFOUND as retryable", () => {
  assert.equal(
    classifyError(new Error("getaddrinfo ENOTFOUND partner.shopeemobile.com")).retryable,
    true
  );
});

test("classifyError marks DNS EAI_AGAIN as retryable", () => {
  assert.equal(
    classifyError(new Error("getaddrinfo EAI_AGAIN partner.shopeemobile.com")).retryable,
    true
  );
});

test("classifyError marks fetch failed as retryable", () => {
  assert.equal(
    classifyError(new Error("fetch failed")).retryable,
    true
  );
});

test("classifyError marks socket hang up as retryable", () => {
  assert.equal(
    classifyError(new Error("socket hang up")).retryable,
    true
  );
});

test("classifyError marks unknown logic errors as manual", () => {
  assert.equal(classifyError(new Error("INVALID_ORDER_ITEM")).retryable, false);
});

test("classifyError does not treat order ids containing 502 as retryable", () => {
  const result = classifyError(
    new Error("Missing tracking number after pack for order 500000000000001 package 500000000000002")
  );
  assert.equal(result.retryable, false);
});

test("classifyError honors explicit retry metadata from thrown errors", () => {
  const error = new Error("TRACKING_NOT_READY for order 123 package 456");
  error.retryable = true;
  error.resumeState = "ONEDRIVE_DONE";
  error.resumePatch = {
    trackingNumber: null,
    courier: "LEX MY"
  };
  const result = classifyError(error);
  assert.equal(result.retryable, true);
  assert.equal(result.resumeState, "ONEDRIVE_DONE");
  assert.deepEqual(result.resumePatch, {
    trackingNumber: null,
    courier: "LEX MY"
  });
});

test("buildNextRetryAt increases into the future", () => {
  const next = new Date(buildNextRetryAt(2));
  assert.equal(Number.isNaN(next.getTime()), false);
  assert.ok(next.getTime() > Date.now());
});
