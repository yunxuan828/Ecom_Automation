#!/usr/bin/env node

const fs = require("node:fs");
const path = require("node:path");

const Database = require("better-sqlite3");
const dotenv = require("dotenv");

const dbApi = require("../src/db");
const { createLogger } = require("../src/logger");
const { createShopeeClient } = require("../src/platforms/shopeeClient");

const ROOT_DIR = path.resolve(__dirname, "..");
dotenv.config({ path: path.join(ROOT_DIR, ".env") });

const SHOPS_CONFIG_PATH = path.resolve(ROOT_DIR, process.env.SHOPS_CONFIG_PATH || "./config/shops.json");
const DATABASE_PATH = path.resolve(ROOT_DIR, process.env.DATABASE_PATH || "./data/shipping-worker.db");

const ORDER_DETAIL_FIELDS = [
  "order_status",
  "logistics_status",
  "tracking_number",
  "shipping_carrier",
  "package_list",
  "item_list",
  "recipient_address",
  "pay_time",
  "update_time"
];

// Usage: node scripts/inspect-shopee-orders.js <shopId>:<orderSn> [<shopId>:<orderSn> ...]
// Read-only diagnostic: prints the live order detail for each given Shopee order.
function parseTargetOrders(argv) {
  return argv
    .map((arg) => String(arg || "").trim())
    .filter(Boolean)
    .map((arg) => {
      const separator = arg.indexOf(":");
      if (separator <= 0 || separator === arg.length - 1) {
        throw new Error(`Invalid target "${arg}". Expected <shopId>:<orderSn>`);
      }
      return { shopId: arg.slice(0, separator), orderId: arg.slice(separator + 1) };
    });
}

const TERMINAL_ORDER_STATUSES = new Set([
  "UNPAID",
  "CANCELLED",
  "IN_CANCEL",
  "SHIPPED",
  "COMPLETED",
  "TO_CONFIRM_RECEIVE",
  "TO_RETURN",
  "RETURNED"
]);

