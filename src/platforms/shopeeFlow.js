const fs = require("node:fs");
const path = require("node:path");
const pLimit = require("p-limit");
const { PDFDocument } = require("pdf-lib");

const { JOB_STATES } = require("../constants");
const { ensureParentDir } = require("../utils/fs");
const { classifyError } = require("../utils/retry");
const {
  sleep,
  nowIso,
  toDateIdInTimezone,
  toDateTimeIdsInTimezone
} = require("../utils/time");

function unwrapResponse(payload) {
  return payload && payload.response ? payload.response : payload || {};
}

function toIsoOrNull(value) {
  if (value === undefined || value === null || value === "") {
    return null;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    const msValue = value > 10_000_000_000 ? value : value * 1000;
    const parsed = new Date(msValue);
    if (Number.isNaN(parsed.getTime())) {
      return null;
    }
    return parsed.toISOString();
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    return null;
  }
  return parsed.toISOString();
}

function normalizeItems(orderDetail) {
  if (!orderDetail || typeof orderDetail !== "object") {
    return [];
  }
  if (Array.isArray(orderDetail.item_list)) {
    return orderDetail.item_list;
  }
  if (Array.isArray(orderDetail.item_list_info)) {
    return orderDetail.item_list_info;
  }
  if (Array.isArray(orderDetail.items)) {
    return orderDetail.items;
  }
  return [];
}

function summarizeShopeeItems(items) {
  const normalizedItems = Array.isArray(items) ? items : [];
  return {
    itemSummary: normalizedItems
      .map((item) => item?.item_name || item?.name || item?.model_name || "item")
      .join(" | "),
    skuSummary: normalizedItems
      .map((item) => item?.model_sku || item?.item_sku || item?.sku || "-")
      .join(" | "),
    qtyTotal: normalizedItems.reduce((sum, item) => {
      const quantity =
        item?.model_quantity_purchased ||
        item?.quantity ||
        item?.item_count ||
        item?.model_quantity ||
        1;
      return sum + Number(quantity || 0);
    }, 0)
  };
}

function buildOrderDetailsMap(payload) {
  const response = unwrapResponse(payload);
  const list = Array.isArray(response.order_list)
    ? response.order_list
    : Array.isArray(response.orders)
      ? response.orders
      : [];
  const byOrderId = new Map();
  for (const order of list) {
    const orderId = String(order?.order_sn || order?.order_id || "").trim();
    if (!orderId) {
      continue;
    }
    byOrderId.set(orderId, order);
  }
  return byOrderId;
}

async function getShopeeOrderDetailsMap(client, orderIds, logger) {
  const normalizedOrderIds = Array.from(
    new Set(
      (orderIds || [])
        .map((value) => String(value || "").trim())
        .filter(Boolean)
    )
  );
  if (!normalizedOrderIds.length || typeof client.getOrderDetails !== "function") {
    return new Map();
  }

  const optionalFields = [
    "buyer_user_id",
    "buyer_username",
    "recipient_address",
    "item_list",
    "create_time",
    "update_time",
    "pay_time",
    "order_status",
    "logistics_status",
    "shipping_carrier",
    "total_weight",
    "ship_by_date",
    "note"
  ];
  try {
    const payload = await client.getOrderDetails({
      orderSnList: normalizedOrderIds,
      responseOptionalFields: optionalFields
    });
    return buildOrderDetailsMap(payload);
  } catch (firstError) {
    logger.warn("Shopee order detail enrichment with optional fields failed, retrying with defaults", {
      error: String(firstError.message || firstError)
    });
    try {
      const payload = await client.getOrderDetails({
        orderSnList: normalizedOrderIds
      });
      return buildOrderDetailsMap(payload);
    } catch (secondError) {
      logger.warn("Shopee order detail enrichment unavailable for current batch", {
        error: String(secondError.message || secondError)
      });
      return new Map();
    }
  }
}

function buildPackagePayload(packageKey, orderId, { includePackageNumber = true, extraFields = {} } = {}) {
  return {
    order_sn: orderId,
    ...(includePackageNumber && packageKey ? { package_number: packageKey } : {}),
    ...extraFields
  };
}

function normalizeInfoNeededList(value) {
  return Array.isArray(value)
    ? value
        .map((entry) => String(entry || "").trim().toLowerCase())
        .filter(Boolean)
    : [];
}

function resolveShopText(shop, keys) {
  for (const key of keys || []) {
    const value = String(shop?.[key] || "").trim();
    if (value) {
      return value;
    }
  }
  return null;
}

function resolvePreferredShippingMethod(shop) {
  const value = String(shop?.shippingMethodPreference || shop?.shopeeShippingMethodPreference || "")
    .trim()
    .toLowerCase();
  return ["dropoff", "pickup", "non_integrated"].includes(value) ? value : null;
}

function isInfoNeededValueRequired(infoNeededList, ...candidates) {
  return candidates.some((candidate) => infoNeededList.includes(candidate));
}

function isPickupFulfillableFromParameter(response, infoNeeded, shop) {
  const requirements = normalizeInfoNeededList(infoNeeded.pickup);
  const pickupInfo = response?.pickup || {};
  const addressList = Array.isArray(pickupInfo.address_list) ? pickupInfo.address_list : [];
  const firstAddress = addressList[0] || null;
  if (!firstAddress?.address_id) {
    return false;
  }
  if (isInfoNeededValueRequired(requirements, "pickup_time_id")) {
    const timeSlots = Array.isArray(firstAddress?.time_slot_list) ? firstAddress.time_slot_list : [];
    const firstSlot = timeSlots[0] || null;
    if (!firstSlot?.pickup_time_id) {
      return false;
    }
  }
  if (isInfoNeededValueRequired(requirements, "tracking_number", "tracking_no")) {
    if (!resolveShopText(shop, ["pickupTrackingNumber", "shopeePickupTrackingNumber"])) {
      return false;
    }
  }
  return true;
}

function isDropoffFulfillableFromParameter(response, infoNeeded, shop) {
  const requirements = normalizeInfoNeededList(infoNeeded.dropoff);
  const dropoffInfo = response?.dropoff || {};
  const branchList = Array.isArray(dropoffInfo.branch_list) ? dropoffInfo.branch_list : [];
  const slugList = Array.isArray(dropoffInfo.slug_list) ? dropoffInfo.slug_list : [];
  if (isInfoNeededValueRequired(requirements, "branch_id")) {
    const branchId = branchList[0]?.branch_id;
    if (branchId === undefined || branchId === null || branchId === "") {
      return false;
    }
  }
  if (isInfoNeededValueRequired(requirements, "sender_real_name")) {
    if (
      !resolveShopText(shop, ["dropoffSenderRealName", "shopeeSenderRealName", "senderRealName"])
    ) {
      return false;
    }
  }
  if (isInfoNeededValueRequired(requirements, "tracking_number", "tracking_no")) {
    if (!resolveShopText(shop, ["dropoffTrackingNumber", "shopeeDropoffTrackingNumber"])) {
      return false;
    }
  }
  if (isInfoNeededValueRequired(requirements, "slug")) {
    const configuredSlug = resolveShopText(shop, ["dropoffSlug", "shopeeDropoffSlug"]);
    const singleReturnedSlug = slugList.length === 1 ? slugList[0]?.slug : null;
    if (!configuredSlug && !singleReturnedSlug) {
      return false;
    }
  }
  return true;
}

function isNonIntegratedFulfillableFromParameter(infoNeeded, shop) {
  const requirements = normalizeInfoNeededList(infoNeeded.non_integrated);
  if (isInfoNeededValueRequired(requirements, "tracking_number", "tracking_no")) {
    return Boolean(resolveShopText(shop, ["nonIntegratedTrackingNumber", "shopeeNonIntegratedTrackingNumber"]));
  }
  return true;
}

function pickFulfillableShippingMethod(supportedMethods, response, infoNeeded, shop) {
  const fulfillable = supportedMethods.filter((method) => {
    if (method === "pickup") {
      return isPickupFulfillableFromParameter(response, infoNeeded, shop);
    }
    if (method === "dropoff") {
      return isDropoffFulfillableFromParameter(response, infoNeeded, shop);
    }
    if (method === "non_integrated") {
      return isNonIntegratedFulfillableFromParameter(infoNeeded, shop);
    }
    return false;
  });
  return fulfillable;
}

