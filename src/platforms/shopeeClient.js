const crypto = require("node:crypto");
const querystring = require("node:querystring");
const { URL } = require("node:url");

const { httpJson, httpBuffer } = require("../utils/http");

const SHOPEE_PARTNER_KEY_EXPIRED_ERROR = "error_partner_key_expired";

// Shopee answers HTTP 403 with this code once the app's Live API Partner Key is past the
// expiry date shown in Open Platform Console; every call for every shop fails until it is rotated.
function isShopeePartnerKeyExpiredError(error) {
  if (!error) {
    return false;
  }
  if (error.code === SHOPEE_PARTNER_KEY_EXPIRED_ERROR) {
    return true;
  }
  if (error.body && typeof error.body === "object" && error.body.error === SHOPEE_PARTNER_KEY_EXPIRED_ERROR) {
    return true;
  }
  return String(error.message || error).includes(SHOPEE_PARTNER_KEY_EXPIRED_ERROR);
}

function hasUsableValue(value) {
  const normalized = String(value || "").trim();
  return Boolean(normalized) && !normalized.startsWith("__");
}

function normalizeQueryParams(query) {
  return Object.entries(query || {}).reduce((acc, [key, value]) => {
    if (value === undefined || value === null || value === "") {
      return acc;
    }
    if (Array.isArray(value)) {
      acc[key] = value.map((entry) => String(entry)).join(",");
      return acc;
    }
    if (typeof value === "object") {
      acc[key] = JSON.stringify(value);
      return acc;
    }
    acc[key] = String(value);
    return acc;
  }, {});
}

function appendStateToRedirectUri(redirectUri, state) {
  const parsed = new URL(String(redirectUri || ""));
  if (state) {
    parsed.searchParams.set("state", String(state));
  }
  return parsed.toString();
}

function unwrapResponse(payload) {
  return payload && payload.response && typeof payload.response === "object"
    ? payload.response
    : payload || {};
}

function normalizeApiValue(value) {
  return String(value === undefined || value === null ? "" : value).trim();
}