function loadShopsConfig(filePath) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Missing shops config: ${filePath}`);
  }
  const raw = fs.readFileSync(filePath, "utf8");
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new Error(`Shops config must be an array: ${filePath}`);
  }
  return parsed.map((shop) => ({
    ...shop,
    enabled: Boolean(shop.enabled)
  }));
}

function normalizeText(value) {
  return String(value === undefined || value === null ? "" : value).trim();
}

function toIsoOrEmpty(value) {
  if (value === undefined || value === null || value === "") {
    return "";
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    const msValue = value > 10_000_000_000 ? value : value * 1000;
    const parsed = new Date(msValue);
    return Number.isNaN(parsed.getTime()) ? String(value) : parsed.toISOString();
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? String(value) : parsed.toISOString();
}

function getOrderList(payload) {
  if (!payload || typeof payload !== "object") {
    return [];
  }
  const response =
    payload.response && typeof payload.response === "object" ? payload.response : payload || {};
  if (Array.isArray(response.order_list)) {
    return response.order_list;
  }
  if (Array.isArray(response.orders)) {
    return response.orders;
  }
  return [];
}

function findOrderDetail(payload, orderId) {
  return (
    getOrderList(payload).find(
      (entry) => normalizeText(entry && (entry.order_sn || entry.order_id)) === normalizeText(orderId)
    ) || null
  );
}

function getItems(orderDetail) {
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

function getTotalQty(items) {
  return (items || []).reduce((sum, item) => {
    const quantity =
      item && (item.model_quantity_purchased || item.quantity || item.item_count || item.model_quantity || 1);
    return sum + Number(quantity || 0);
  }, 0);
}

function formatPackageList(orderDetail) {
  const packageList = Array.isArray(orderDetail && orderDetail.package_list) ? orderDetail.package_list : [];
  if (!packageList.length) {
    return "[]";
  }
  return `[${packageList
    .map((pkg) => {
      const packageNumber = normalizeText(pkg && (pkg.package_number || pkg.package_id || pkg.package_sn)) || "?";
      const packageStatus = normalizeText(
        pkg && (pkg.logistics_status || pkg.package_status || pkg.status || pkg.shipping_status)
      );
      return packageStatus ? `${packageNumber}:${packageStatus}` : packageNumber;
    })
    .join(", ")}]`;
}

function getTrackingNumber(orderDetail) {
  const topLevel = normalizeText(orderDetail && orderDetail.tracking_number);
  if (topLevel) {
    return topLevel;
  }
  const packageList = Array.isArray(orderDetail && orderDetail.package_list) ? orderDetail.package_list : [];
  for (const pkg of packageList) {
    const packageTracking = normalizeText(pkg && (pkg.tracking_number || pkg.tracking_no));
    if (packageTracking) {
      return packageTracking;
    }
  }
  return "";
}

function buildOrderDebugFields(orderDetail) {
  const items = getItems(orderDetail);
  const packageList = Array.isArray(orderDetail && orderDetail.package_list) ? orderDetail.package_list : [];
  return {
    order_sn: orderDetail && orderDetail.order_sn,
    order_status: orderDetail && orderDetail.order_status,
    logistics_status: orderDetail && orderDetail.logistics_status,
    shipping_carrier: orderDetail && orderDetail.shipping_carrier,
    tracking_number: orderDetail && orderDetail.tracking_number,
    pay_time: orderDetail && orderDetail.pay_time,
    update_time: orderDetail && orderDetail.update_time,
    recipient_address:
      orderDetail && orderDetail.recipient_address
        ? {
            name: orderDetail.recipient_address.name || null,
            town: orderDetail.recipient_address.town || null,
            city: orderDetail.recipient_address.city || null,
            state: orderDetail.recipient_address.state || null,
            region: orderDetail.recipient_address.region || null,
            zipcode: orderDetail.recipient_address.zipcode || null
          }
        : null,
    package_list: packageList.map((pkg) => ({
      package_number: pkg && (pkg.package_number || pkg.package_id || pkg.package_sn || null),
      logistics_status:
        pkg && (pkg.logistics_status || pkg.package_status || pkg.status || pkg.shipping_status || null),
      tracking_number: pkg && (pkg.tracking_number || null)
    })),
    item_list: items.map((item) => ({
      item_name: item && (item.item_name || item.name || item.model_name || null),
      model_sku: item && (item.model_sku || item.item_sku || item.sku || null),
      quantity:
        item && (item.model_quantity_purchased || item.quantity || item.item_count || item.model_quantity || 1)
    }))
  };
}

function buildRawDebugPayload(payload, orderDetail, options = {}) {
  const fullOrder = Boolean(options.fullOrder);
  if (payload && typeof payload === "object") {
    const output = {};
    for (const key of ["error", "message", "request_id", "warning"]) {
      if (payload[key] !== undefined) {
        output[key] = payload[key];
      }
    }
    output.response = {
      order_list: orderDetail
        ? [fullOrder ? orderDetail : buildOrderDebugFields(orderDetail)]
        : getOrderList(payload)
            .slice(0, 1)
            .map((entry) => (fullOrder ? entry : buildOrderDebugFields(entry)))
    };
    return output;
  }
  return {
    error: "SCRIPT_ERROR",
    message: String(payload)
  };
}

function isPastPickup(logisticsStatus) {
  const normalized = normalizeText(logisticsStatus).toUpperCase();
  if (!normalized) {
    return false;
  }
  if (normalized === "LOGISTICS_NOT_START" || normalized === "LOGISTICS_REQUEST_CREATED") {
    return false;
  }
  return (
    normalized.includes("PICKUP_DONE") ||
    normalized.includes("DELIVERY") ||
    normalized.includes("RECEIVED") ||
    normalized.includes("RETURN") ||
    normalized.includes("COMPLETED")
  );
}

function getVerdict(orderDetail) {
  if (!orderDetail) {
    return {
      verdict: "UNCLEAR",
      reason: "getOrderDetails returned no matching order in response.order_list"
    };
  }

  const orderStatus = normalizeText(orderDetail.order_status).toUpperCase();
  const logisticsStatus = normalizeText(orderDetail.logistics_status).toUpperCase();
  const trackingNumber = getTrackingNumber(orderDetail);

  if (TERMINAL_ORDER_STATUSES.has(orderStatus)) {
    return {
      verdict: "DO_NOT_RESET",
      reason: `order_status is ${orderStatus}, which indicates the order is already terminal or operator-handled`
    };
  }

  if (isPastPickup(logisticsStatus)) {
    return {
      verdict: "DO_NOT_RESET",
      reason: `logistics_status is ${logisticsStatus}, which is already at or beyond pickup/delivery handling`
    };
  }

  if (
    orderStatus === "READY_TO_SHIP" &&
    (!logisticsStatus || logisticsStatus === "LOGISTICS_NOT_START") &&
    !trackingNumber
  ) {
    return {
      verdict: "SAFE_TO_RESET",
      reason: "READY_TO_SHIP with no tracking number and no logistics progress; worker should be able to ship_order normally"
    };
  }

  if (trackingNumber && logisticsStatus === "LOGISTICS_REQUEST_CREATED") {
    return {
      verdict: "PARTIALLY_SHIPPED",
      reason: "tracking_number already exists and logistics request was created; worker should skip ship_order and continue AWB flow"
    };
  }

  return {
    verdict: "UNCLEAR",
    reason: `combination not covered by safe rules (order_status=${orderStatus || "<empty>"}, logistics_status=${logisticsStatus || "<empty>"}, tracking_number=${trackingNumber ? "present" : "empty"})`
  };
}

function printField(label, value) {
  const rendered = value === undefined || value === null || value === "" ? "empty" : String(value);
  console.log(`  ${label.padEnd(18)} ${rendered}`);
}

function printJsonBlock(value) {
  const serialized = JSON.stringify(value, null, 2) || "{}";
  for (const line of serialized.split("\n")) {
    console.log(`  ${line}`);
  }
}

function printUnclearBlock({ orderId, shopId, reason, payload }) {
  console.log(`=== ${orderId} (${shopId}) ===`);
  printField("Order Status:", "");
  printField("Logistics Status:", "");
  printField("Shipping Carrier:", "");
  printField("Tracking Number:", "");
  printField("Package(s):", "[]");
  printField("Items:", "0 items, total qty 0");
  printField("Pay Time:", "");
  printField("Last Update:", "");
  console.log("");
  console.log("  -> Verdict: UNCLEAR");
  console.log(`  -> Reason: ${reason}`);
  console.log("");
  console.log("  Raw getOrderDetails response:");
  printJsonBlock(payload);
  console.log("");
}

async function inspectOrder({ client, orderId, shopId }) {
  console.log(`=== ${orderId} (${shopId}) ===`);

  try {
    const payload = await client.getOrderDetails({
      orderSnList: [orderId],
      responseOptionalFields: ORDER_DETAIL_FIELDS
    });
    const orderDetail = findOrderDetail(payload, orderId);
    const items = getItems(orderDetail);
    const verdict = getVerdict(orderDetail);
    const trackingNumber = getTrackingNumber(orderDetail);

    printField("Order Status:", orderDetail && orderDetail.order_status);
    printField("Logistics Status:", orderDetail && orderDetail.logistics_status);
    printField("Shipping Carrier:", orderDetail && orderDetail.shipping_carrier);
    printField("Tracking Number:", trackingNumber);
    printField("Package(s):", formatPackageList(orderDetail));
    printField("Items:", `${items.length} items, total qty ${getTotalQty(items)}`);
    printField("Pay Time:", toIsoOrEmpty(orderDetail && orderDetail.pay_time));
    printField("Last Update:", toIsoOrEmpty(orderDetail && orderDetail.update_time));
    console.log("");
    console.log(`  -> Verdict: ${verdict.verdict}`);
    console.log(`  -> Reason: ${verdict.reason}`);
    console.log("");
    console.log(
      verdict.verdict === "UNCLEAR"
        ? "  Raw getOrderDetails response:"
        : "  Raw getOrderDetails response (truncated):"
    );
    printJsonBlock(
      buildRawDebugPayload(payload, orderDetail, {
        fullOrder: verdict.verdict === "UNCLEAR"
      })
    );
  } catch (error) {
    const message = String(error && error.message ? error.message : error);
    printField("Order Status:", "");
    printField("Logistics Status:", "");
    printField("Shipping Carrier:", "");
    printField("Tracking Number:", "");
    printField("Package(s):", "[]");
    printField("Items:", "0 items, total qty 0");
    printField("Pay Time:", "");
    printField("Last Update:", "");
    console.log("");
    console.log("  -> Verdict: UNCLEAR");
    console.log(`  -> Reason: getOrderDetails failed: ${message}`);
    console.log("");
    console.log("  Raw getOrderDetails response:");
    printJsonBlock(
      error && error.payload
        ? error.payload
        : {
            error: error && error.code ? error.code : "SCRIPT_ERROR",
            message
          }
    );
  }

  console.log("");
}

async function main() {
  const TARGET_ORDERS = parseTargetOrders(process.argv.slice(2));
  if (!TARGET_ORDERS.length) {
    console.error("Usage: node scripts/inspect-shopee-orders.js <shopId>:<orderSn> [<shopId>:<orderSn> ...]");
    process.exitCode = 1;
    return;
  }
  const logger = createLogger("error");
  const db = new Database(DATABASE_PATH, {
    readonly: true,
    fileMustExist: true
  });
  db.pragma("query_only = 1");

  try {
    const shopsFromConfig = loadShopsConfig(SHOPS_CONFIG_PATH);
    const runtimeShops = dbApi.mergeShopsWithPersistedAuth(db, shopsFromConfig);
    const shopeeShopsById = new Map(
      runtimeShops
        .filter((shop) => String(shop && shop.platform || "").toLowerCase() === "shopee")
        .map((shop) => [String(shop.id), shop])
    );

    for (const target of TARGET_ORDERS) {
      const shop = shopeeShopsById.get(String(target.shopId));
      if (!shop) {
        printUnclearBlock({
          orderId: target.orderId,
          shopId: target.shopId,
          reason: `Shopee shop ${target.shopId} not found after merging config + persisted auth`,
          payload: {
          error: "SCRIPT_ERROR",
          message: `Shopee shop ${target.shopId} not found`
          }
        });
        continue;
      }

      try {
        const client = createShopeeClient(shop, logger);
        await inspectOrder({
          client,
          orderId: target.orderId,
          shopId: target.shopId
        });
      } catch (error) {
        printUnclearBlock({
          orderId: target.orderId,
          shopId: target.shopId,
          reason: `Failed before getOrderDetails: ${String(error && error.message ? error.message : error)}`,
          payload:
            error && error.payload
              ? error.payload
              : {
                  error: error && error.code ? error.code : "SCRIPT_ERROR",
                  message: String(error && error.message ? error.message : error)
                }
        });
      }
    }
  } finally {
    db.close();
  }
}

main().catch((error) => {
  const message = String(error && error.message ? error.message : error);
  console.error(message);
  process.exitCode = 1;
});
