const crypto = require("node:crypto");
const querystring = require("node:querystring");

const { httpJson, httpBuffer } = require("../utils/http");

function compactParams(params) {
  return Object.entries(params).reduce((acc, [key, value]) => {
    if (value === undefined || value === null || value === "") {
      return acc;
    }
    acc[key] = value;
    return acc;
  }, {});
}

function normalizeParamValue(value) {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  if (Array.isArray(value) || (typeof value === "object" && value !== null)) {
    return JSON.stringify(value);
  }
  return String(value);
}

function normalizeParams(params) {
  return compactParams(
    Object.entries(params || {}).reduce((acc, [key, value]) => {
      acc[key] = normalizeParamValue(value);
      return acc;
    }, {})
  );
}

function createLazadaClient(shop, logger) {
  if (!shop.appKey || !shop.appSecret) {
    throw new Error(`Missing Lazada app credentials for shop ${shop.id}`);
  }
  const host = shop.apiHost || "https://api.lazada.com.my";
  const authHost = shop.authHost || "https://auth.lazada.com";

  function sign(path, params) {
    const sortedKeys = Object.keys(params).sort();
    let concat = path;
    for (const key of sortedKeys) {
      concat += `${key}${params[key]}`;
    }
    return crypto
      .createHmac("sha256", String(shop.appSecret))
      .update(concat)
      .digest("hex")
      .toUpperCase();
  }

  async function request(path, { method = "GET", query = {}, body = null, includeAccessToken = true } = {}) {
    const timestamp = Date.now().toString();
    const businessParams = normalizeParams({
      ...query,
      ...(method === "POST" && body && typeof body === "object" ? body : {})
    });
    const params = compactParams({
      app_key: String(shop.appKey),
      sign_method: "sha256",
      timestamp,
      ...businessParams
    });

    if (includeAccessToken) {
      if (!shop.accessToken) {
        throw new Error(`Missing Lazada access token for shop ${shop.id}`);
      }
      params.access_token = String(shop.accessToken);
    }

    const signature = sign(path, params);
    const sortedEntries = (source) =>
      Object.keys(source)
        .sort()
        .reduce((acc, key) => {
          acc[key] = source[key];
          return acc;
        }, {});

    let url;
    let requestOptions;
    if (method === "POST") {
      // Mirror the official LazopClient: system params + sign in the URL, business params
      // form-encoded in the body. A JSON body made the gateway re-serialize object params
      // (e.g. packReq) differently from what was signed -> IncompleteSignature.
      const systemParams = {};
      const bodyParams = {};
      for (const [key, value] of Object.entries(params)) {
        (key in businessParams ? bodyParams : systemParams)[key] = value;
      }
      url = `${host}/rest${path}?${querystring.stringify(sortedEntries(systemParams))}&sign=${signature}`;
      requestOptions = {
        method,
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: querystring.stringify(sortedEntries(bodyParams))
      };
    } else {
      url = `${host}/rest${path}?${querystring.stringify(sortedEntries(params))}&sign=${signature}`;
      requestOptions = { method };
    }

    const payload = await httpJson(url, requestOptions);

    const code = payload && payload.code !== undefined ? String(payload.code) : "0";
    if (code !== "0") {
      const message = payload.message || payload.msg || "Unknown Lazada error";
      const error = new Error(`Lazada API error ${code}: ${message}`);
      error.code = code;
      error.payload = payload;
      throw error;
    }
    return payload;
  }

  function applyTokenResponse(response, { nowSec = Math.floor(Date.now() / 1000) } = {}) {
    if (!response.access_token) {
      throw new Error("Lazada auth response succeeded but no access_token returned");
    }
    shop.accessToken = response.access_token;
    if (response.refresh_token) {
      shop.refreshToken = response.refresh_token;
    }
    if (response.expires_in) {
      shop.tokenExpiryEpochSec = nowSec + Number(response.expires_in);
    }
    if (response.refresh_expires_in) {
      shop.refreshExpiryEpochSec = nowSec + Number(response.refresh_expires_in);
    }
  }

  async function refreshAccessTokenIfNeeded() {
    const nowSec = Math.floor(Date.now() / 1000);
    if (!shop.refreshToken) {
      return false;
    }
    if (shop.tokenExpiryEpochSec && nowSec + 300 < Number(shop.tokenExpiryEpochSec)) {
      return false;
    }

    const response = await request("/auth/token/refresh", {
      method: "GET",
      query: {
        refresh_token: shop.refreshToken
      },
      includeAccessToken: false
    });

    if (!response.access_token) {
      throw new Error("Lazada token refresh succeeded but no access_token returned");
    }
    applyTokenResponse(response, { nowSec });
    logger.info("Refreshed Lazada token", { shopId: shop.id });
    return true;
  }

  function buildAuthorizeUrl({ redirectUri, state, forceAuth = true, authorizeHost } = {}) {
    if (!redirectUri) {
      throw new Error("Lazada authorize URL requires redirectUri");
    }
    const baseUrl = String(authorizeHost || authHost).replace(/\/+$/, "");
    const query = compactParams({
      response_type: "code",
      force_auth: forceAuth ? "true" : "false",
      redirect_uri: String(redirectUri),
      client_id: String(shop.appKey),
      state: state ? String(state) : undefined
    });
    return `${baseUrl}/oauth/authorize?${querystring.stringify(query)}`;
  }

  async function exchangeCodeForToken({ code }) {
    const authCode = String(code || "").trim();
    if (!authCode) {
      throw new Error("Lazada code exchange requires auth code");
    }
    const response = await request("/auth/token/create", {
      method: "GET",
      query: {
        code: authCode
      },
      includeAccessToken: false
    });
    applyTokenResponse(response, { nowSec: Math.floor(Date.now() / 1000) });
    logger.info("Exchanged Lazada auth code for tokens", { shopId: shop.id });
    return response;
  }

  async function getOrders({ status, createdAfter, limit = 50, offset = 0 }) {
    const response = await request("/orders/get", {
      method: "GET",
      query: {
        status,
        created_after: createdAfter,
        limit: String(limit),
        offset: String(offset)
      }
    });
    return response.data && Array.isArray(response.data.orders) ? response.data.orders : [];
  }

  async function getOrderItems(orderId) {
    const response = await request("/order/items/get", {
      method: "GET",
      query: {
        order_id: String(orderId)
      }
    });
    return Array.isArray(response.data) ? response.data : [];
  }

  // New Fulfillment API. The old /order/pack, /order/rts and /shipment/providers/get were
  // announced offline (Lazada announcement docId=1720); field definitions follow
  // "New Fulfillment API Details" (docId=120984).
  async function getShipmentProviders({ orderId, orderItemIds }) {
    const payload = await request("/order/shipment/providers/get", {
      method: "GET",
      query: {
        getShipmentProvidersReq: {
          orders: [
            {
              order_id: String(orderId),
              order_item_ids: (orderItemIds || []).map((v) => String(v))
            }
          ]
        }
      }
    });
    return readFulfillmentResult(payload, "/order/shipment/providers/get");
  }

  async function fulfillPack({ orderId, orderItemIds, shippingAllocateType, shipmentProviderCode }) {
    const packReq = {
      pack_order_list: [
        {
          order_id: String(orderId),
          order_item_list: (orderItemIds || []).map((v) => String(v))
        }
      ],
      delivery_type: "dropship"
    };
    if (shippingAllocateType) {
      packReq.shipping_allocate_type = String(shippingAllocateType);
    }
    if (shipmentProviderCode) {
      packReq.shipment_provider_code = String(shipmentProviderCode);
    }
    const payload = await request("/order/fulfill/pack", {
      method: "POST",
      body: { packReq }
    });
    return readFulfillmentResult(payload, "/order/fulfill/pack");
  }

  async function packageReadyToShip({ packageIds }) {
    const payload = await request("/order/package/rts", {
      method: "POST",
      body: {
        readyToShipReq: {
          packages: (packageIds || []).map((id) => ({ package_id: String(id) }))
        }
      }
    });
    return readFulfillmentResult(payload, "/order/package/rts");
  }

  async function getPackageDocumentByPackageId({ packageId, docType = "PDF", orderItemIds = [] }) {
    if (!packageId) {
      throw new Error("Missing Lazada package_id for package document request");
    }
    return getPackageDocumentByPackages({
      docType,
      packages: [
        {
          package_id: String(packageId),
          order_item_ids: orderItemIds
        }
      ]
    });
  }

  function normalizePackageEntry(entry) {
    if (!entry || !entry.package_id) {
      return null;
    }
    const normalized = {
      package_id: String(entry.package_id)
    };
    if (Array.isArray(entry.order_item_ids) && entry.order_item_ids.length) {
      normalized.order_item_ids = entry.order_item_ids.map((value) => Number(value));
    }
    return normalized;
  }

  async function getPackageDocumentByPackages({ packages = [], docType = "PDF" }) {
    const normalizedPackages = (packages || [])
      .map((entry) => normalizePackageEntry(entry))
      .filter(Boolean);
    if (!normalizedPackages.length) {
      throw new Error("Missing Lazada packages for package document request");
    }
    return request("/order/package/document/get", {
      method: "GET",
      query: {
        getDocumentReq: {
          doc_type: String(docType || "PDF").toUpperCase(),
          packages: normalizedPackages
        }
      }
    });
  }

  async function downloadDocument(url) {
    return httpBuffer(url);
  }

  return {
    refreshAccessTokenIfNeeded,
    buildAuthorizeUrl,
    exchangeCodeForToken,
    getOrders,
    getOrderItems,
    getShipmentProviders,
    fulfillPack,
    packageReadyToShip,
    getPackageDocumentByPackageId,
    getPackageDocumentByPackages,
    downloadDocument
  };
}