function extractShippingMethod(shippingParameterPayload, shop) {
  const response = unwrapResponse(shippingParameterPayload);
  const infoNeeded = response?.info_needed || {};
  // Order matters: when multiple methods are fulfillable and no shop-level
  // preference is set, the FIRST item wins. Business default is pickup-first:
  // Shopee seller-centre exposes pickup for West Malaysia sellers with >=10
  // paid orders/day (per Shopee eligibility rules), and pickup is preferred
  // whenever available, falling back to dropoff automatically when
  // pickup is not fulfillable (covered by pickFulfillableShippingMethod).
  const supportedMethods = ["pickup", "dropoff", "non_integrated"].filter((method) =>
    Object.prototype.hasOwnProperty.call(infoNeeded, method)
  );
  if (!supportedMethods.length) {
    return null;
  }

  const preferredMethod = resolvePreferredShippingMethod(shop);
  const debugForce = String(process.env.SHOPEE_DEBUG_FORCE_SHIPPING_METHOD || "")
    .trim()
    .toLowerCase();
  let method;
  if (supportedMethods.length === 1) {
    method = supportedMethods[0];
  } else {
    const fulfillable = pickFulfillableShippingMethod(supportedMethods, response, infoNeeded, shop);
    if (fulfillable.length === 1) {
      method = fulfillable[0];
    } else if (fulfillable.length > 1) {
      if (debugForce && fulfillable.includes(debugForce)) {
        method = debugForce;
      } else if (preferredMethod && fulfillable.includes(preferredMethod)) {
        method = preferredMethod;
      } else {
        method = fulfillable[0];
      }
    } else {
      method = null;
    }
    if (!method) {
      if (debugForce && supportedMethods.includes(debugForce)) {
        method = debugForce;
      } else if (preferredMethod && supportedMethods.includes(preferredMethod)) {
        method = preferredMethod;
      } else {
        throw new Error(
          `Shopee get_shipping_parameter lists multiple methods (${supportedMethods.join(
            ", "
          )}) but none are fulfillable from the API response and shop config ` +
            `(pickup needs address/time slots; dropoff needs branch_list when branch_id is required, etc.). ` +
            `Set shop.shippingMethodPreference or fix seller logistics settings.`
        );
      }
    }
  }

  if (method === "pickup") {
    const requirements = normalizeInfoNeededList(infoNeeded.pickup);
    const pickupInfo = response?.pickup || {};
    const addressList = Array.isArray(pickupInfo.address_list) ? pickupInfo.address_list : [];
    const firstAddress = addressList[0] || null;
    const payload = {};
    if (!firstAddress?.address_id) {
      throw new Error("Shopee pickup requires address_id but get_shipping_parameter returned no address");
    }
    payload.address_id = firstAddress.address_id;
    if (isInfoNeededValueRequired(requirements, "pickup_time_id")) {
      const timeSlots = Array.isArray(firstAddress?.time_slot_list) ? firstAddress.time_slot_list : [];
      const firstSlot = timeSlots[0] || null;
      if (firstSlot?.pickup_time_id) {
        payload.pickup_time_id = firstSlot.pickup_time_id;
      }
    }
    if (isInfoNeededValueRequired(requirements, "tracking_number", "tracking_no")) {
      const trackingNumber = resolveShopText(shop, [
        "pickupTrackingNumber",
        "shopeePickupTrackingNumber"
      ]);
      if (!trackingNumber) {
        throw new Error(
          "Shopee pickup requires tracking_number but no pickupTrackingNumber is configured for this shop"
        );
      }
      payload.tracking_number = trackingNumber;
    }
    return { pickup: payload };
  }

  if (method === "dropoff") {
    const requirements = normalizeInfoNeededList(infoNeeded.dropoff);
    const dropoffInfo = response?.dropoff || {};
    const branchList = Array.isArray(dropoffInfo.branch_list) ? dropoffInfo.branch_list : [];
    const slugList = Array.isArray(dropoffInfo.slug_list) ? dropoffInfo.slug_list : [];
    const payload = {};
    if (isInfoNeededValueRequired(requirements, "branch_id")) {
      const branchId = branchList[0]?.branch_id;
      if (branchId === undefined || branchId === null || branchId === "") {
        throw new Error("Shopee dropoff requires branch_id but get_shipping_parameter returned no branch");
      }
      payload.branch_id = branchId;
    }
    if (isInfoNeededValueRequired(requirements, "sender_real_name")) {
      const senderRealName = resolveShopText(shop, [
        "dropoffSenderRealName",
        "shopeeSenderRealName",
        "senderRealName"
      ]);
      if (!senderRealName) {
        throw new Error(
          "Shopee dropoff requires sender_real_name but no dropoffSenderRealName is configured for this shop"
        );
      }
      payload.sender_real_name = senderRealName;
    }
    if (isInfoNeededValueRequired(requirements, "tracking_number", "tracking_no")) {
      const trackingNumber = resolveShopText(shop, [
        "dropoffTrackingNumber",
        "shopeeDropoffTrackingNumber"
      ]);
      if (!trackingNumber) {
        throw new Error(
          "Shopee dropoff requires tracking_number but no dropoffTrackingNumber is configured for this shop"
        );
      }
      payload.tracking_number = trackingNumber;
    }
    if (isInfoNeededValueRequired(requirements, "slug")) {
      const configuredSlug = resolveShopText(shop, ["dropoffSlug", "shopeeDropoffSlug"]);
      const singleReturnedSlug = slugList.length === 1 ? slugList[0]?.slug : null;
      const slug = configuredSlug || singleReturnedSlug || null;
      if (!slug) {
        throw new Error(
          "Shopee dropoff requires slug but no dropoffSlug is configured and no single slug was returned"
        );
      }
      payload.slug = slug;
    }
    return { dropoff: payload };
  }

  const requirements = normalizeInfoNeededList(infoNeeded.non_integrated);
  const payload = {};
  if (isInfoNeededValueRequired(requirements, "tracking_number", "tracking_no")) {
    const trackingNumber = resolveShopText(shop, [
      "nonIntegratedTrackingNumber",
      "shopeeNonIntegratedTrackingNumber"
    ]);
    if (!trackingNumber) {
      throw new Error(
        "Shopee non_integrated requires tracking_number but no nonIntegratedTrackingNumber is configured"
      );
    }
    payload.tracking_number = trackingNumber;
  }
  return { non_integrated: payload };
}

function extractShippingDocumentType(documentParameterPayload) {
  const response = unwrapResponse(documentParameterPayload);
  const list = Array.isArray(response?.result_list)
    ? response.result_list
    : Array.isArray(response?.order_list)
      ? response.order_list
      : [];
  const first = list[0] || {};
  return (
    first.shipping_document_type ||
    first.suggest_shipping_document_type ||
    first.default_shipping_document_type ||
    response.shipping_document_type ||
    null
  );
}

function extractDocumentResultInfo(payload) {
  const response = unwrapResponse(payload);
  const list = Array.isArray(response.result_list)
    ? response.result_list
    : Array.isArray(response.order_list)
      ? response.order_list
      : [];
  const item = list[0] || {};
  return {
    url: item.pdf_file || item.file_url || item.document_url || null,
    trackingNumber: item.tracking_number || null,
    courier: item.logistics_channel || null,
    status: item.status || null,
    failError: item.fail_error || item.fail_reason || null,
    failMessage: item.fail_message || item.message || null
  };
}

function extractTrackingNumber(payload) {
  const response = unwrapResponse(payload);
  if (response?.tracking_number || response?.tracking_no) {
    return response.tracking_number || response.tracking_no || null;
  }
  const list = Array.isArray(response?.tracking_number_list)
    ? response.tracking_number_list
    : Array.isArray(response?.result_list)
      ? response.result_list
      : Array.isArray(response?.order_list)
        ? response.order_list
        : [];
  const first = list[0] || {};
  return first.tracking_number || first.tracking_no || null;
}

function isAlreadyShippedErrorMessage(errorMessage) {
  const text = String(errorMessage || "").toLowerCase();
  return (
    text.includes("not eligible for rescheduling") ||
    text.includes("already_shipped") ||
    text.includes("already been shipped")
  );
}

function isSplitOrderErrorMessage(errorMessage) {
  const text = String(errorMessage || "").toLowerCase();
  return text.includes("package_number") || text.includes("split");
}

function isDocumentBeforeShipRequiredMessage(errorMessage) {
  const text = String(errorMessage || "").toLowerCase();
  return text.includes("shipping_document_should_print_first") || text.includes("should_print_first");
}

function isDocumentNotYetPrintableMessage(errorMessage) {
  const text = String(errorMessage || "").toLowerCase();
  return (
    text.includes("package_can_not_print") ||
    text.includes("package can not print") ||
    text.includes("can not print now") ||
    text.includes("document is not yet ready") ||
    text.includes("not yet ready for printing") ||
    text.includes("not yet ready to print")
  );
}

function isParcelAlreadyShippedTerminal(error) {
  const text = [
    String(error && error.message ? error.message : error || ""),
    error && error.payload ? JSON.stringify(error.payload) : ""
  ]
    .join(" ")
    .toLowerCase();
  return text.includes("package_can_not_print") && text.includes("shipped");
}

function readBatchResultList(payload) {
  if (!payload || typeof payload !== "object") {
    return [];
  }
  const response = unwrapResponse(payload);
  const candidates = [
    payload.result_list,
    payload.response?.result_list,
    payload.response?.response?.result_list,
    response?.result_list,
    response?.response?.result_list
  ];
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) {
      return candidate;
    }
  }
  return [];
}

function readBatchFailureText(entry) {
  if (!entry || typeof entry !== "object") {
    return "";
  }
  return [
    entry.fail_error,
    entry.fail_message,
    entry.fail_reason,
    entry.error,
    entry.message
  ]
    .map((value) => String(value || "").trim())
    .filter(Boolean)
    .join(" ");
}

function readShipOrderStatusFromPayload(payload) {
  const failures = readBatchResultList(payload).map((entry) => readBatchFailureText(entry)).filter(Boolean);
  for (const failure of failures) {
    if (isDocumentBeforeShipRequiredMessage(failure)) {
      return "document_before_ship_required";
    }
    if (isAlreadyShippedErrorMessage(failure)) {
      return "ship_order_already_completed";
    }
  }
  return null;
}

function readShipOrderStatusFromErrorMessage(errorMessage) {
  if (isDocumentBeforeShipRequiredMessage(errorMessage)) {
    return "document_before_ship_required";
  }
  if (isAlreadyShippedErrorMessage(errorMessage)) {
    return "ship_order_already_completed";
  }
  return null;
}

function getShippingMethodType(shippingMethod) {
  if (!shippingMethod || typeof shippingMethod !== "object") {
    return null;
  }
  return Object.keys(shippingMethod).find(Boolean) || null;
}

function toRuntimeLogger(logger) {
  return logger && typeof logger.info === "function" && typeof logger.warn === "function"
    ? logger
    : {
        info() {},
        warn() {}
      };
}

function normalizeFulfillmentMethod(shippingMethod) {
  return getShippingMethodType(shippingMethod) === "pickup" ? "pickup" : "dropoff";
}

function sanitizeShopeeAwbGroupSegment(value) {
  const sanitized = String(value || "UNKNOWN")
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, "_");
  return sanitized || "UNKNOWN";
}

function buildShopeeAwbGroupKey({ courier, fulfillmentMethod }) {
  return `${sanitizeShopeeAwbGroupSegment(courier)}_${
    fulfillmentMethod === "pickup" ? "pickup" : "dropoff"
  }`;
}

function createRetryableJobError(message, { code, resumeState, resumePatch = {} } = {}) {
  const error = new Error(message);
  error.code = code || null;
  error.retryable = true;
  error.resumeState = resumeState;
  error.resumePatch = resumePatch;
  return error;
}

// Retries allowed (lifetime job retry_count) before a post-ship AWB failure goes FAILED_MANUAL.
const SHOPEE_POST_SHIP_DOC_MAX_RETRIES = 3;
const SHOPEE_POST_SHIP_DOC_ERROR_CODE = "SHOPEE_POST_SHIP_DOC_FAILED";

function isShopeeShipmentArranged(marketplaceStatusAfter) {
  return Boolean(marketplaceStatusAfter) && marketplaceStatusAfter !== "document_before_ship_required";
}

// Once ship_order has gone through, the order leaves READY_TO_SHIP and discovery will never
// reset a FAILED_MANUAL job again, so the AWB would be lost for good. Keep such failures
// retryable (the next run resumes via the PROCESSED pre-flight path) up to a cap.
function toPostShipDocumentError(error, job) {
  if (classifyError(error).retryable) {
    return error;
  }
  const reason = String((error && error.message) || error);
  const retryCount = Number(job.retry_count || 0);
  if (retryCount >= SHOPEE_POST_SHIP_DOC_MAX_RETRIES) {
    const manualError = new Error(
      `${SHOPEE_POST_SHIP_DOC_ERROR_CODE}: order already shipped but AWB still missing after ${retryCount} retries: ${reason}`
    );
    manualError.code = SHOPEE_POST_SHIP_DOC_ERROR_CODE;
    manualError.retryable = false;
    return manualError;
  }
  return createRetryableJobError(
    `${SHOPEE_POST_SHIP_DOC_ERROR_CODE}: order already shipped, AWB not generated yet: ${reason}`,
    { code: SHOPEE_POST_SHIP_DOC_ERROR_CODE }
  );
}

