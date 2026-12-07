const JOB_STATES = {
  DISCOVERED: "DISCOVERED",
  MARKETPLACE_UPDATED: "MARKETPLACE_UPDATED",
  DOC_REQUESTED: "DOC_REQUESTED",
  DOC_READY: "DOC_READY",
  DOC_DOWNLOADED: "DOC_DOWNLOADED",
  ONEDRIVE_DONE: "ONEDRIVE_DONE",
  REPORTED: "REPORTED",
  DONE: "DONE",
  FAILED_RETRYABLE: "FAILED_RETRYABLE",
  FAILED_MANUAL: "FAILED_MANUAL",
  SKIPPED: "SKIPPED",
  SKIPPED_CANCELLED: "SKIPPED_CANCELLED",
  SKIPPED_ALREADY_SHIPPED: "SKIPPED_ALREADY_SHIPPED",
  SKIPPED_SHOP_DISABLED: "SKIPPED_SHOP_DISABLED",
  SKIPPED_PENDING_PAYMENT: "SKIPPED_PENDING_PAYMENT",
  SKIPPED_MANUAL: "SKIPPED_MANUAL"
};

const SKIPPED_STATES = [
  JOB_STATES.SKIPPED,
  JOB_STATES.SKIPPED_CANCELLED,
  JOB_STATES.SKIPPED_ALREADY_SHIPPED,
  JOB_STATES.SKIPPED_SHOP_DISABLED,
  JOB_STATES.SKIPPED_PENDING_PAYMENT,
  JOB_STATES.SKIPPED_MANUAL
];

const RECOVERABLE_SKIPPED_STATES = [
  JOB_STATES.SKIPPED_PENDING_PAYMENT
];

const TERMINAL_SKIPPED_STATES = SKIPPED_STATES.filter(
  (state) => !RECOVERABLE_SKIPPED_STATES.includes(state)
);

const RETRYABLE_ERRORS = [
  "ETIMEDOUT",
  "ECONNRESET",
  "429",
  "408",
  "503",
  "502",
  "504",
  "TOKEN_EXPIRED",
  "DOCUMENT_NOT_READY",
  "TRACKING_NOT_READY",
  "logistics.error_other",
  // Shopee's generic server-side failure; message text varies
  // ("System error. Please try again later." / "Something wrong. Please try later.").
  "error_server",
  "please try again later",
  // Lazada documented transient messages: "system is busy now ,pls try later",
  // "failed get lock,pls try later" (codes 6 / 40011 / 700024) and the order-query
  // rate limit "E1009: Query limit exceeded" (max 10 calls per order per 30s).
  "pls try later",
  "E1009",
  "ENOTFOUND",
  "EAI_AGAIN",
  "fetch failed",
  "socket hang up"
];

module.exports = {
  JOB_STATES,
  SKIPPED_STATES,
  RECOVERABLE_SKIPPED_STATES,
  TERMINAL_SKIPPED_STATES,
  RETRYABLE_ERRORS
};
