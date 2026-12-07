const LAZADA_SELLER_EXPORT_FILE_PREFIX = "LazadaSellerExport";
const LAZADA_SELLER_EXPORT_FILE_NAME = `${LAZADA_SELLER_EXPORT_FILE_PREFIX}_Today.xlsx`;
const LAZADA_SELLER_EXPORT_SHEET_NAME = "sheet1";

const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function asObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function readPath(source, path) {
  if (!source || typeof source !== "object") {
    return undefined;
  }
  const segments = String(path).split(".");
  let current = source;
  for (const segment of segments) {
    if (!current || typeof current !== "object" || !(segment in current)) {
      return undefined;
    }
    current = current[segment];
  }
  return current;
}

function pickFromSources(sources, paths, { allowEmptyString = false } = {}) {
  for (const source of sources) {
    if (!source || typeof source !== "object") {
      continue;
    }
    for (const path of paths) {
      const value = readPath(source, path);
      if (value === undefined || value === null) {
        continue;
      }
      if (!allowEmptyString && typeof value === "string" && value.trim() === "") {
        continue;
      }
      return value;
    }
  }
  return null;
}

function pad2(value) {
  return String(value).padStart(2, "0");
}

function formatDate(date) {
  return `${pad2(date.getDate())} ${MONTH_NAMES[date.getMonth()]} ${date.getFullYear()} ${pad2(
    date.getHours()
  )}:${pad2(date.getMinutes())}`;
}

function parseDateValue(value) {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    if (value > 10_000_000_000) {
      return new Date(value);
    }
    if (value > 1_000_000_000) {
      return new Date(value * 1000);
    }
    return null;
  }
  if (typeof value !== "string") {
    return null;
  }
  const text = value.trim();
  if (!text) {
    return null;
  }

  const compactTimestampMatch = text.match(/^(\d{10}|\d{13})$/);
  if (compactTimestampMatch) {
    const numeric = Number(text);
    if (text.length === 13) {
      return new Date(numeric);
    }
    return new Date(numeric * 1000);
  }

  const localDateTimeMatch = text.match(
    /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?$/
  );
  if (localDateTimeMatch) {
    const [, y, m, d, hh = "00", mm = "00", ss = "00"] = localDateTimeMatch;
    return new Date(
      Number(y),
      Number(m) - 1,
      Number(d),
      Number(hh),
      Number(mm),
      Number(ss),
      0
    );
  }

  const parsed = new Date(text);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function formatSellerDateTime(value) {
  if (value === undefined || value === null) {
    return "";
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) {
      return "";
    }
    if (/^\d{1,2}\s+[A-Za-z]{3}\s+\d{4}\s+\d{2}:\d{2}$/.test(trimmed)) {
      return trimmed;
    }
  }
  const parsed = parseDateValue(value);
  if (!parsed) {
    return String(value);
  }
  return formatDate(parsed);
}

function toYesNo(value, { defaultValue = "" } = {}) {
  if (value === undefined || value === null || value === "") {
    return defaultValue;
  }
  if (typeof value === "boolean") {
    return value ? "Yes" : "No";
  }
  if (typeof value === "number") {
    return value === 1 ? "Yes" : value === 0 ? "No" : defaultValue;
  }
  const normalized = String(value).trim().toLowerCase();
  if (["1", "true", "yes", "y"].includes(normalized)) {
    return "Yes";
  }
  if (["0", "false", "no", "n"].includes(normalized)) {
    return "No";
  }
  return String(value);
}

function toBooleanOrEmpty(value) {
  if (value === undefined || value === null || value === "") {
    return "";
  }
  if (typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    if (value === 1) {
      return true;
    }
    if (value === 0) {
      return false;
    }
    return "";
  }
  const normalized = String(value).trim().toLowerCase();
  if (["1", "true", "yes", "y"].includes(normalized)) {
    return true;
  }
  if (["0", "false", "no", "n"].includes(normalized)) {
    return false;
  }
  return "";
}

function toNumberOrEmpty(value) {
  if (value === undefined || value === null || value === "") {
    return "";
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : "";
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) {
      return "";
    }
    if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
      return Number(trimmed);
    }
    return value;
  }
  return value;
}