function isOneDriveUploadBusyError(error) {
  const status = Number(error && error.status);
  const message = String(error && error.message ? error.message : "").toLowerCase();
  const is409Conflict =
    (status === 409 || message.includes("409 conflict") || message.includes("(409)")) &&
    (message.includes("namealreadyexists") ||
      message.includes("currently being uploaded") ||
      message.includes("currently uploaded") ||
      message.includes("name already exists"));

  const is423Locked =
    status === 423 ||
    message.includes("423") ||
    message.includes("resourcelocked") ||
    message.includes("resource locked");

  return is409Conflict || is423Locked;
}

function isCreateDocumentTrackingErrorMessage(errorMessage) {
  const text = String(errorMessage || "").toLowerCase();
  return (
    text.includes("tracking_number_invalid") ||
    text.includes("tracking number is invalid") ||
    text.includes("tracking number error") ||
    text.includes("tracking_number can not be null") ||
    text.includes("tracking number can not be null") ||
    text.includes("need_tracking_number") ||
    text.includes("tracking number is required") ||
    text.includes("required after retrieving the tracking number")
  );
}

async function getShippingParameterWithOptionalPackageNumber(client, { packageKey, orderId } = {}) {
  try {
    return await client.getShippingParameter({ orderSn: orderId });
  } catch (firstError) {
    const errMsg = String(firstError.message || firstError);
    if (!isSplitOrderErrorMessage(errMsg)) {
      throw firstError;
    }
    return client.getShippingParameter({
      orderSn: orderId,
      packageNumber: packageKey
    });
  }
}

async function resolveShippingTransitionContext(client, packageKey, orderId, logger, shop) {
  try {
    const debugStage = String(process.env.SHOPEE_DEBUG_STAGE || "").trim().toUpperCase();
    const shippingParameter = await getShippingParameterWithOptionalPackageNumber(client, {
      packageKey,
      orderId
    });
    if (debugStage === "GET_SHIPPING_PARAMETER") {
      logger.info("Shopee debug GET_SHIPPING_PARAMETER raw", {
        packageKey,
        orderId,
        // Avoid log explosions; JSON slice keeps the debug usable.
        shippingParameterRawPreview: JSON.stringify(shippingParameter).slice(0, 6000)
      });
    }
    const shippingMethod = extractShippingMethod(shippingParameter, shop);
    if (!shippingMethod) {
      throw new Error(`Shopee get_shipping_parameter returned no supported shipping method for ${orderId}`);
    }
    return {
      shippingMethod,
      shipStatus: null
    };
  } catch (error) {
    const errMsg = String(error.message || error);
    if (isAlreadyShippedErrorMessage(errMsg)) {
      logger.info("Shopee order already shipped, skipping to document steps", { packageKey, orderId });
      return {
        shippingMethod: null,
        shipStatus: "ship_order_already_completed"
      };
    }
    logger.warn("Shopee get_shipping_parameter failed", {
      packageKey,
      orderId,
      error: errMsg
    });
    throw error;
  }
}

async function callDocumentApiWithOptionalPackageNumber(callApi, { packageKey, orderId, extraFields = {} } = {}) {
  const withoutPackageNumberPayload = {
    order_list: [
      buildPackagePayload(packageKey, orderId, {
        includePackageNumber: false,
        extraFields
      })
    ]
  };
  try {
    return await callApi(withoutPackageNumberPayload);
  } catch (firstError) {
    const errMsg = String(firstError.message || firstError);
    if (!isSplitOrderErrorMessage(errMsg)) {
      throw firstError;
    }
    const withPackageNumberPayload = {
      order_list: [
        buildPackagePayload(packageKey, orderId, {
          includePackageNumber: true,
          extraFields
        })
      ]
    };
    return callApi(withPackageNumberPayload);
  }
}

function hasExistingDocumentTask(documentInfo) {
  const status = String(documentInfo?.status || "").trim().toUpperCase();
  return (
    status === "PROCESSING" ||
    status === "READY" ||
    status === "DOCUMENT_READY" ||
    Boolean(documentInfo?.url)
  );
}

async function probeExistingShippingDocumentTask(
  client,
  { packageKey, orderId, shippingDocumentType = null } = {}
) {
  try {
    const debugDocResultTypeTopLevel = String(
      process.env.SHOPEE_DEBUG_DOC_RESULT_TYPE_TOPLEVEL || ""
    )
      .trim()
      .toLowerCase();
    const forceTopLevelType =
      debugDocResultTypeTopLevel === "1" ||
      debugDocResultTypeTopLevel === "true" ||
      debugDocResultTypeTopLevel === "yes";

    if (forceTopLevelType && shippingDocumentType) {
      const withoutPackageNumberPayload = {
        shipping_document_type: shippingDocumentType,
        order_list: [
          buildPackagePayload(packageKey, orderId, {
            includePackageNumber: false,
            extraFields: {}
          })
        ]
      };
      try {
        const payload = await client.getShippingDocumentResult(withoutPackageNumberPayload);
        const info = extractDocumentResultInfo(payload);
        return { payload, info };
      } catch (firstError) {
        const errMsg = String(firstError.message || firstError);
        if (!isSplitOrderErrorMessage(errMsg)) {
          throw firstError;
        }
        const withPackageNumberPayload = {
          shipping_document_type: shippingDocumentType,
          order_list: [
            buildPackagePayload(packageKey, orderId, {
              includePackageNumber: true,
              extraFields: {}
            })
          ]
        };
        const payload = await client.getShippingDocumentResult(withPackageNumberPayload);
        const info = extractDocumentResultInfo(payload);
        return { payload, info };
      }
    }

    const extraFields = shippingDocumentType
      ? {
          shipping_document_type: shippingDocumentType
        }
      : {};
    const payload = await callDocumentApiWithOptionalPackageNumber(
      (requestPayload) => client.getShippingDocumentResult(requestPayload),
      {
        packageKey,
        orderId,
        extraFields
      }
    );
    const info = extractDocumentResultInfo(payload);
    return {
      payload,
      info
    };
  } catch (probeError) {
    const probeErrMsg = String(probeError.message || probeError);
    if (isDocumentBeforeShipRequiredMessage(probeErrMsg) || isDocumentNotYetPrintableMessage(probeErrMsg)) {
      return null;
    }
    throw probeError;
  }
}

async function getTrackingNumberWithOptionalPackageNumber(
  client,
  { packageKey, orderId, responseOptionalFields = [] } = {}
) {
  try {
    return await client.getTrackingNumber({
      orderSn: orderId,
      responseOptionalFields
    });
  } catch (firstError) {
    const errMsg = String(firstError.message || firstError);
    if (!isSplitOrderErrorMessage(errMsg)) {
      throw firstError;
    }
    return client.getTrackingNumber({
      orderSn: orderId,
      packageNumber: packageKey,
      responseOptionalFields
    });
  }
}

async function createDocumentTask(
  client,
  { packageKey, orderId, shippingDocumentType = null, logger, jobKey, trackingNumber = null } = {}
) {
  const debugStage = String(process.env.SHOPEE_DEBUG_STAGE || "").trim().toUpperCase();
  const initialTrackingNumber = trackingNumber || null;
  const baseExtraFields = shippingDocumentType
    ? {
        shipping_document_type: shippingDocumentType
      }
    : {};
  const createTask = (trackingNumberValue = null) =>
    callDocumentApiWithOptionalPackageNumber(
      (payload) => client.createShippingDocument(payload),
      {
        packageKey,
        orderId,
        extraFields: trackingNumberValue
          ? {
              ...baseExtraFields,
              tracking_number: trackingNumberValue
            }
          : baseExtraFields
      }
    );

  try {
    await createTask(initialTrackingNumber);
    return {
      initialResult: null,
      trackingNumber: initialTrackingNumber
    };
  } catch (createError) {
    const createErrMsg = String(createError.message || createError);
    if (isParcelAlreadyShippedTerminal(createError)) {
      logger.info("Shopee createShippingDocument returned terminal already-shipped error", {
        jobKey,
        packageKey,
        error: createErrMsg
      });
      throw createError;
    }
    if (isDocumentBeforeShipRequiredMessage(createErrMsg) || isDocumentNotYetPrintableMessage(createErrMsg)) {
      // These codes/messages mean the doc task is not in READY/downloadable state yet.
      // Don't throw here; let poll loop keep calling get_shipping_document_result until READY.
      logger.info("Shopee createShippingDocument returned doc-not-ready, will poll task status", {
        jobKey,
        packageKey,
        error: createErrMsg
      });
      const dumpCreateErrorPayload =
        debugStage === "DUMP_CREATE_SHIPPING_DOCUMENT_ERROR_PAYLOAD";
      const createErrorPayloadPreview = dumpCreateErrorPayload
        ? JSON.stringify(createError.payload || null).slice(0, 12000)
        : null;

      try {
        const existingTask = await probeExistingShippingDocumentTask(client, {
          packageKey,
          orderId,
          shippingDocumentType
        });
        if (existingTask && hasExistingDocumentTask(existingTask.info)) {
          return {
            initialResult: existingTask.payload,
            trackingNumber: existingTask.info.trackingNumber || initialTrackingNumber || null
          };
        }
      } catch (probeError) {
        logger.warn("Shopee doc-not-ready probe failed; continuing to poll", {
          jobKey,
          packageKey,
          error: String(probeError.message || probeError)
        });
      }

      return {
        initialResult: null,
        trackingNumber: initialTrackingNumber,
        debugCreateShippingDocumentErrorPayloadPreview: createErrorPayloadPreview
      };
    }
    logger.warn("Shopee createShippingDocument failed, will probe for an existing document task", {
      jobKey,
      packageKey,
      error: createErrMsg
    });

    let existingTask = null;
    try {
      existingTask = await probeExistingShippingDocumentTask(client, {
        packageKey,
        orderId,
        shippingDocumentType
      });
    } catch (probeError) {
      logger.warn("Shopee document task probe failed after createShippingDocument error", {
        jobKey,
        packageKey,
        error: String(probeError.message || probeError)
      });
      throw createError;
    }

    if (existingTask && hasExistingDocumentTask(existingTask.info)) {
      return {
        initialResult: existingTask.payload,
        trackingNumber: existingTask.info.trackingNumber || initialTrackingNumber || null
      };
    }

    if (!isCreateDocumentTrackingErrorMessage(createErrMsg) || typeof client.getTrackingNumber !== "function") {
      throw createError;
    }

    const trackingPayload = await getTrackingNumberWithOptionalPackageNumber(client, {
      packageKey,
      orderId
    });
    const trackingNumber = extractTrackingNumber(trackingPayload) || null;
    if (!trackingNumber) {
      throw createRetryableJobError(`TRACKING_NOT_READY for Shopee package ${packageKey}`, {
        code: "TRACKING_NOT_READY",
        resumeState: JOB_STATES.DOC_REQUESTED
      });
    }

    logger.info("Retrying Shopee createShippingDocument after tracking lookup", {
      jobKey,
      packageKey
    });

    try {
      await createTask(trackingNumber);
      return {
        initialResult: null,
        trackingNumber
      };
    } catch (retryCreateError) {
      if (isParcelAlreadyShippedTerminal(retryCreateError)) {
        throw retryCreateError;
      }
      let retryExistingTask = null;
      try {
          retryExistingTask = await probeExistingShippingDocumentTask(client, {
            packageKey,
            orderId,
            shippingDocumentType
          });
      } catch (probeError) {
        logger.warn("Shopee document task probe failed after tracked createShippingDocument retry", {
          jobKey,
          packageKey,
          error: String(probeError.message || probeError)
        });
        throw retryCreateError;
      }

      if (retryExistingTask && hasExistingDocumentTask(retryExistingTask.info)) {
        return {
          initialResult: retryExistingTask.payload,
          trackingNumber: retryExistingTask.info.trackingNumber || trackingNumber
        };
      }

      throw retryCreateError;
    }
  }
}