// Documented "system is busy / pls try later" codes of the new fulfillment API
// (SYSTEM_ERROR, RPC_ERROR, GET_LOCK_FAILED). Code 6 is also the order-query rate limit (E1009).
const LAZADA_TRANSIENT_FULFILLMENT_CODES = new Set(["6", "40011", "700024"]);

function isTransientLazadaCode(code) {
  return LAZADA_TRANSIENT_FULFILLMENT_CODES.has(String(code ?? "").trim());
}

// Fulfillment APIs answer with outer code "0" and put the business outcome in `result`.
function readFulfillmentResult(payload, apiPath) {
  const result = payload && payload.result;
  if (!result || typeof result !== "object") {
    const error = new Error(`Lazada ${apiPath} returned no result object`);
    error.payload = payload;
    throw error;
  }
  const success = result.success === true || String(result.success).toLowerCase() === "true";
  if (!success) {
    const code = String(result.error_code ?? result.errorCode ?? "unknown");
    const message = result.error_msg || result.errorMsg || "Unknown Lazada fulfillment error";
    const error = new Error(`Lazada fulfillment error ${code} on ${apiPath}: ${message}`);
    error.code = code;
    error.payload = payload;
    if (isTransientLazadaCode(code)) {
      error.retryable = true;
    }
    throw error;
  }
  return result.data && typeof result.data === "object" ? result.data : {};
}

// Per-item/per-package outcome: item_err_code "0" = success, anything else = failure.
function assertFulfillmentEntriesOk(entries, { apiPath, idField }) {
  const failed = (entries || []).filter(
    (entry) => String(entry?.item_err_code ?? entry?.itemErrCode ?? "0") !== "0"
  );
  if (!failed.length) {
    return;
  }
  const detail = failed
    .map((entry) => `${entry?.[idField] ?? "?"}: ${entry?.item_err_code ?? entry?.itemErrCode} ${entry?.msg || ""}`.trim())
    .join("; ");
  const error = new Error(`Lazada ${apiPath} item failure: ${detail}`);
  error.code = String(failed[0]?.item_err_code ?? failed[0]?.itemErrCode);
  error.payload = entries;
  if (
    failed.every(
      (entry) =>
        String(entry?.retry).toLowerCase() === "true" ||
        isTransientLazadaCode(entry?.item_err_code ?? entry?.itemErrCode)
    )
  ) {
    error.retryable = true;
  }
  throw error;
}

module.exports = {
  createLazadaClient,
  isTransientLazadaCode,
  readFulfillmentResult,
  assertFulfillmentEntriesOk
};