function formatNegativeMoneyText(value) {
  if (value === undefined || value === null || value === "") {
    return "0.00";
  }

  let numeric = value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) {
      return "0.00";
    }
    if (!/^-?\d+(\.\d+)?$/.test(trimmed)) {
      return "0.00";
    }
    numeric = Number(trimmed);
  }

  if (typeof numeric !== "number" || !Number.isFinite(numeric) || numeric === 0) {
    return "0.00";
  }

  return (-Math.abs(numeric)).toFixed(2);
}

function normalizeGuarantee(value) {
  if (value === undefined || value === null || value === "") {
    return "non-Guarantee";
  }
  if (typeof value === "boolean") {
    return value ? "Guarantee" : "non-Guarantee";
  }
  const text = String(value).trim();
  if (!text) {
    return "non-Guarantee";
  }
  const normalized = text.toLowerCase();
  if (normalized.includes("non")) {
    return "non-Guarantee";
  }
  if (normalized.includes("guarantee")) {
    return "Guarantee";
  }
  return text;
}

function joinName(firstName, lastName) {
  const parts = [];
  const first = firstName === undefined || firstName === null ? "" : String(firstName).trim();
  const last = lastName === undefined || lastName === null ? "" : String(lastName).trim();
  if (first) {
    parts.push(first);
  }
  if (last) {
    parts.push(last);
  }
  return parts.join(" ");
}

function resolveAddress(order, kind) {
  const candidate = pickFromSources(
    [order],
    [`address_${kind}`, `${kind}_address`, `${kind}Address`, kind]
  );
  return asObject(candidate);
}

function resolveAddressName(address) {
  const explicit = pickFromSources([address], ["name", "full_name", "fullName", "contact_name", "contactName"]);
  if (explicit !== null) {
    return explicit;
  }
  return joinName(
    pickFromSources([address], ["first_name", "firstName"], { allowEmptyString: true }),
    pickFromSources([address], ["last_name", "lastName"], { allowEmptyString: true })
  );
}

function normalizeCellValue(value, { asText = false } = {}) {
  if (value === undefined || value === null) {
    return "";
  }
  if (asText) {
    return String(value);
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : "";
  }
  if (typeof value === "boolean" || typeof value === "string") {
    return value;
  }
  return JSON.stringify(value);
}

function createContext(discovery, item) {
  const order = asObject(discovery.rawOrder);
  const shippingAddress = resolveAddress(order, "shipping");
  const billingAddress = resolveAddress(order, "billing");
  return {
    discovery,
    order,
    item: asObject(item),
    shippingAddress,
    billingAddress
  };
}

function pickShipping(ctx, paths) {
  return pickFromSources([ctx.shippingAddress, ctx.order], paths);
}

function pickBilling(ctx, paths) {
  return pickFromSources([ctx.billingAddress, ctx.order], paths);
}

function pickOrderItemFallback(ctx, paths) {
  return pickFromSources([ctx.item, ctx.order, ctx.discovery], paths);
}