async function downloadShippingDocumentWithOptionalPackageNumber(
  client,
  { packageKey, orderId, shippingDocumentType = null } = {}
) {
  const topLevelFields = shippingDocumentType
    ? {
        shipping_document_type: shippingDocumentType
      }
    : {};
  try {
    return await client.downloadShippingDocument({
      ...topLevelFields,
      order_list: [
        buildPackagePayload(packageKey, orderId, {
          includePackageNumber: false
        })
      ]
    });
  } catch (firstError) {
    const errMsg = String(firstError.message || firstError);
    if (!isSplitOrderErrorMessage(errMsg)) {
      throw firstError;
    }
    return client.downloadShippingDocument({
      ...topLevelFields,
      order_list: [
        buildPackagePayload(packageKey, orderId, {
          includePackageNumber: true
        })
      ]
    });
  }
}

async function getShopeeOrderMetadata(client, orderId, logger) {
  const byOrderId = await getShopeeOrderDetailsMap(client, [orderId], logger);
  const detail = byOrderId.get(String(orderId)) || null;
  const items = normalizeItems(detail);
  const summary = summarizeShopeeItems(items);
  return {
    detail,
    items,
    itemSummary: summary.itemSummary,
    skuSummary: summary.skuSummary,
    qtyTotal: summary.qtyTotal,
    buyerName:
      detail?.recipient_address?.name ||
      detail?.recipient_address?.full_name ||
      detail?.buyer_username ||
      null,
    orderCreatedAt: toIsoOrNull(detail?.create_time) || toIsoOrNull(detail?.create_at),
    orderUpdatedAt: toIsoOrNull(detail?.update_time) || toIsoOrNull(detail?.update_at),
    orderStatus: detail?.order_status || detail?.logistics_status || null
  };
}

async function getShopeeEscrowMap(client, orderIds, logger) {
  const normalizedOrderIds = Array.from(
    new Set(
      (orderIds || [])
        .map((value) => String(value || "").trim())
        .filter(Boolean)
    )
  );
  if (!normalizedOrderIds.length || typeof client.getEscrowDetail !== "function") {
    return new Map();
  }

  const escrowLimit = pLimit(5);
  const results = await Promise.all(
    normalizedOrderIds.map((orderId) =>
      escrowLimit(() =>
        client
          .getEscrowDetail({ orderSn: orderId })
          .then((payload) => ({
            orderId,
            data: unwrapResponse(payload)
          }))
          .catch((error) => {
            logger.warn("Shopee escrow enrichment failed", {
              orderId,
              error: String(error.message || error)
            });
            return {
              orderId,
              data: null
            };
          })
      )
    )
  );

  return new Map(results.map((result) => [result.orderId, result.data]));
}

function buildShopeeDiscoveryRow({ item, detail, shop, status }) {
  const orderId = item.order_sn || item.order_id;
  const packageKey = item.package_number || item.package_no || orderId;
  if (!orderId || !packageKey) {
    return null;
  }
  const detailItems = normalizeItems(detail);
  const itemSummary = summarizeShopeeItems(detailItems);
  return {
    platform: "shopee",
    shopId: shop.id,
    shopName: shop.shopName || shop.id,
    region: shop.region || null,
    orderId: String(orderId),
    packageKey: String(packageKey),
    marketplaceStatusBefore: status,
    buyerName:
      detail?.recipient_address?.name ||
      detail?.recipient_address?.full_name ||
      item.recipient_address?.name ||
      null,
    courier: detail?.shipping_carrier || item.logistics_channel || null,
    trackingNumber: item.tracking_number || null,
    itemSummary: itemSummary.itemSummary || `Shopee shipment ${packageKey}`,
    skuSummary: itemSummary.skuSummary || null,
    qtyTotal: itemSummary.qtyTotal || Number(item.item_count || 0),
    statusFilterApplied: status,
    orderCreatedAt: toIsoOrNull(detail?.create_time) || toIsoOrNull(item.create_time),
    orderUpdatedAt: toIsoOrNull(detail?.update_time) || toIsoOrNull(item.update_time),
    packageItemsCount: detailItems.length || Number(item.item_count || 0),
    discoveredAt: nowIso(),
    rawOrder: detail || item,
    rawPackageItems: detailItems.length ? detailItems : [item],
    rawEscrow: null
  };
}

function buildSyntheticDiscovery({ job, shop, orderDetail, escrowPayload }) {
  const detail = orderDetail || {};
  const detailItems = normalizeItems(detail);
  const itemSummary = summarizeShopeeItems(detailItems);
  const rawEscrow =
    escrowPayload === undefined || escrowPayload === null
      ? null
      : unwrapResponse(escrowPayload);

  return {
    platform: "shopee",
    shopId: job.shop_id,
    shopName: shop?.shopName || shop?.id || job.shop_id,
    region: shop?.region || null,
    orderId: String(job.order_id),
    packageKey: String(job.package_key || job.order_id),
    marketplaceStatusBefore: job.marketplace_status_before || "READY_TO_SHIP",
    buyerName:
      detail?.recipient_address?.name ||
      detail?.recipient_address?.full_name ||
      job.buyer_name ||
      null,
    courier: job.courier || detail?.shipping_carrier || null,
    trackingNumber: job.tracking_number || null,
    itemSummary:
      itemSummary.itemSummary || `Shopee shipment ${job.package_key || job.order_id}`,
    skuSummary: itemSummary.skuSummary || null,
    qtyTotal: itemSummary.qtyTotal || 0,
    statusFilterApplied: job.marketplace_status_before || "READY_TO_SHIP",
    orderCreatedAt: toIsoOrNull(detail?.create_time) || toIsoOrNull(detail?.create_at),
    orderUpdatedAt: toIsoOrNull(detail?.update_time) || toIsoOrNull(detail?.update_at),
    packageItemsCount: detailItems.length || 0,
    discoveredAt: nowIso(),
    rawOrder: detail,
    rawPackageItems: detailItems.length ? detailItems : [],
    rawEscrow,
    _synthetic: true
  };
}

async function discoverShopeeShipments({ shop, client, config, logger }) {
  await client.refreshAccessTokenIfNeeded();

  const status = shop.statusFilter || "READY_TO_SHIP";
  const max = Math.max(1, config.processLimitPerRun);
  const escrowEnabled =
    String(process.env.SHOPEE_ESCROW_ENRICHMENT || "true").toLowerCase() !== "false";
  const shipments = [];
  let cursor = "";
  let hasMore = true;

  while (hasMore && shipments.length < max) {
    const payload = await client.getShipmentList({
      cursor,
      pageSize: 50,
      status
    });
    const response = unwrapResponse(payload);
    const list = response.shipment_list || response.order_list || [];
    const orderIds = list
      .map((item) => String(item.order_sn || item.order_id || "").trim())
      .filter(Boolean);
    const detailByOrderId = await getShopeeOrderDetailsMap(client, orderIds, logger);

    const pageShipmentRows = [];
    for (const item of list) {
      const orderId = item.order_sn || item.order_id;
      if (!orderId) {
        continue;
      }
      const detail = detailByOrderId.get(String(orderId)) || null;
      const shipment = buildShopeeDiscoveryRow({
        item,
        detail,
        shop,
        status
      });
      if (shipment) {
        pageShipmentRows.push(shipment);
      }
    }

    const remainingSlots = Math.max(0, max - shipments.length);
    const rowsToAppend = pageShipmentRows.slice(0, remainingSlots);
    if (escrowEnabled && rowsToAppend.length && typeof client.getEscrowDetail === "function") {
      const escrowMap = await getShopeeEscrowMap(
        client,
        rowsToAppend.map((row) => row.orderId),
        logger
      );
      for (const shipment of rowsToAppend) {
        shipment.rawEscrow = escrowMap.get(String(shipment.orderId)) || null;
      }
    }
    shipments.push(...rowsToAppend);

    hasMore = Boolean(response.more);
    cursor = response.next_cursor || response.cursor || "";
    if (!cursor) {
      hasMore = false;
    }
  }

  logger.info("Discovered Shopee shipments", {
    shopId: shop.id,
    discovered: shipments.length
  });
  return shipments;
}