function buildApiErrorObject(apiError, payload) {
  const error = new Error(`Shopee API error ${apiError.code}: ${apiError.message}`);
  error.code = apiError.code;
  error.payload = payload;
  return error;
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

function readBatchFailureDetail(entry, index) {
  if (!entry || typeof entry !== "object") {
    return null;
  }
  const failErrorValue = normalizeApiValue(entry.fail_error);
  const failMessageValue = normalizeApiValue(entry.fail_message || entry.fail_reason);
  const failError = failErrorValue && failErrorValue !== "0" ? failErrorValue : "";
  const failMessage = failMessageValue && failMessageValue !== "0" ? failMessageValue : "";
  if (!failError && !failMessage) {
    return null;
  }
  const detail =
    failError && failMessage && failError !== failMessage
      ? `${failError} (${failMessage})`
      : failError || failMessage;
  const scope = [
    entry.order_sn,
    entry.order_id,
    entry.package_number,
    entry.package_no
  ]
    .map((value) => normalizeApiValue(value))
    .find(Boolean);
  return scope ? `${scope}: ${detail}` : `result_list[${index}]: ${detail}`;
}

function isIgnorableShipOrderBatchFailureDetail(detail) {
  const normalizedDetail = String(detail || "").toLowerCase();
  return (
    normalizedDetail.includes("package_can_not_print") ||
    normalizedDetail.includes("shipping_document_should_print_first") ||
    normalizedDetail.includes("should_print_first") ||
    normalizedDetail.includes("already_shipped") ||
    normalizedDetail.includes("already been shipped") ||
    normalizedDetail.includes("document is not yet ready") ||
    normalizedDetail.includes("not yet ready for printing")
  );
}

function readApiError(payload, { apiPath = "" } = {}) {
  if (!payload || typeof payload !== "object") {
    return null;
  }
  const code = payload.error;
  const normalizedCode = normalizeApiValue(code);
  if (!normalizedCode || normalizedCode === "0") {
    return null;
  }
  const isShipOrderContext =
    apiPath &&
    (apiPath.includes("/api/v2/logistics/ship_order") || apiPath.includes("/api/v2/logistics/mass_ship_order"));
  const defaultMessage =
    payload.message ||
    payload.error_msg ||
    payload.msg ||
    "Unknown Shopee API error";
  if (normalizedCode === "common.batch_api_all_failed") {
    const batchFailures = readBatchResultList(payload)
      .map((entry, index) => readBatchFailureDetail(entry, index))
      .filter(Boolean)
      .filter((detail) => (!isShipOrderContext ? true : !isIgnorableShipOrderBatchFailureDetail(detail)));
    if (!batchFailures.length) {
      return null;
    }
    return {
      code: normalizedCode,
      message: `${defaultMessage}; ${batchFailures.join("; ")}`
    };
  }
  if (isShipOrderContext) {
    if (
      isIgnorableShipOrderBatchFailureDetail(normalizedCode) ||
      isIgnorableShipOrderBatchFailureDetail(defaultMessage)
    ) {
      return null;
    }
  }
  return {
    code: normalizedCode,
    message: defaultMessage
  };
}

function toShopIdPayloadValue(shopId) {
  const normalized = String(shopId || "").trim();
  if (!normalized) {
    return "";
  }
  const numeric = Number(normalized);
  if (Number.isFinite(numeric)) {
    return numeric;
  }
  return normalized;
}

function createShopeeClient(shop, logger) {
  if (!hasUsableValue(shop.partnerId) || !hasUsableValue(shop.partnerKey)) {
    throw new Error(`Missing Shopee partner credentials for shop ${shop.id}`);
  }
  const host = String(shop.apiHost || "https://partner.shopeemobile.com").replace(/\/+$/, "");
  const authHost = String(shop.authHost || host).replace(/\/+$/, "");
  const partnerSecret = String(shop.partnerKey || "").trim();

  function sign(path, timestamp, accessToken = "", shopId = "") {
    const base = `${shop.partnerId}${path}${timestamp}${accessToken}${shopId}`;
    return crypto.createHmac("sha256", partnerSecret).update(base).digest("hex");
  }

  function buildSignedUrl(path, { query = {}, includeAuth = true } = {}) {
    const timestamp = Math.floor(Date.now() / 1000);
    const params = {
      partner_id: String(shop.partnerId),
      timestamp
    };

    if (includeAuth) {
      if (!hasUsableValue(shop.accessToken)) {
        throw new Error(`Missing Shopee access token for shop ${shop.id}`);
      }
      if (!hasUsableValue(shop.shopId)) {
        throw new Error(`Missing Shopee shop id for shop ${shop.id}`);
      }
      params.access_token = String(shop.accessToken);
      params.shop_id = String(shop.shopId);
      params.sign = sign(path, timestamp, params.access_token, params.shop_id);
    } else {
      params.sign = sign(path, timestamp);
    }

    const normalizedQuery = normalizeQueryParams(query);
    return `${host}${path}?${querystring.stringify({
      ...params,
      ...normalizedQuery
    })}`;
  }

  async function request(path, { method = "GET", query = {}, body = null, includeAuth = true } = {}) {
    const url = buildSignedUrl(path, {
      query,
      includeAuth
    });
    const payload = await httpJson(url, {
      method,
      body: body ? JSON.stringify(body) : undefined
    });
    const apiError = readApiError(payload, { apiPath: path });
    if (apiError) {
      throw buildApiErrorObject(apiError, payload);
    }
    return payload;
  }

  async function requestBuffer(path, { method = "GET", query = {}, body = null, includeAuth = true } = {}) {
    const url = buildSignedUrl(path, {
      query,
      includeAuth
    });
    const response = await fetch(url, {
      method,
      headers: body
        ? {
            "Content-Type": "application/json"
          }
        : undefined,
      body: body ? JSON.stringify(body) : undefined
    });
    const arrayBuffer = await response.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    const contentType = String(response.headers.get("content-type") || "").toLowerCase();
    const rawText = buffer.toString("utf8").trim();
    const shouldParseJson =
      contentType.includes("json") || contentType.startsWith("text/") || rawText.startsWith("{") || rawText.startsWith("[");
    let payload = null;
    if (shouldParseJson) {
      try {
        payload = JSON.parse(rawText);
      } catch (error) {
        payload = null;
      }
    }

    if (!response.ok) {
      if (payload && typeof payload === "object") {
        const apiError = readApiError(payload, { apiPath: path }) || {
          code: `HTTP_${response.status}`,
          message: payload.message || payload.error_msg || payload.msg || `${response.status} ${response.statusText}`
        };
        throw buildApiErrorObject(apiError, payload);
      }
      const error = new Error(`HTTP ${response.status} ${response.statusText} downloading Shopee binary`);
      error.status = response.status;
      throw error;
    }

    if (payload && typeof payload === "object") {
      const apiError = readApiError(payload, { apiPath: path });
      if (apiError) {
        throw buildApiErrorObject(apiError, payload);
      }
      const error = new Error(`Shopee binary endpoint ${path} returned JSON instead of a document`);
      error.payload = payload;
      throw error;
    }

    return buffer;
  }

  function applyTokenResponse(response, { nowSec, fallbackShopId = "" } = {}) {
    if (!hasUsableValue(response.access_token)) {
      throw new Error("Shopee auth response succeeded but no access_token returned");
    }
    shop.accessToken = String(response.access_token);
    if (hasUsableValue(response.refresh_token)) {
      shop.refreshToken = String(response.refresh_token);
    }
    if (hasUsableValue(response.shop_id) || hasUsableValue(fallbackShopId)) {
      shop.shopId = String(response.shop_id || fallbackShopId);
    }
    if (response.expire_in) {
      shop.tokenExpiryEpochSec = Number(nowSec || Math.floor(Date.now() / 1000)) + Number(response.expire_in);
    }
    if (response.refresh_token_expire_in) {
      shop.refreshExpiryEpochSec =
        Number(nowSec || Math.floor(Date.now() / 1000)) + Number(response.refresh_token_expire_in);
    }
  }

  function buildAuthorizeUrl({ redirectUri, state = "", authBaseUrl } = {}) {
    const path = "/api/v2/shop/auth_partner";
    const timestamp = Math.floor(Date.now() / 1000);
    const redirectWithState = appendStateToRedirectUri(redirectUri, state);
    const baseString = `${shop.partnerId}${path}${timestamp}`;
    const signature = sign(path, timestamp);
    const params = {
      partner_id: String(shop.partnerId),
      timestamp,
      sign: signature,
      redirect: redirectWithState
    };
    const baseUrl = String(authBaseUrl || authHost).replace(/\/+$/, "");
    if (logger && typeof logger.info === "function") {
      logger.info("Built Shopee auth_partner URL", {
        shopId: shop.id,
        partnerId: String(shop.partnerId),
        partnerKeyLength: partnerSecret.length,
        apiPath: path,
        timestamp,
        baseString,
        sign: signature,
        redirect: redirectWithState
      });
    }
    return `${baseUrl}${path}?${querystring.stringify(params)}`;
  }

  async function exchangeCodeForToken({ code, shopId }) {
    const authCode = String(code || "").trim();
    if (!authCode) {
      throw new Error("Shopee code exchange requires auth code");
    }
    const resolvedShopId = String(shopId || shop.shopId || "").trim();
    if (!resolvedShopId || resolvedShopId.startsWith("__")) {
      throw new Error("Shopee code exchange requires a real shop_id");
    }
    const payload = await request("/api/v2/auth/token/get", {
      method: "POST",
      includeAuth: false,
      body: {
        code: authCode,
        shop_id: toShopIdPayloadValue(resolvedShopId),
        partner_id: Number(shop.partnerId)
      }
    });
    const response = unwrapResponse(payload);
    const nowSec = Math.floor(Date.now() / 1000);
    applyTokenResponse(response, {
      nowSec,
      fallbackShopId: resolvedShopId
    });
    logger.info("Exchanged Shopee auth code for tokens", {
      shopId: shop.id,
      shopeeShopId: shop.shopId
    });
    return response;
  }

  async function refreshAccessTokenIfNeeded() {
    const now = Math.floor(Date.now() / 1000);
    if (!hasUsableValue(shop.refreshToken)) {
      return false;
    }
    if (shop.tokenExpiryEpochSec && now + 300 < Number(shop.tokenExpiryEpochSec)) {
      return false;
    }
    if (!hasUsableValue(shop.shopId)) {
      throw new Error(`Missing Shopee shop id for token refresh: ${shop.id}`);
    }
    const payload = await request("/api/v2/auth/access_token/get", {
      method: "POST",
      includeAuth: false,
      body: {
        shop_id: toShopIdPayloadValue(shop.shopId),
        refresh_token: shop.refreshToken,
        partner_id: Number(shop.partnerId)
      }
    });
    const response = unwrapResponse(payload);
    applyTokenResponse(response, {
      nowSec: now,
      fallbackShopId: shop.shopId
    });
    logger.info("Refreshed Shopee token", { shopId: shop.id });
    return true;
  }

  async function getShipmentList({ cursor = "", pageSize = 50, status = "READY_TO_SHIP" }) {
    return request("/api/v2/order/get_shipment_list", {
      method: "GET",
      query: {
        cursor,
        page_size: pageSize,
        order_status: status
      }
    });
  }

  async function getOrderDetails({ orderSnList = [], responseOptionalFields = [] } = {}) {
    const normalizedOrderSnList = (orderSnList || [])
      .map((value) => String(value || "").trim())
      .filter(Boolean);
    if (!normalizedOrderSnList.length) {
      throw new Error("Shopee getOrderDetails requires at least one order_sn");
    }
    const normalizedOptionalFields = (responseOptionalFields || [])
      .map((value) => String(value || "").trim())
      .filter(Boolean);
    return request("/api/v2/order/get_order_detail", {
      method: "GET",
      query: {
        order_sn_list: normalizedOrderSnList,
        response_optional_fields: normalizedOptionalFields
      }
    });
  }

  async function getEscrowDetail({ orderSn } = {}) {
    return request("/api/v2/payment/get_escrow_detail", {
      method: "GET",
      query: {
        order_sn: orderSn
      }
    });
  }

  async function getShippingParameter({ orderSn, packageNumber } = {}) {
    return request("/api/v2/logistics/get_shipping_parameter", {
      method: "GET",
      query: {
        order_sn: orderSn,
        package_number: packageNumber
      }
    });
  }

  async function getShippingDocumentParameter(payload) {
    return request("/api/v2/logistics/get_shipping_document_parameter", {
      method: "POST",
      body: payload || {}
    });
  }

  async function shipOrder(payload) {
    return request("/api/v2/logistics/ship_order", {
      method: "POST",
      body: payload || {}
    });
  }

  async function massShipOrder({ packageList, pickup } = {}) {
    return request("/api/v2/logistics/mass_ship_order", {
      method: "POST",
      body: {
        package_list: packageList || [],
        pickup
      }
    });
  }

  async function createShippingDocument(payload) {
    return request("/api/v2/logistics/create_shipping_document", {
      method: "POST",
      body: payload
    });
  }

  async function getShippingDocumentResult(payload) {
    return request("/api/v2/logistics/get_shipping_document_result", {
      method: "POST",
      body: payload
    });
  }

  async function getTrackingNumber({ orderSn, packageNumber, responseOptionalFields = [] } = {}) {
    return request("/api/v2/logistics/get_tracking_number", {
      method: "GET",
      query: {
        order_sn: orderSn,
        package_number: packageNumber,
        response_optional_fields: responseOptionalFields
      }
    });
  }

  async function downloadShippingDocument(payloadOrUrl) {
    if (typeof payloadOrUrl === "string") {
      return httpBuffer(payloadOrUrl);
    }
    return requestBuffer("/api/v2/logistics/download_shipping_document", {
      method: "POST",
      body: payloadOrUrl || {}
    });
  }

  return {
    buildAuthorizeUrl,
    exchangeCodeForToken,
    refreshAccessTokenIfNeeded,
    getShipmentList,
    getOrderDetails,
    getEscrowDetail,
    getShippingParameter,
    getShippingDocumentParameter,
    shipOrder,
    massShipOrder,
    createShippingDocument,
    getShippingDocumentResult,
    getTrackingNumber,
    downloadShippingDocument
  };
}

module.exports = {
  createShopeeClient,
  isShopeePartnerKeyExpiredError
};