const LAZADA_SELLER_EXPORT_COLUMN_SPECS = Object.freeze([
  {
    key: "orderItemId",
    bucket: "direct",
    cellType: "text",
    resolve: (ctx) => pickOrderItemFallback(ctx, ["order_item_id", "orderItemId", "id"])
  },
  {
    key: "orderType",
    bucket: "direct",
    resolve: (ctx) => pickOrderItemFallback(ctx, ["order_type", "orderType", "type"])
  },
  {
    key: "Guarantee",
    bucket: "derived",
    resolve: (ctx) =>
      normalizeGuarantee(
        pickOrderItemFallback(ctx, ["guarantee", "is_guarantee", "isGuarantee", "guarantee_type", "guaranteeType"])
      )
  },
  {
    key: "deliveryType",
    bucket: "direct",
    resolve: (ctx) => pickOrderItemFallback(ctx, ["delivery_type", "deliveryType"])
  },
  {
    key: "lazadaId",
    bucket: "direct",
    cellType: "text",
    resolve: (ctx) =>
      pickOrderItemFallback(ctx, ["lazada_id", "lazadaId", "order_item_id", "orderItemId", "item_id", "itemId"])
  },
  {
    key: "sellerSku",
    bucket: "direct",
    resolve: (ctx) => pickFromSources([ctx.item], ["sku", "seller_sku", "sellerSku", "shop_sku"])
  },
  {
    key: "lazadaSku",
    bucket: "direct",
    resolve: (ctx) =>
      pickFromSources([ctx.item], ["shop_sku", "lazada_sku", "lazadaSku", "item_sku", "itemSku", "sku"])
  },
  {
    key: "wareHouse",
    bucket: "gap",
    resolve: (ctx) => pickOrderItemFallback(ctx, ["warehouse", "warehouse_code", "warehouseCode", "wareHouse", "ware_house"])
  },
  {
    key: "createTime",
    bucket: "derived",
    resolve: (ctx) =>
      formatSellerDateTime(
        pickFromSources([ctx.order], ["created_at", "created_time", "create_time", "createdAt", "createTime"])
      )
  },
  {
    key: "updateTime",
    bucket: "derived",
    resolve: (ctx) =>
      formatSellerDateTime(
        pickFromSources([ctx.order], ["updated_at", "update_time", "updated_time", "updatedAt", "updateTime"])
      )
  },
  {
    key: "rtsSla",
    bucket: "gap",
    resolve: (ctx) =>
      formatSellerDateTime(
        pickOrderItemFallback(ctx, ["rts_sla", "rtsSla", "ready_to_ship_sla", "readyToShipSla"])
      )
  },
  {
    key: "ttsSla",
    bucket: "gap",
    resolve: (ctx) =>
      formatSellerDateTime(
        pickOrderItemFallback(ctx, ["tts_sla", "ttsSla", "time_to_ship_sla", "timeToShipSla"])
      )
  },
  {
    key: "orderNumber",
    bucket: "direct",
    cellType: "text",
    resolve: (ctx) => pickFromSources([ctx.order], ["order_number", "orderNumber", "order_id", "orderId"])
  },
  {
    key: "invoiceRequired",
    bucket: "derived",
    resolve: (ctx) =>
      toYesNo(
        pickFromSources([ctx.order], ["invoice_required", "invoiceRequired", "invoice_requested", "invoiceRequested"]),
        { defaultValue: "No" }
      )
  },
  {
    key: "invoiceNumber",
    bucket: "direct",
    resolve: (ctx) => pickFromSources([ctx.order], ["invoice_number", "invoiceNumber"])
  },
  {
    key: "deliveredDate",
    bucket: "derived",
    resolve: (ctx) =>
      formatSellerDateTime(
        pickFromSources([ctx.item, ctx.order], ["delivered_date", "deliveredDate", "delivered_at", "deliveredAt"])
      )
  },
  {
    key: "customerName",
    bucket: "derived",
    resolve: (ctx) => {
      const explicit = pickFromSources([ctx.order], ["customer_name", "customerName"]);
      if (explicit !== null) {
        return explicit;
      }
      return joinName(
        pickFromSources([ctx.order], ["customer_first_name", "customerFirstName"], { allowEmptyString: true }),
        pickFromSources([ctx.order], ["customer_last_name", "customerLastName"], { allowEmptyString: true })
      );
    }
  },
  {
    key: "customerEmail",
    bucket: "direct",
    resolve: (ctx) => pickFromSources([ctx.order], ["customer_email", "customerEmail", "email"])
  },
  {
    key: "nationalRegistrationNumber",
    bucket: "gap",
    resolve: (ctx) =>
      pickOrderItemFallback(ctx, ["national_registration_number", "nationalRegistrationNumber", "registration_number"])
  },
  {
    key: "shippingName",
    bucket: "derived",
    resolve: (ctx) => {
      const explicit = pickShipping(ctx, ["shipping_name", "shippingName"]);
      if (explicit !== null) {
        return explicit;
      }
      return resolveAddressName(ctx.shippingAddress);
    }
  },
  {
    key: "shippingAddress",
    bucket: "direct",
    resolve: (ctx) => pickShipping(ctx, ["address1", "address_1", "line1", "street", "address", "shipping_address"])
  },
  {
    key: "shippingAddress2",
    bucket: "direct",
    resolve: (ctx) => pickShipping(ctx, ["address2", "address_2", "line2", "shipping_address2"])
  },
  {
    key: "shippingAddress3",
    bucket: "direct",
    resolve: (ctx) =>
      pickShipping(ctx, ["address3", "address_3", "line3", "district", "sub_district", "shipping_address3"])
  },
  {
    key: "shippingAddress4",
    bucket: "direct",
    resolve: (ctx) => pickShipping(ctx, ["address4", "address_4", "line4", "state", "shipping_address4"])
  },
  {
    key: "shippingAddress5",
    bucket: "direct",
    resolve: (ctx) => pickShipping(ctx, ["address5", "address_5", "line5", "shipping_address5"])
  },
  {
    key: "shippingPhone",
    bucket: "direct",
    resolve: (ctx) => pickShipping(ctx, ["phone", "phone_number", "mobile", "shipping_phone"])
  },
  {
    key: "shippingPhone2",
    bucket: "gap",
    resolve: (ctx) => pickShipping(ctx, ["phone2", "phone_2", "alt_phone", "shipping_phone2"])
  },
  {
    key: "shippingCity",
    bucket: "direct",
    resolve: (ctx) => pickShipping(ctx, ["city", "town", "shipping_city"])
  },
  {
    key: "shippingPostCode",
    bucket: "direct",
    resolve: (ctx) =>
      toNumberOrEmpty(pickShipping(ctx, ["post_code", "postcode", "postal_code", "zip", "zipcode", "shipping_postcode"]))
  },
  {
    key: "shippingCountry",
    bucket: "direct",
    resolve: (ctx) => pickShipping(ctx, ["country", "country_name", "shipping_country"])
  },
  {
    key: "shippingRegion",
    bucket: "direct",
    resolve: (ctx) => pickShipping(ctx, ["region", "state", "province", "shipping_region"])
  },
  {
    key: "billingName",
    bucket: "derived",
    resolve: (ctx) => {
      const explicit = pickBilling(ctx, ["billing_name", "billingName"]);
      if (explicit !== null) {
        return explicit;
      }
      return resolveAddressName(ctx.billingAddress);
    }
  },
  {
    key: "billingAddr",
    bucket: "direct",
    resolve: (ctx) => pickBilling(ctx, ["address1", "address_1", "line1", "street", "address", "billing_address"])
  },
  {
    key: "billingAddr2",
    bucket: "direct",
    resolve: (ctx) => pickBilling(ctx, ["address2", "address_2", "line2", "billing_address2"])
  },
  {
    key: "billingAddr3",
    bucket: "direct",
    resolve: (ctx) => pickBilling(ctx, ["address3", "address_3", "line3", "district", "billing_address3"])
  },
  {
    key: "billingAddr4",
    bucket: "direct",
    resolve: (ctx) => pickBilling(ctx, ["address4", "address_4", "line4", "state", "billing_address4"])
  },
  {
    key: "billingAddr5",
    bucket: "direct",
    resolve: (ctx) => pickBilling(ctx, ["address5", "address_5", "line5", "billing_address5"])
  },
  {
    key: "billingPhone",
    bucket: "direct",
    resolve: (ctx) => pickBilling(ctx, ["phone", "phone_number", "mobile", "billing_phone"])
  },
  {
    key: "billingPhone2",
    bucket: "gap",
    resolve: (ctx) => pickBilling(ctx, ["phone2", "phone_2", "alt_phone", "billing_phone2"])
  },
  {
    key: "billingCity",
    bucket: "direct",
    resolve: (ctx) => pickBilling(ctx, ["city", "town", "billing_city"])
  },
  {
    key: "billingPostCode",
    bucket: "direct",
    resolve: (ctx) => pickBilling(ctx, ["post_code", "postcode", "postal_code", "zip", "zipcode", "billing_postcode"])
  },
  {
    key: "billingCountry",
    bucket: "direct",
    resolve: (ctx) => pickBilling(ctx, ["country", "country_name", "billing_country"])
  },
  {
    key: "taxCode",
    bucket: "gap",
    resolve: (ctx) => pickFromSources([ctx.order], ["tax_code", "taxCode"])
  },
  {
    key: "branchNumber",
    bucket: "gap",
    resolve: (ctx) => pickFromSources([ctx.order], ["branch_number", "branchNumber"])
  },
  {
    key: "taxInvoiceRequested",
    bucket: "derived",
    resolve: (ctx) =>
      toBooleanOrEmpty(
        pickFromSources([ctx.order], ["tax_invoice_requested", "taxInvoiceRequested", "invoice_requested", "invoiceRequested"])
      )
  },
  {
    key: "payMethod",
    bucket: "direct",
    resolve: (ctx) =>
      pickFromSources([ctx.order], ["payment_method", "paymentMethod", "pay_method", "payMethod", "payment_method_name"])
  },
  {
    key: "paidPrice",
    bucket: "direct",
    resolve: (ctx) =>
      toNumberOrEmpty(
        pickFromSources([ctx.item, ctx.order], ["paid_price", "paidPrice", "item_paid_price", "itemPaidPrice"])
      )
  },
  {
    key: "unitPrice",
    bucket: "direct",
    resolve: (ctx) =>
      toNumberOrEmpty(
        pickFromSources([ctx.item], ["unit_price", "unitPrice", "item_price", "itemPrice", "price", "original_price"])
      )
  },
  {
    key: "sellerDiscountTotal",
    bucket: "direct",
    resolve: (ctx) => formatNegativeMoneyText(pickFromSources([ctx.item], ["voucher_seller"]))
  },
  {
    key: "shippingFee",
    bucket: "direct",
    resolve: (ctx) =>
      toNumberOrEmpty(
        pickFromSources([ctx.item, ctx.order], ["shipping_fee", "shippingFee", "shipping_amount", "shippingAmount"])
      )
  },
  {
    key: "walletCredit",
    bucket: "gap",
    resolve: (ctx) => toNumberOrEmpty(pickFromSources([ctx.item, ctx.order], ["wallet_credit", "walletCredit"]))
  },
  {
    key: "itemName",
    bucket: "direct",
    resolve: (ctx) => pickFromSources([ctx.item], ["name", "item_name", "itemName", "product_name", "productName"])
  },
  {
    key: "variation",
    bucket: "direct",
    resolve: (ctx) => pickFromSources([ctx.item], ["variation", "variation_name", "variationName", "variation_detail"])
  },
  {
    key: "cdShippingProvider",
    bucket: "gap",
    resolve: (ctx) => pickFromSources([ctx.item], ["cd_shipping_provider", "cdShippingProvider"])
  },
  {
    key: "shippingProvider",
    bucket: "direct",
    resolve: (ctx) =>
      pickOrderItemFallback(ctx, ["shipment_provider", "shipping_provider", "shippingProvider", "courier"])
  },
  {
    key: "shipmentTypeName",
    bucket: "gap",
    resolve: (ctx) =>
      pickOrderItemFallback(ctx, ["shipment_type_name", "shipmentTypeName", "shipment_type", "shipmentType"])
  },
  {
    key: "shippingProviderType",
    bucket: "gap",
    resolve: (ctx) => pickOrderItemFallback(ctx, ["shipping_provider_type", "shippingProviderType"])
  },
  {
    key: "cdTrackingCode",
    bucket: "gap",
    resolve: (ctx) => pickFromSources([ctx.item], ["cd_tracking_code", "cdTrackingCode"])
  },
  {
    key: "trackingCode",
    bucket: "direct",
    resolve: (ctx) => pickOrderItemFallback(ctx, ["tracking_code", "tracking_number", "trackingCode", "trackingNumber"])
  },
  {
    key: "trackingUrl",
    bucket: "direct",
    resolve: (ctx) => pickFromSources([ctx.item], ["tracking_url", "trackingUrl", "tracking_link", "trackingLink"])
  },
  {
    key: "shippingProviderFM",
    bucket: "gap",
    resolve: (ctx) => pickOrderItemFallback(ctx, ["shipping_provider_fm", "shippingProviderFM"])
  },
  {
    key: "trackingCodeFM",
    bucket: "gap",
    resolve: (ctx) => pickOrderItemFallback(ctx, ["tracking_code_fm", "trackingCodeFM"])
  },
  {
    key: "trackingUrlFM",
    bucket: "gap",
    resolve: (ctx) => pickOrderItemFallback(ctx, ["tracking_url_fm", "trackingUrlFM"])
  },
  {
    key: "promisedShippingTime",
    bucket: "gap",
    resolve: (ctx) =>
      formatSellerDateTime(
        pickOrderItemFallback(ctx, ["promised_shipping_time", "promisedShippingTime", "promised_ship_time"])
      )
  },
  {
    key: "premium",
    bucket: "derived",
    resolve: (ctx) => toYesNo(pickOrderItemFallback(ctx, ["premium", "is_premium", "isPremium"]), { defaultValue: "No" })
  },
  {
    key: "status",
    bucket: "direct",
    resolve: (ctx) => pickOrderItemFallback(ctx, ["status", "order_status", "item_status", "marketplaceStatusBefore"])
  },
  {
    key: "buyerFailedDeliveryReturnInitiator",
    bucket: "gap",
    resolve: (ctx) =>
      pickOrderItemFallback(ctx, [
        "buyer_failed_delivery_return_initiator",
        "buyerFailedDeliveryReturnInitiator"
      ])
  },
  {
    key: "buyerFailedDeliveryReason",
    bucket: "gap",
    resolve: (ctx) =>
      pickOrderItemFallback(ctx, ["buyer_failed_delivery_reason", "buyerFailedDeliveryReason"])
  },
  {
    key: "buyerFailedDeliveryDetail",
    bucket: "gap",
    resolve: (ctx) =>
      pickOrderItemFallback(ctx, ["buyer_failed_delivery_detail", "buyerFailedDeliveryDetail"])
  },
  {
    key: "buyerFailedDeliveryUserName",
    bucket: "gap",
    resolve: (ctx) =>
      pickOrderItemFallback(ctx, ["buyer_failed_delivery_user_name", "buyerFailedDeliveryUserName"])
  },
  {
    key: "bundleId",
    bucket: "gap",
    resolve: (ctx) => pickFromSources([ctx.item], ["bundle_id", "bundleId"])
  },
  {
    key: "bundleDiscount",
    bucket: "gap",
    resolve: (ctx) => toNumberOrEmpty(pickFromSources([ctx.item], ["bundle_discount", "bundleDiscount"]))
  },
  {
    key: "refundAmount",
    bucket: "gap",
    resolve: (ctx) => toNumberOrEmpty(pickOrderItemFallback(ctx, ["refund_amount", "refundAmount"]))
  }
]);