async function requestShippingTransition(client, packageKey, orderId, logger, shop, shippingMethod = null) {
  let resolvedShippingMethod = shippingMethod;
  if (!resolvedShippingMethod) {
    const transitionContext = await resolveShippingTransitionContext(
      client,
      packageKey,
      orderId,
      logger,
      shop
    );
    if (transitionContext.shipStatus) {
      return transitionContext.shipStatus;
    }
    resolvedShippingMethod = transitionContext.shippingMethod;
  }

  const methodPayload = resolvedShippingMethod || {};
  const shipPayloadWithout = {
    order_sn: orderId,
    ...methodPayload
  };

  logger.info("Submitting Shopee ship_order", {
    packageKey,
    orderId,
    method: getShippingMethodType(resolvedShippingMethod) || "unknown"
  });

  try {
    const firstResult = await client.shipOrder(shipPayloadWithout);
    const firstResultStatus = readShipOrderStatusFromPayload(firstResult);
    if (firstResultStatus === "document_before_ship_required") {
      logger.info("Shopee requires document before shipping for this order, will create document first", {
        packageKey,
        orderId
      });
      return firstResultStatus;
    }
    if (firstResultStatus === "ship_order_already_completed") {
      logger.info("Shopee order already shipped, continuing to document steps", { packageKey, orderId });
      return firstResultStatus;
    }
    return "ship_order_submitted";
  } catch (firstError) {
    const errMsg = String(firstError.message || firstError);
    const firstErrorStatus = readShipOrderStatusFromErrorMessage(errMsg);
    if (firstErrorStatus === "document_before_ship_required") {
      logger.info("Shopee requires document before shipping for this order, will create document first", {
        packageKey,
        orderId
      });
      return firstErrorStatus;
    }
    if (firstErrorStatus === "ship_order_already_completed") {
      logger.info("Shopee order already shipped, continuing to document steps", { packageKey, orderId });
      return firstErrorStatus;
    }
    if (isSplitOrderErrorMessage(errMsg)) {
      logger.info("Retrying ship_order with package_number for split order", { packageKey, orderId });
      const shipPayloadWith = {
        order_sn: orderId,
        package_number: packageKey,
        ...methodPayload
      };
      try {
        const secondResult = await client.shipOrder(shipPayloadWith);
        const secondResultStatus = readShipOrderStatusFromPayload(secondResult);
        if (secondResultStatus === "document_before_ship_required") {
          logger.info("Shopee requires document before shipping for this split order, will create document first", {
            packageKey,
            orderId
          });
          return secondResultStatus;
        }
        if (secondResultStatus === "ship_order_already_completed") {
          logger.info("Shopee order already shipped on split retry, continuing to document steps", {
            packageKey,
            orderId
          });
          return secondResultStatus;
        }
        return "ship_order_submitted";
      } catch (secondError) {
        const secondErrMsg = String(secondError.message || secondError);
        const secondErrorStatus = readShipOrderStatusFromErrorMessage(secondErrMsg);
        if (secondErrorStatus === "document_before_ship_required") {
          logger.info("Shopee requires document before shipping for this split order, will create document first", {
            packageKey,
            orderId
          });
          return secondErrorStatus;
        }
        if (secondErrorStatus === "ship_order_already_completed") {
          logger.info("Shopee order already shipped on split retry, continuing to document steps", {
            packageKey,
            orderId
          });
          return secondErrorStatus;
        }
        logger.warn("Shopee ship_order failed after retry with package_number", {
          packageKey,
          orderId,
          error: secondErrMsg
        });
        throw secondError;
      }
    }

    logger.warn("Shopee ship_order failed", {
      packageKey,
      orderId,
      error: errMsg
    });
    throw firstError;
  }
}

function isShopeeDocumentReadyStatus(status) {
  const normalizedStatus = String(status || "").trim().toUpperCase();
  return normalizedStatus === "READY" || normalizedStatus === "DOCUMENT_READY";
}

const SHOPEE_PREFLIGHT_ALLOWED_STATUSES = new Set(["READY_TO_SHIP", "PROCESSED", "SHIPPED"]);
const SHOPEE_PREFLIGHT_DIRECT_DOCUMENT_STATUSES = new Set(["PROCESSED", "SHIPPED"]);

function normalizeShopeeOrderStatus(status) {
  return String(status || "").trim().toUpperCase();
}

function mapPreflightShopeeStatusToSkipState(status) {
  if (status === "CANCELLED" || status === "IN_CANCEL") {
    return JOB_STATES.SKIPPED_CANCELLED;
  }
  if (status === "UNPAID" || status === "INVOICE_PENDING") {
    return JOB_STATES.SKIPPED_PENDING_PAYMENT;
  }
  if (status === "TO_CONFIRM_RECEIVE" || status === "COMPLETED") {
    return JOB_STATES.SKIPPED_ALREADY_SHIPPED;
  }
  return JOB_STATES.SKIPPED;
}

function createShippingDocumentReadyAtGetter(db, jobKey) {
  if (!db || typeof db.prepare !== "function" || !jobKey) {
    return null;
  }
  const stmt = db.prepare(
    "SELECT shipping_document_ready_at FROM shipment_jobs WHERE job_key = ?"
  );
  return () => {
    const row = stmt.get(jobKey);
    return row?.shipping_document_ready_at || null;
  };
}

async function pollShippingDocument(
  client,
  packageKey,
  orderId,
  logger,
  jobKey,
  config,
  getShippingDocumentReadyAt = null,
  trackingNumber = null
) {
  const debugStage = String(process.env.SHOPEE_DEBUG_STAGE || "").trim().toUpperCase();
  const debugForceIncludePackageNumber = String(
    process.env.SHOPEE_DEBUG_FORCE_PACKAGE_NUMBER_IN_DOC_RESULT || ""
  )
    .trim()
    .toLowerCase();
  const forceIncludePackageNumber =
    debugForceIncludePackageNumber === "1" ||
    debugForceIncludePackageNumber === "true" ||
    debugForceIncludePackageNumber === "yes";
  let shippingDocumentType = null;
  try {
    const parameterPayload = await callDocumentApiWithOptionalPackageNumber(
      (payload) => client.getShippingDocumentParameter(payload),
      { packageKey, orderId }
    );
    shippingDocumentType = extractShippingDocumentType(parameterPayload);
    if (debugStage === "POLL_GET_SHIPPING_DOCUMENT_PARAMETER") {
      return {
        debug: {
          jobKey,
          packageKey,
          orderId,
          shippingDocumentType,
          parameterPayloadPreview: JSON.stringify(parameterPayload).slice(0, 8000)
        }
      };
    }
  } catch (error) {
    logger.warn("Shopee get_shipping_document_parameter failed, using default document type", {
      packageKey,
      error: String(error.message || error)
    });
  }

  const createTaskResult = await createDocumentTask(client, {
    packageKey,
    orderId,
    shippingDocumentType,
    logger,
    jobKey,
    trackingNumber
  });
  if (debugStage === "DUMP_CREATE_SHIPPING_DOCUMENT_ERROR_PAYLOAD") {
    return {
      debug: {
        jobKey,
        packageKey,
        orderId,
        shippingDocumentType,
        createTaskResult
      }
    };
  }
  let knownTrackingNumber = createTaskResult.trackingNumber || trackingNumber || null;
  // Shopee document generation can take longer than a single polling window.
  // Allow polling configuration via env so production can tolerate slower backends.
  const configuredMaxAttempts = config ? Number(config.shopeeDocPollMaxAttempts) : NaN;
  const maxAttempts = configuredMaxAttempts > 0 ? configuredMaxAttempts : 12;
  const configuredDelayMs = config ? Number(config.shopeeDocPollDelayMs) : NaN;
  const delayMs = configuredDelayMs > 0 ? configuredDelayMs : 5000;
  let latest = createTaskResult.initialResult || null;
  let fetchedAfterWebhookReady = false;
  const readShippingDocumentReadyAt = () => {
    if (typeof getShippingDocumentReadyAt !== "function") {
      return null;
    }
    try {
      return getShippingDocumentReadyAt() || null;
    } catch (error) {
      logger.warn("Failed to read shipping_document_ready_at while polling Shopee document", {
        jobKey,
        packageKey,
        error: String(error.message || error)
      });
      return null;
    }
  };
  const fetchDocumentResult = async (attempt) => {
    const debugDocResultTypeTopLevel = String(
      process.env.SHOPEE_DEBUG_DOC_RESULT_TYPE_TOPLEVEL || ""
    )
      .trim()
      .toLowerCase();
    const forceTopLevelType =
      debugDocResultTypeTopLevel === "1" ||
      debugDocResultTypeTopLevel === "true" ||
      debugDocResultTypeTopLevel === "yes";

    if (forceTopLevelType && shippingDocumentType) {
      const withoutPackageNumberPayload = {
        shipping_document_type: shippingDocumentType,
        order_list: [
          buildPackagePayload(packageKey, orderId, {
            includePackageNumber: false,
            extraFields: {}
          })
        ]
      };
      return client
        .getShippingDocumentResult(withoutPackageNumberPayload)
        .catch((firstError) => {
          const errMsg = String(firstError.message || firstError);
          if (!isSplitOrderErrorMessage(errMsg)) {
            throw firstError;
          }
          const withPackageNumberPayload = {
            shipping_document_type: shippingDocumentType,
            order_list: [
              buildPackagePayload(packageKey, orderId, {
                includePackageNumber: true,
                extraFields: {}
              })
            ]
          };
          return client.getShippingDocumentResult(withPackageNumberPayload);
        });
    }

    if (forceIncludePackageNumber) {
      return client.getShippingDocumentResult({
        order_list: [
          buildPackagePayload(packageKey, orderId, {
            includePackageNumber: true,
            extraFields: {}
          })
        ],
        ...(shippingDocumentType ? { shipping_document_type: shippingDocumentType } : {})
      });
    }

    const extraFields = shippingDocumentType
      ? {
          shipping_document_type: shippingDocumentType
        }
      : {};
    const withoutPackageNumberPayload = {
      order_list: [
        buildPackagePayload(packageKey, orderId, {
          includePackageNumber: false,
          extraFields
        })
      ]
    };
    try {
      if (debugStage === "POLL_GET_SHIPPING_DOCUMENT_RESULT_LAST" && attempt === maxAttempts) {
        logger.info("Shopee debug: get_shipping_document_result request (no package_number)", {
          jobKey,
          packageKey,
          orderId,
          attempt,
          payloadPreview: JSON.stringify(withoutPackageNumberPayload).slice(0, 6000)
        });
      }
      return await client.getShippingDocumentResult(withoutPackageNumberPayload);
    } catch (firstError) {
      const errMsg = String(firstError.message || firstError);
      if (!isSplitOrderErrorMessage(errMsg)) {
        throw firstError;
      }
      const withPackageNumberPayload = {
        order_list: [
          buildPackagePayload(packageKey, orderId, {
            includePackageNumber: true,
            extraFields
          })
        ]
      };
      if (debugStage === "POLL_GET_SHIPPING_DOCUMENT_RESULT_LAST" && attempt === maxAttempts) {
        logger.info("Shopee debug: get_shipping_document_result request (with package_number)", {
          jobKey,
          packageKey,
          orderId,
          attempt,
          payloadPreview: JSON.stringify(withPackageNumberPayload).slice(0, 6000)
        });
      }
      return await client.getShippingDocumentResult(withPackageNumberPayload);
    }
  };
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let result = null;
    const shippingDocumentReadyAt = readShippingDocumentReadyAt();
    const shouldForceFreshFetch =
      Boolean(shippingDocumentReadyAt) && !fetchedAfterWebhookReady;
    try {
      result =
        attempt === 1 && latest && !shouldForceFreshFetch
          ? latest
          : await (async () => {
              if (shouldForceFreshFetch) {
                logger.info("Shopee shipping document ready marker detected, forcing fresh result fetch", {
                  jobKey,
                  packageKey,
                  orderId,
                  attempt,
                  shippingDocumentReadyAt
                });
                fetchedAfterWebhookReady = true;
              }
              return fetchDocumentResult(attempt);
            })();
    } catch (resultError) {
      const errMsg = String(resultError.message || resultError);
      // These messages usually mean document task exists but isn't in a downloadable/printable state yet.
      if (isDocumentBeforeShipRequiredMessage(errMsg) || isDocumentNotYetPrintableMessage(errMsg)) {
        latest = resultError.payload || null;
        logger.info("Shopee document poll indicates print-first prerequisite not satisfied yet", {
          jobKey,
          packageKey,
          attempt,
          maxAttempts
        });
        if (debugStage === "POLL_GET_SHIPPING_DOCUMENT_RESULT") {
          return {
            debug: {
              jobKey,
              packageKey,
              orderId,
              shippingDocumentType,
              attempt,
              maxAttempts,
              forceIncludePackageNumber,
              errMsg,
              latestPayloadPreview: JSON.stringify(latest).slice(0, 6000)
            }
          };
        }
        if (debugStage === "POLL_GET_SHIPPING_DOCUMENT_RESULT_LAST" && attempt === maxAttempts) {
          return {
            debug: {
              jobKey,
              packageKey,
              orderId,
              shippingDocumentType,
              attempt,
              maxAttempts,
              forceIncludePackageNumber,
              errMsg,
              latestPayloadPreview: JSON.stringify(latest).slice(0, 6000)
            }
          };
        }
        if (attempt < maxAttempts) {
          const nextDelayMs =
            attempt >= 3 && !shippingDocumentReadyAt ? delayMs * 2 : delayMs;
          await sleep(nextDelayMs);
        }
        continue;
      }
      throw resultError;
    }
    const parsed = extractDocumentResultInfo(result);
    if (isShopeeDocumentReadyStatus(parsed.status) || parsed.url) {
      let trackingNumber = parsed.trackingNumber || knownTrackingNumber || null;
      if (!trackingNumber && typeof client.getTrackingNumber === "function") {
        try {
          const trackingPayload = await getTrackingNumberWithOptionalPackageNumber(client, {
            packageKey,
            orderId
          });
          trackingNumber = extractTrackingNumber(trackingPayload) || trackingNumber;
        } catch (trackingError) {
          logger.warn("Shopee get_tracking_number failed while finalizing shipping document", {
            jobKey,
            packageKey,
            error: String(trackingError.message || trackingError)
          });
        }
      }
      let awbBuffer = null;
      try {
        awbBuffer = await downloadShippingDocumentWithOptionalPackageNumber(client, {
          packageKey,
          orderId,
          shippingDocumentType
        });
      } catch (downloadError) {
        if (!parsed.url) {
          throw downloadError;
        }
        logger.warn("Shopee download_shipping_document failed, falling back to document URL", {
          jobKey,
          packageKey,
          error: String(downloadError.message || downloadError)
        });
        awbBuffer = await client.downloadShippingDocument(parsed.url);
      }
      return {
        awbBuffer,
        trackingNumber,
        courier: parsed.courier || null,
        status: parsed.status || null,
        shippingDocumentType
      };
    }
    knownTrackingNumber = parsed.trackingNumber || knownTrackingNumber || null;
    latest = result;
    if (String(parsed.status || "").trim().toUpperCase() === "FAILED") {
      throw new Error(
        `Shopee shipping document failed for ${packageKey}: ${parsed.failError || parsed.failMessage || "unknown_error"}`
      );
    }
    if (parsed.failError) {
      throw new Error(
        `Shopee shipping document failed for ${packageKey}: ${parsed.failError || parsed.failMessage}`
      );
    }
    logger.info("Shopee document poll raw API response", {
      jobKey,
      packageKey,
      attempt,
      rawResponse: JSON.stringify(result).slice(0, 1000)
    });
    logger.info("Shopee document poll raw result", {
      jobKey,
      packageKey,
      attempt,
      parsedStatus: parsed.status,
      parsedFailError: parsed.failError,
      parsedFailMessage: parsed.failMessage,
      parsedTrackingNumber: parsed.trackingNumber,
      rawResultKeys: Object.keys(parsed)
    });
    logger.info("Shopee shipping document not ready yet", {
      jobKey,
      packageKey,
      attempt,
      maxAttempts
    });
    if (attempt < maxAttempts) {
      const nextDelayMs =
        attempt >= 3 && !shippingDocumentReadyAt ? delayMs * 2 : delayMs;
      await sleep(nextDelayMs);
    }
  }
  const error = createRetryableJobError(`DOCUMENT_NOT_READY for Shopee package ${packageKey}`, {
    code: "DOCUMENT_NOT_READY",
    resumeState: JOB_STATES.DOC_REQUESTED
  });
  error.payload = latest;
  throw error;
}

async function waitForTrackingNumber(client, { packageKey, orderId, logger, jobKey, config }) {
  if (typeof client.getTrackingNumber !== "function") {
    return null;
  }
  const maxAttempts = (config && Number(config.shopeeTrackingPollMaxAttempts)) || 20;
  const delayMs = (config && Number(config.shopeeTrackingPollDelayMs)) || 5000;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const payload = await getTrackingNumberWithOptionalPackageNumber(client, {
        packageKey,
        orderId
      });
      const trackingNumber = extractTrackingNumber(payload);
      if (trackingNumber) {
        logger.info("Shopee tracking number ready", {
          jobKey,
          packageKey,
          orderId,
          trackingNumber,
          attempt,
          maxAttempts
        });
        return trackingNumber;
      }
    } catch (_error) {
      // tracking_number_invalid or API error — tracking not allocated yet
    }

    logger.info("Shopee tracking number not ready, polling", {
      jobKey,
      packageKey,
      orderId,
      attempt,
      maxAttempts
    });

    if (attempt < maxAttempts) {
      await sleep(delayMs);
    }
  }

  logger.warn("Shopee tracking number not available after polling, proceeding anyway", {
    jobKey,
    packageKey,
    orderId,
    maxAttempts
  });
  return null;
}

async function prepareShopeeAwb({
  job,
  shop,
  client,
  db,
  dbApi,
  config,
  logger,
  marketplaceStatusAfter,
  trackingNumber = null
}) {
  dbApi.updateJobState(db, job.job_key, JOB_STATES.DOC_REQUESTED, {
    marketplaceStatusAfter
  });
  const getShippingDocumentReadyAt = createShippingDocumentReadyAtGetter(db, job.job_key);
  const documentResult = await pollShippingDocument(
    client,
    job.package_key,
    job.order_id,
    logger,
    job.job_key,
    config,
    getShippingDocumentReadyAt,
    trackingNumber
  );
  const { awbBuffer, ...doc } = documentResult;
  const resolvedTrackingNumber = doc.trackingNumber || trackingNumber || job.tracking_number;
  const courier = doc.courier || job.courier;
  dbApi.updateJobState(db, job.job_key, JOB_STATES.DOC_READY, {
    marketplaceStatusAfter,
    trackingNumber: resolvedTrackingNumber,
    courier
  });
  if (!awbBuffer.length) {
    throw new Error(`Shopee AWB empty for package ${job.package_key}`);
  }

  const dateId = toDateIdInTimezone();
  const localAwbPath = path.resolve(
    config.awbTempDir,
    shop.id,
    `${dateId}_${job.package_key}.pdf`
  );
  ensureParentDir(localAwbPath);
  fs.writeFileSync(localAwbPath, awbBuffer);
  dbApi.updateJobState(db, job.job_key, JOB_STATES.DOC_DOWNLOADED, {
    marketplaceStatusAfter,
    trackingNumber: resolvedTrackingNumber,
    courier
  });

  return {
    doc,
    awbBuffer,
    dateId,
    localAwbPath
  };
}

async function uploadPdfBufferToOneDriveWithRetry({
  oneDriveClient,
  logger,
  oneDrivePath,
  awbBuffer,
  retryMessage,
  retryCode,
  busyLogMessage,
  lockedLogMessage,
  logContext = {},
  resumeState = JOB_STATES.DOC_DOWNLOADED
}) {
  const maxUploadAttempts = 3;
  let uploadResult = null;

  for (let attempt = 1; attempt <= maxUploadAttempts; attempt += 1) {
    try {
      uploadResult = await oneDriveClient.uploadFile({
        path: oneDrivePath,
        contentType: "application/pdf",
        content: awbBuffer
      });
      break;
    } catch (uploadError) {
      if (!isOneDriveUploadBusyError(uploadError)) {
        throw uploadError;
      }

      const errMsg = String(uploadError && uploadError.message ? uploadError.message : uploadError);

      if (attempt === maxUploadAttempts) {
        logger.warn(lockedLogMessage, {
          ...logContext,
          oneDrivePath,
          attempt,
          maxUploadAttempts,
          error: errMsg
        });
        throw createRetryableJobError(retryMessage, {
          code: retryCode,
          resumeState
        });
      }

      const backoffMs = 1000 * 2 ** attempt;
      logger.warn(busyLogMessage, {
        ...logContext,
        oneDrivePath,
        attempt,
        maxUploadAttempts,
        backoffMs,
        error: errMsg
      });
      await sleep(backoffMs);
    }
  }

  return uploadResult;
}

async function uploadShopeeAwbToOneDrive({
  job,
  shop,
  db,
  dbApi,
  oneDriveClient,
  config,
  logger,
  doc,
  awbBuffer,
  dateId,
  localAwbPath,
  marketplaceStatusAfter
}) {
  const trackingNumber = doc.trackingNumber || job.tracking_number;
  const courier = doc.courier || job.courier;
  const oneDrivePath = `${config.oneDrive.folderAwb}/${shop.id}/${dateId}_${job.package_key}.pdf`;
  const uploadResult = await uploadPdfBufferToOneDriveWithRetry({
    oneDriveClient,
    logger,
    oneDrivePath,
    awbBuffer,
    retryMessage: `ONEDRIVE_AWB_UPLOAD_LOCKED for Shopee package ${job.package_key}`,
    retryCode: "ONEDRIVE_AWB_UPLOAD_LOCKED",
    busyLogMessage: "OneDrive AWB upload busy, retrying",
    lockedLogMessage: "OneDrive AWB upload failed after retries (resource locked)",
    logContext: {
      jobKey: job.job_key
    }
  });

  dbApi.updateJobState(db, job.job_key, JOB_STATES.ONEDRIVE_DONE, {
    marketplaceStatusAfter,
    trackingNumber,
    courier
  });

  dbApi.upsertShipmentDocument(db, {
    docKey: `${job.job_key}:awb`,
    jobKey: job.job_key,
    docType: "AWB",
    marketplaceDocId: null,
    localPath: localAwbPath,
    oneDrivePath,
    oneDriveItemId: uploadResult.id || null,
    status: "UPLOADED"
  });

  return {
    oneDrivePath,
    oneDriveItemId: uploadResult.id || null
  };
}