const LAZADA_SELLER_EXPORT_HEADERS = Object.freeze(
  LAZADA_SELLER_EXPORT_COLUMN_SPECS.map((column) => column.key)
);
const LAZADA_SELLER_EXPORT_TEXT_COLUMN_KEYS = Object.freeze(
  LAZADA_SELLER_EXPORT_COLUMN_SPECS.filter((column) => column.cellType === "text").map((column) => column.key)
);

function flattenLazadaSellerExportRows(discoveries) {
  const rows = [];
  const normalizedDiscoveries = Array.isArray(discoveries) ? discoveries : [];
  for (const discovery of normalizedDiscoveries) {
    if (!discovery || typeof discovery !== "object") {
      continue;
    }
    if (discovery.platform && String(discovery.platform).toLowerCase() !== "lazada") {
      continue;
    }

    const packageItems =
      Array.isArray(discovery.rawPackageItems) && discovery.rawPackageItems.length
        ? discovery.rawPackageItems
        : [discovery.rawPackageItems || {}];
    for (const item of packageItems) {
      const ctx = createContext(discovery, item);
      const row = {};
      for (const column of LAZADA_SELLER_EXPORT_COLUMN_SPECS) {
        row[column.key] = normalizeCellValue(column.resolve(ctx), {
          asText: column.cellType === "text"
        });
      }
      rows.push(row);
    }
  }
  return rows;
}

module.exports = {
  LAZADA_SELLER_EXPORT_FILE_PREFIX,
  LAZADA_SELLER_EXPORT_FILE_NAME,
  LAZADA_SELLER_EXPORT_SHEET_NAME,
  LAZADA_SELLER_EXPORT_HEADERS,
  LAZADA_SELLER_EXPORT_TEXT_COLUMN_KEYS,
  LAZADA_SELLER_EXPORT_COLUMN_SPECS,
  flattenLazadaSellerExportRows,
  formatSellerDateTime
};