async function prepareShopeeJob({
  job,
  shop,
  client,
  db,
  dbApi,
  config,
  logger,
  allowDebugShortCircuit = false
}) {
  const debugStage = String(process.env.SHOPEE_DEBUG_STAGE || "").trim().toUpperCase();
  const runtimeLogger = toRuntimeLogger(logger);
  const getPersistedJob = () => {
    if (!db || !dbApi || typeof dbApi.getJobByKey !== "function") {
      return null;
    }
    try {
      return dbApi.getJobByKey(db, job.job_key) || null;
    } catch (_error) {
      return null;
    }
  };
  const persistCurrentJobPatch = (patch, warnMessage) => {
    if (
      !db ||
      !dbApi ||
      typeof dbApi.getJobByKey !== "function" ||
      typeof dbApi.updateJobState !== "function"
    ) {
      return false;
    }
    try {
      const currentJob = getPersistedJob();
      const currentState = currentJob?.state || job.state;
      dbApi.updateJobState(db, job.job_key, currentState, patch);
      return true;
    } catch (err) {
      runtimeLogger.warn(warnMessage, {
        jobKey: job.job_key,
        error: String(err.message || err)
      });
      return false;
    }
  };
  const preflightMetadata = await getShopeeOrderMetadata(client, job.order_id, runtimeLogger);
  const preflightOrderStatus = normalizeShopeeOrderStatus(
    preflightMetadata?.detail?.order_status || preflightMetadata?.orderStatus
  );

  if (preflightOrderStatus && !SHOPEE_PREFLIGHT_ALLOWED_STATUSES.has(preflightOrderStatus)) {
    runtimeLogger.info("Skipping Shopee job at pre-flight due to order status", {
      jobKey: job.job_key,
      orderId: job.order_id,
      orderStatus: preflightOrderStatus
    });
    dbApi.markJobSkipped(
      db,
      job.job_key,
      `Order status is ${preflightOrderStatus} at pre-flight`,
      mapPreflightShopeeStatusToSkipState(preflightOrderStatus)
    );
    return null;
  }

  if (!preflightOrderStatus) {
    runtimeLogger.warn("Shopee pre-flight order status unavailable, continuing existing flow", {
      jobKey: job.job_key,
      orderId: job.order_id
    });
  } else if (SHOPEE_PREFLIGHT_DIRECT_DOCUMENT_STATUSES.has(preflightOrderStatus)) {
    runtimeLogger.info("Shopee order already past ship_order at pre-flight, continuing to document handling", {
      jobKey: job.job_key,
      orderId: job.order_id,
      orderStatus: preflightOrderStatus
    });
  }

  const freshJob = getPersistedJob();
  if (freshJob && freshJob.tracking_number && !job.tracking_number) {
    job.tracking_number = freshJob.tracking_number;
    runtimeLogger.info("Picked up webhook-provided tracking number", {
      jobKey: job.job_key,
      trackingNumber: freshJob.tracking_number
    });
  }

  let marketplaceStatusAfter = job.marketplace_status_after || null;
  let shipStatusThisRun = null;
  let shippingMethod = null;
  let transitionContext = null;
  const shouldSkipShipOrder = SHOPEE_PREFLIGHT_DIRECT_DOCUMENT_STATUSES.has(preflightOrderStatus);
  if (
    ![
      JOB_STATES.MARKETPLACE_UPDATED,
      JOB_STATES.DOC_REQUESTED,
      JOB_STATES.DOC_READY,
      JOB_STATES.DOC_DOWNLOADED,
      JOB_STATES.ONEDRIVE_DONE,
      JOB_STATES.REPORTED,
      JOB_STATES.DONE
    ].includes(job.state)
  ) {
    if (shouldSkipShipOrder) {
      transitionContext = {
        shippingMethod: null,
        shipStatus: "ship_order_already_completed",
        preflightOrderStatus
      };
      marketplaceStatusAfter = transitionContext.shipStatus;
      shipStatusThisRun = transitionContext.shipStatus;
    } else {
      transitionContext = await resolveShippingTransitionContext(
        client,
        job.package_key,
        job.order_id,
        runtimeLogger,
        shop
      );
      if (transitionContext.shipStatus) {
        marketplaceStatusAfter = transitionContext.shipStatus;
      } else {
        shippingMethod = transitionContext.shippingMethod;
        if (getShippingMethodType(shippingMethod) === "dropoff") {
          runtimeLogger.info("Shopee dropoff order detected, attempting ship_order before document polling", {
            packageKey: job.package_key,
            orderId: job.order_id
          });
        }
        marketplaceStatusAfter = await requestShippingTransition(
          client,
          job.package_key,
          job.order_id,
          runtimeLogger,
          shop,
          shippingMethod
        );
        shipStatusThisRun = marketplaceStatusAfter;
      }
    }
    if (marketplaceStatusAfter !== "document_before_ship_required") {
      dbApi.updateJobState(db, job.job_key, JOB_STATES.MARKETPLACE_UPDATED, {
        marketplaceStatusAfter
      });
    }
  }

  if (allowDebugShortCircuit && debugStage === "GET_SHIPPING_PARAMETER") {
    runtimeLogger.info("Shopee debug GET_SHIPPING_PARAMETER snapshot (post-extract)", {
      jobKey: job.job_key,
      packageKey: job.package_key,
      orderId: job.order_id,
      marketplaceStatusAfter,
      shippingMethod,
      transitionContext
    });
    return {
      debug: {
        jobKey: job.job_key,
        packageKey: job.package_key,
        orderId: job.order_id,
        marketplaceStatusAfter,
        shippingMethod,
        transitionContext
      }
    };
  }

  if (
    allowDebugShortCircuit &&
    (debugStage === "POLL_GET_SHIPPING_DOCUMENT_PARAMETER" ||
      debugStage === "POLL_GET_SHIPPING_DOCUMENT_RESULT" ||
      debugStage === "POLL_GET_SHIPPING_DOCUMENT_RESULT_LAST")
  ) {
    const getShippingDocumentReadyAt = createShippingDocumentReadyAtGetter(db, job.job_key);
    const pollResult = await pollShippingDocument(
      client,
      job.package_key,
      job.order_id,
      runtimeLogger,
      job.job_key,
      config,
      getShippingDocumentReadyAt
    );
    return {
      debug: {
        jobKey: job.job_key,
        pollResult
      }
    };
  }

  if (marketplaceStatusAfter === "document_before_ship_required" && shippingMethod == null) {
    const preShip = await requestShippingTransition(
      client,
      job.package_key,
      job.order_id,
      runtimeLogger,
      shop,
      null
    );
    marketplaceStatusAfter = preShip;
    shipStatusThisRun = preShip;
    if (preShip !== "document_before_ship_required") {
      dbApi.updateJobState(db, job.job_key, JOB_STATES.MARKETPLACE_UPDATED, {
        marketplaceStatusAfter: preShip
      });
    }
  }

  if (shipStatusThisRun === "ship_order_submitted") {
    const prefilledTracking = job.tracking_number || null;
    if (prefilledTracking) {
      runtimeLogger.info("Shopee tracking number already available (from webhook or previous run), skipping poll", {
        jobKey: job.job_key,
        packageKey: job.package_key,
        orderId: job.order_id,
        trackingNumber: prefilledTracking
      });
    } else {
      const polledTracking = await waitForTrackingNumber(client, {
        packageKey: job.package_key,
        orderId: job.order_id,
        logger: runtimeLogger,
        jobKey: job.job_key,
        config
      });
      if (polledTracking) {
        job.tracking_number = polledTracking;
        persistCurrentJobPatch(
          {
            trackingNumber: polledTracking
          },
          "Failed to persist polled tracking_number to DB"
        );
      }
    }
  }

  let preparedAwb;
  try {
    preparedAwb = await prepareShopeeAwb({
      job,
      shop,
      client,
      db,
      dbApi,
      config,
      logger: runtimeLogger,
      marketplaceStatusAfter,
      trackingNumber: job.tracking_number || null
    });
  } catch (error) {
    if (isParcelAlreadyShippedTerminal(error)) {
      runtimeLogger.info("Skipping Shopee job because parcel is already shipped and AWB is unavailable", {
        jobKey: job.job_key,
        packageKey: job.package_key,
        error: String(error.message || error)
      });
      dbApi.markJobSkipped(
        db,
        job.job_key,
        "Order already shipped at marketplace, AWB no longer retrievable from Shopee",
        JOB_STATES.SKIPPED_ALREADY_SHIPPED
      );
      return null;
    }
    if (isShopeeShipmentArranged(marketplaceStatusAfter)) {
      throw toPostShipDocumentError(error, job);
    }
    throw error;
  }
  let courier = preparedAwb.doc.courier || job.courier || null;
  const persistedCourier = getPersistedJob()?.courier || job.courier || null;
  if (!courier) {
    try {
      const metadata =
        preflightMetadata?.detail != null
          ? preflightMetadata
          : await getShopeeOrderMetadata(client, job.order_id, runtimeLogger);
      courier = metadata.detail?.shipping_carrier || "UNKNOWN";
    } catch (e) {
      runtimeLogger.warn("Failed to fetch shipping_carrier for courier grouping", {
        jobKey: job.job_key,
        error: String(e.message || e)
      });
      courier = "UNKNOWN";
    }
  }
  if (courier && (!job.courier || courier !== "UNKNOWN")) {
    job.courier = courier;
  }
  const fulfillmentMethod = normalizeFulfillmentMethod(shippingMethod);
  if (
    courier &&
    courier !== persistedCourier &&
    (persistedCourier == null || courier !== "UNKNOWN")
  ) {
    persistCurrentJobPatch(
      {
        courier
      },
      "Failed to persist resolved courier"
    );
  }
  if (shippingMethod && dbApi && typeof dbApi.setJobFulfillmentMethod === "function") {
    try {
      dbApi.setJobFulfillmentMethod(db, job.job_key, fulfillmentMethod);
    } catch (err) {
      runtimeLogger.warn("Failed to persist fulfillment_method", {
        jobKey: job.job_key,
        fulfillmentMethod,
        error: String(err.message || err)
      });
    }
  }

  return {
    job,
    doc: preparedAwb.doc,
    awbBuffer: preparedAwb.awbBuffer,
    dateId: preparedAwb.dateId,
    localAwbPath: preparedAwb.localAwbPath,
    marketplaceStatusAfter,
    courier,
    fulfillmentMethod,
    groupKey: buildShopeeAwbGroupKey({
      courier,
      fulfillmentMethod
    }),
    shippingMethod
  };
}

async function uploadMergedShopeeAwbs({
  shop,
  preparedJobs,
  oneDriveClient,
  config,
  logger,
  runId,
  cycleStartedAt,
  writtenMergedAwbPaths
}) {
  const cycleStart =
    cycleStartedAt instanceof Date ? new Date(cycleStartedAt.getTime()) : new Date(cycleStartedAt);
  if (
    cycleStartedAt === undefined ||
    cycleStartedAt === null ||
    Number.isNaN(cycleStart.getTime())
  ) {
    throw new Error("uploadMergedShopeeAwbs requires a valid cycleStartedAt");
  }
  if (!(writtenMergedAwbPaths instanceof Set)) {
    throw new Error("uploadMergedShopeeAwbs requires writtenMergedAwbPaths to be a Set");
  }

  const runtimeLogger = toRuntimeLogger(logger);
  const groups = new Map();
  for (const prepared of preparedJobs) {
    const groupKey =
      prepared.groupKey ||
      buildShopeeAwbGroupKey({
        courier: prepared.courier,
        fulfillmentMethod: prepared.fulfillmentMethod
      });
    if (!groups.has(groupKey)) {
      groups.set(groupKey, []);
    }
    groups.get(groupKey).push({
      ...prepared,
      groupKey
    });
  }

  const mergedResults = new Map();
  const { dateId, timeId } = toDateTimeIdsInTimezone(cycleStart);

  for (const [groupKey, groupJobs] of groups.entries()) {
    let mergedBuffer = null;
    const mergedJobKeys = [];
    const skippedJobKeys = [];

    if (groupJobs.length === 1) {
      const [prepared] = groupJobs;
      mergedBuffer = Buffer.from(prepared.awbBuffer);
      mergedJobKeys.push(prepared.job.job_key);
    } else {
      const mergedPdf = await PDFDocument.create();
      for (const prepared of groupJobs) {
        try {
          const sourcePdf = await PDFDocument.load(prepared.awbBuffer);
          const pages = await mergedPdf.copyPages(sourcePdf, sourcePdf.getPageIndices());
          for (const page of pages) {
            mergedPdf.addPage(page);
          }
          mergedJobKeys.push(prepared.job.job_key);
        } catch (pdfError) {
          skippedJobKeys.push(prepared.job.job_key);
          runtimeLogger.warn("Failed to merge individual AWB into group PDF", {
            jobKey: prepared.job.job_key,
            groupKey,
            error: String(pdfError.message || pdfError)
          });
        }
      }
      if (!mergedPdf.getPageCount()) {
        throw new Error(`Shopee merged AWB group ${groupKey} has no valid pages`);
      }
      mergedBuffer = Buffer.from(await mergedPdf.save());
    }

    if (!mergedBuffer?.length) {
      throw new Error(`Shopee merged AWB buffer empty for group ${groupKey}`);
    }

    const fileName = `${dateId}_${groupKey}_(${timeId}).pdf`;
    const localAwbPath = path.resolve(config.awbTempDir, shop.id, fileName);
    const oneDrivePath = `${config.oneDrive.folderAwb}/${shop.id}/${fileName}`;
    if (writtenMergedAwbPaths.has(oneDrivePath)) {
      throw new Error(`Duplicate Shopee merged AWB target path in run: ${oneDrivePath}`);
    }

    runtimeLogger.info("Resolved Shopee merged AWB upload path", {
      shopId: shop.id,
      groupKey,
      orderCount: groupJobs.length,
      localAwbPath,
      oneDrivePath,
      cycleStartedAt: cycleStart.toISOString(),
      runId
    });

    ensureParentDir(localAwbPath);
    fs.writeFileSync(localAwbPath, mergedBuffer);

    const uploadResult = await uploadPdfBufferToOneDriveWithRetry({
      oneDriveClient,
      logger: runtimeLogger,
      oneDrivePath,
      awbBuffer: mergedBuffer,
      retryMessage: `ONEDRIVE_MERGED_AWB_UPLOAD_LOCKED for group ${groupKey}`,
      retryCode: "ONEDRIVE_MERGED_AWB_UPLOAD_LOCKED",
      busyLogMessage: "OneDrive merged AWB upload busy, retrying",
      lockedLogMessage: "OneDrive merged AWB upload failed after retries (resource locked)",
      logContext: {
        groupKey,
        runId,
        shopId: shop.id
      }
    });
    writtenMergedAwbPaths.add(oneDrivePath);

    mergedResults.set(groupKey, {
      localAwbPath,
      oneDrivePath,
      oneDriveItemId: uploadResult.id || null,
      orderCount: groupJobs.length,
      mergedJobKeys,
      skippedJobKeys
    });

    runtimeLogger.info("Merged Shopee AWB group uploaded", {
      shopId: shop.id,
      groupKey,
      orderCount: groupJobs.length,
      mergedCount: mergedJobKeys.length,
      skippedCount: skippedJobKeys.length,
      oneDrivePath,
      runId
    });
  }

  return mergedResults;
}

async function finalizeShopeeReport({
  job,
  client,
  db,
  dbApi,
  logger,
  doc,
  oneDrivePath,
  localAwbPath,
  marketplaceStatusAfter
}) {
  let metadata = {
    detail: null,
    items: [],
    itemSummary: "",
    skuSummary: null,
    qtyTotal: 0,
    buyerName: null,
    orderCreatedAt: null,
    orderUpdatedAt: null,
    orderStatus: null
  };
  try {
    metadata = await getShopeeOrderMetadata(client, job.order_id, logger);
  } catch (error) {
    logger.warn("Shopee metadata enrichment failed during report finalization", {
      jobKey: job.job_key,
      error: String(error.message || error)
    });
  }
  const finalStatusAfter =
    metadata.orderStatus ||
    doc.status ||
    marketplaceStatusAfter ||
    job.marketplace_status_after ||
    "ship_order_submitted";
  const reportRow = {
    rowKey: `${job.job_key}:report`,
    platform: job.platform,
    shopId: job.shop_id,
    orderId: job.order_id,
    packageKey: job.package_key,
    buyerName: metadata.buyerName || job.buyer_name,
    itemSummary: metadata.itemSummary || `Shopee shipment ${job.package_key}`,
    skuSummary: metadata.skuSummary || null,
    qtyTotal: metadata.qtyTotal || 0,
    courier: doc.courier || job.courier,
    trackingNumber: doc.trackingNumber || job.tracking_number,
    statusBefore: job.marketplace_status_before,
    statusAfter: finalStatusAfter,
    awbOneDrivePath: oneDrivePath,
    processedAt: nowIso()
  };

  dbApi.upsertReportRow(db, reportRow);
  dbApi.updateJobState(db, job.job_key, JOB_STATES.REPORTED, {
    marketplaceStatusAfter: finalStatusAfter,
    trackingNumber: reportRow.trackingNumber,
    courier: reportRow.courier,
    buyerName: reportRow.buyerName
  });
  dbApi.updateJobState(db, job.job_key, JOB_STATES.DONE, {});

  return {
    reportRow,
    oneDrivePath,
    localAwbPath
  };
}

async function finalizeShopeeJobWithMergedAwb({
  prepared,
  mergedAwb,
  shop,
  client,
  db,
  dbApi,
  logger
}) {
  const runtimeLogger = toRuntimeLogger(logger);
  const { job, doc } = prepared;
  let marketplaceStatusAfter = prepared.marketplaceStatusAfter;
  const trackingNumber = doc.trackingNumber || job.tracking_number;
  const courier = doc.courier || job.courier;

  if (marketplaceStatusAfter === "document_before_ship_required") {
    const finalShipResult = await requestShippingTransition(
      client,
      job.package_key,
      job.order_id,
      runtimeLogger,
      shop,
      prepared.shippingMethod || null
    );
    if (finalShipResult === "document_before_ship_required") {
      throw new Error(
        `Shopee ship_order still requires document before ship for package ${job.package_key}`
      );
    }
    marketplaceStatusAfter = finalShipResult;
    dbApi.updateJobState(db, job.job_key, JOB_STATES.MARKETPLACE_UPDATED, {
      marketplaceStatusAfter,
      trackingNumber,
      courier
    });
  }

  dbApi.updateJobState(db, job.job_key, JOB_STATES.ONEDRIVE_DONE, {
    marketplaceStatusAfter,
    trackingNumber,
    courier
  });

  dbApi.upsertShipmentDocument(db, {
    docKey: `${job.job_key}:awb`,
    jobKey: job.job_key,
    docType: "AWB",
    marketplaceDocId: null,
    localPath: mergedAwb.localAwbPath,
    oneDrivePath: mergedAwb.oneDrivePath,
    oneDriveItemId: mergedAwb.oneDriveItemId,
    status: "UPLOADED"
  });

  return finalizeShopeeReport({
    job,
    client,
    db,
    dbApi,
    logger: runtimeLogger,
    doc,
    oneDrivePath: mergedAwb.oneDrivePath,
    localAwbPath: mergedAwb.localAwbPath,
    marketplaceStatusAfter
  });
}

async function processShopeeJob({
  job,
  shop,
  client,
  db,
  dbApi,
  oneDriveClient,
  config,
  logger
}) {
  const runtimeLogger = toRuntimeLogger(logger);
  await client.refreshAccessTokenIfNeeded();

  const prepared = await prepareShopeeJob({
    job,
    shop,
    client,
    db,
    dbApi,
    config,
    logger: runtimeLogger,
    allowDebugShortCircuit: true
  });
  if (prepared && prepared.debug) {
    return prepared;
  }
  if (!prepared) {
    return null;
  }

  // Currently unreachable from runCycle(): jobs are partitioned by platform and
  // processSingleJob() is only called from the Lazada loop. Supply explicit
  // per-invocation context to satisfy the merged-upload contract.
  const mergedAwbsByGroup = await uploadMergedShopeeAwbs({
    shop,
    preparedJobs: [prepared],
    oneDriveClient,
    config,
    logger: runtimeLogger,
    runId: job.job_key,
    cycleStartedAt: new Date(),
    writtenMergedAwbPaths: new Set()
  });
  const mergedAwb = mergedAwbsByGroup.get(prepared.groupKey);
  if (!mergedAwb) {
    throw new Error(`No merged AWB for group ${prepared.groupKey}`);
  }
  if (
    Array.isArray(mergedAwb.mergedJobKeys) &&
    !mergedAwb.mergedJobKeys.includes(prepared.job.job_key)
  ) {
    throw new Error(`Shopee AWB skipped from merged group ${prepared.groupKey}`);
  }

  return finalizeShopeeJobWithMergedAwb({
    prepared,
    mergedAwb,
    shop,
    client,
    db,
    dbApi,
    logger: runtimeLogger
  });
}

module.exports = {
  discoverShopeeShipments,
  processShopeeJob,
  prepareShopeeJob,
  uploadMergedShopeeAwbs,
  finalizeShopeeJobWithMergedAwb,
  buildSyntheticDiscovery,
  __internal: {
    buildShopeeAwbGroupKey,
    extractShippingMethod,
    createDocumentTask,
    isParcelAlreadyShippedTerminal,
    SHOPEE_POST_SHIP_DOC_MAX_RETRIES
  }
};
