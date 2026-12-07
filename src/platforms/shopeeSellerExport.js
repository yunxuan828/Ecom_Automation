const SHOPEE_SELLER_EXPORT_FILE_PREFIX = "ShopeeSellerExport";
const SHOPEE_SELLER_EXPORT_SHEET_NAME = "orders";
const SHOPEE_TIME_ZONE = "Asia/Kuala_Lumpur";
const SHOPEE_DATE_TIME_FORMATTER = new Intl.DateTimeFormat("en-US", {
  timeZone: SHOPEE_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23"
});

function asObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function isPresent(value) {
  return value !== undefined && value !== null && value !== "";
}

function coalesce(...values) {
  for (const value of values) {
    if (isPresent(value)) {
      return value;
    }
  }
  return "";
}

function toNum(value) {
  if (value === undefined || value === null || value === "") {
    return "";
  }
  const n = Number(value);
  return Number.isFinite(n) ? n : "";
}

function toFinancial(value) {
  if (value === undefined || value === null || value === "") {
    return 0;
  }
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function roundCurrency(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Number(n.toFixed(2)) : 0;
}

const warnedFallbacks = new Set();

function warnEscrowUnitFallback(ctx, columnName, sourceField) {
  const orderId = coalesce(ctx.order.order_sn, ctx.discovery.orderId);
  const sku = coalesce(ctx.item.model_sku, ctx.item.item_sku, ctx.escrowItem.model_sku);
  const key = `${columnName}:${orderId}:${sku}:${sourceField}`;
  if (warnedFallbacks.has(key)) {
    return;
  }
  warnedFallbacks.add(key);
  console.warn("[shopee-seller-export] using escrow line-total price fallback", {
    columnName,
    orderId,
    sku,
    sourceField
  });
}

function readQuantity(ctx) {
  return toNum(
    coalesce(
      ctx.escrowItem.quantity_purchased,
      ctx.item.model_quantity_purchased,
      ctx.item.quantity
    )
  );
}

function divideEscrowLineTotal(ctx, columnName, sourceField, value) {
  const amount = toFinancial(value);
  const quantity = toNum(
    coalesce(
      ctx.escrowItem.quantity_purchased,
      ctx.item.model_quantity_purchased,
      ctx.item.quantity
    )
  );
  warnEscrowUnitFallback(ctx, columnName, sourceField);
  if (!quantity || quantity <= 0) {
    return amount;
  }
  return roundCurrency(amount / quantity);
}

function resolveOriginalPrice(ctx) {
  if (isPresent(ctx.item.model_original_price)) {
    return toFinancial(ctx.item.model_original_price);
  }
  if (isPresent(ctx.escrowItem.original_price)) {
    return divideEscrowLineTotal(ctx, "Original Price", "original_price", ctx.escrowItem.original_price);
  }
  return 0;
}

function readEscrowDiscountedLineTotal(ctx) {
  if (isPresent(ctx.escrowItem.discounted_price)) {
    return {
      amount: toFinancial(ctx.escrowItem.discounted_price),
      sourceField: "discounted_price"
    };
  }
  if (isPresent(ctx.escrowItem.selling_price)) {
    return {
      amount: toFinancial(ctx.escrowItem.selling_price),
      sourceField: "selling_price"
    };
  }
  return null;
}

function resolveLinePricing(ctx) {
  const detailPriceRaw = ctx.item.model_discounted_price;
  const quantity = toFinancial(readQuantity(ctx));

  // Shopee returns a literal JSON number 0 for some bundle-priced lines.
  // Any other present detail value keeps the existing authoritative behavior.
  if (isPresent(detailPriceRaw) && detailPriceRaw !== 0) {
    const unitPrice = toFinancial(detailPriceRaw);
    return {
      unitPrice,
      lineSubtotal: roundCurrency(unitPrice * quantity)
    };
  }

  const escrowLine = readEscrowDiscountedLineTotal(ctx);
  if (escrowLine) {
    // Preserve legitimate free/GWP lines when both APIs report zero.
    if (detailPriceRaw === 0 && escrowLine.amount === 0) {
      return {
        unitPrice: 0,
        lineSubtotal: 0
      };
    }
    return {
      unitPrice: divideEscrowLineTotal(
        ctx,
        "Deal Price",
        escrowLine.sourceField,
        escrowLine.amount
      ),
      // Escrow discounted_price/selling_price are line totals. Keep the
      // original total so rounded unit prices do not create cent drift.
      lineSubtotal: roundCurrency(escrowLine.amount)
    };
  }

  const unitPrice = toFinancial(detailPriceRaw);
  return {
    unitPrice,
    lineSubtotal: roundCurrency(unitPrice * quantity)
  };
}

function resolveDealPrice(ctx) {
  return resolveLinePricing(ctx).unitPrice;
}

function resolveLineSubtotal(ctx) {
  return resolveLinePricing(ctx).lineSubtotal;
}

function resolveOrderMerchandiseSubtotal(ctx) {
  const items = Array.isArray(ctx.order.item_list) ? ctx.order.item_list : [];
  const escrowItems = Array.isArray(ctx.orderIncome.items) ? ctx.orderIncome.items : [];
  const consumedEscrowItems = new Set();
  return roundCurrency(
    items.reduce((sum, item) => {
      const itemCtx = createContext(
        ctx.discovery,
        item,
        escrowItems,
        consumedEscrowItems
      );
      return sum + resolveLineSubtotal(itemCtx);
    }, 0)
  );
}

function resolveTotalAmount(ctx) {
  const subtotal = resolveOrderMerchandiseSubtotal(ctx);
  return roundCurrency(subtotal + toFinancial(ctx.orderIncome.buyer_paid_shipping_fee));
}

function resolveShopeeCoinCashback(ctx) {
  return roundCurrency(toFinancial(ctx.orderIncome.coins) * 100);
}

function resolveShippingRebateEstimate(ctx) {
  return toFinancial(ctx.orderIncome.shopee_shipping_rebate);
}

function resolveGrandTotal(ctx) {
  return toFinancial(ctx.orderIncome.buyer_total_amount);
}

function pick(ctx, keys) {
  const sources = [ctx.item, ctx.order, ctx.escrowItem, ctx.orderIncome, ctx.escrow, ctx.discovery];
  for (const source of sources) {
    if (!source || typeof source !== "object") {
      continue;
    }
    for (const key of keys) {
      const val = source[key];
      if (val !== undefined && val !== null && val !== "") {
        return val;
      }
    }
  }
  return null;
}

const SHOPEE_ORDER_STATUS_DISPLAY_MAP = Object.freeze({
  PROCESSED: "completed"
});

function mapShopeeOrderStatusForExport(value) {
  if (!isPresent(value)) {
    return "";
  }
  const normalized = String(value).trim().toUpperCase();
  const mapped = SHOPEE_ORDER_STATUS_DISPLAY_MAP[normalized];
  return mapped !== undefined ? mapped : value;
}

function normalizeCellValue(value, { asText = false } = {}) {
  if (value === undefined || value === null) {
    return "";
  }
  if (asText) {
    return String(value);
  }
  return value;
}

function formatShopeeDateTime(value) {
  if (value === undefined || value === null || value === 0) {
    return "";
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? "" : formatDateInTimezone(value);
  }
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return formatDateInTimezone(new Date(value * 1000));
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) {
      return "";
    }
    if (/^\d+$/.test(trimmed)) {
      const numeric = Number(trimmed);
      if (Number.isFinite(numeric) && numeric > 0) {
        return formatDateInTimezone(new Date(numeric * 1000));
      }
    }
    return trimmed;
  }
  return "";
}

function formatDateInTimezone(date) {
  const parts = SHOPEE_DATE_TIME_FORMATTER.formatToParts(date);
  const byType = {};
  for (const part of parts) {
    if (part.type !== "literal") {
      byType[part.type] = part.value;
    }
  }
  return `${byType.year}-${byType.month}-${byType.day} ${byType.hour}:${byType.minute}`;
}

function findEscrowMatch(item, escrowItems, consumed) {
  if (!Array.isArray(escrowItems) || escrowItems.length === 0) {
    return -1;
  }

  const used = consumed instanceof Set ? consumed : new Set();
  const itemId = item?.item_id != null ? String(item.item_id) : "";
  const modelId =
    item?.model_id != null && item.model_id !== "" ? String(item.model_id) : "";
  const modelSku =
    item?.model_sku != null && item.model_sku !== "" ? String(item.model_sku) : "";

  if (itemId && modelId) {
    const idx = escrowItems.findIndex((entry, i) => {
      if (used.has(i) || !entry) {
        return false;
      }
      const escrowItemId = entry.item_id != null ? String(entry.item_id) : "";
      const escrowModelId =
        entry.model_id != null && entry.model_id !== "" ? String(entry.model_id) : "";
      return escrowItemId === itemId && escrowModelId && escrowModelId === modelId;
    });
    if (idx !== -1) {
      return idx;
    }
  }

  if (itemId && modelSku) {
    const idx = escrowItems.findIndex((entry, i) => {
      if (used.has(i) || !entry) {
        return false;
      }
      const escrowItemId = entry.item_id != null ? String(entry.item_id) : "";
      const escrowModelSku =
        entry.model_sku != null && entry.model_sku !== "" ? String(entry.model_sku) : "";
      return escrowItemId === itemId && escrowModelSku && escrowModelSku === modelSku;
    });
    if (idx !== -1) {
      return idx;
    }
  }

  if (itemId && !modelId && !modelSku) {
    const idx = escrowItems.findIndex((entry, i) => {
      if (used.has(i) || !entry) {
        return false;
      }
      const escrowItemId = entry.item_id != null ? String(entry.item_id) : "";
      const escrowModelId =
        entry.model_id != null && entry.model_id !== "" ? String(entry.model_id) : "";
      const escrowModelSku =
        entry.model_sku != null && entry.model_sku !== "" ? String(entry.model_sku) : "";
      return escrowItemId === itemId && !escrowModelId && !escrowModelSku;
    });
    if (idx !== -1) {
      return idx;
    }
  }

  return -1;
}

function createContext(discovery, item, escrowItems, consumed) {
  const order = asObject(discovery.rawOrder);
  const escrow = asObject(discovery.rawEscrow);
  const orderIncome = asObject(escrow.order_income);
  const recipientAddress = asObject(order.recipient_address);
  const buyerPaymentInfo = asObject(escrow.buyer_payment_info);
  const matchedEscrowIndex = findEscrowMatch(item, escrowItems, consumed);
  if (matchedEscrowIndex !== -1 && consumed instanceof Set) {
    consumed.add(matchedEscrowIndex);
  }
  const escrowItem =
    matchedEscrowIndex !== -1 && Array.isArray(escrowItems) ? escrowItems[matchedEscrowIndex] : {};

  return {
    discovery,
    order,
    item: asObject(item),
    escrow,
    orderIncome,
    buyerPaymentInfo,
    recipientAddress,
    escrowItem: asObject(escrowItem)
  };
}

const SHOPEE_SELLER_EXPORT_COLUMN_SPECS = Object.freeze([
  {
    key: "Order ID",
    bucket: "direct",
    cellType: "text",
    // Source: get_order_detail.order_sn
    // Field ref: docs/shopee-seller-export-fields.md #9
    resolve: (ctx) => coalesce(ctx.order.order_sn, ctx.discovery.orderId)
  },
  {
    key: "Order Status",
    bucket: "direct",
    resolve: (ctx) =>
      mapShopeeOrderStatusForExport(
        coalesce(
          ctx.discovery.marketplaceStatusAfter,
          ctx.order.order_status,
          ctx.discovery.marketplaceStatusBefore
        )
      )
  },
  {
    key: "Hot Listing",
    bucket: "gap",
    resolve: () => ""
  },
  {
    key: "Cancel reason",
    bucket: "direct",
    resolve: (ctx) => coalesce(ctx.order.cancel_reason)
  },
  {
    key: "Return / Refund Status",
    bucket: "gap",
    resolve: (ctx) => coalesce(pick(ctx, ["return_status", "refund_status"]))
  },
  {
    key: "Tracking Number*",
    bucket: "direct",
    cellType: "text",
    resolve: (ctx) => coalesce(ctx.discovery.trackingNumber, pick(ctx, ["tracking_number"]))
  },
  {
    key: "Shipping Option",
    bucket: "direct",
    resolve: (ctx) =>
      coalesce(ctx.order.shipping_carrier, ctx.discovery.courier, pick(ctx, ["logistics_channel"]))
  },
  {
    key: "Shipment Method",
    bucket: "derived",
    resolve: (ctx) =>
      coalesce(pick(ctx, ["shipment_method", "shipping_method"]), ctx.discovery.shipmentMethod)
  },
  {
    key: "Estimated Ship Out Date",
    bucket: "derived",
    resolve: (ctx) =>
      formatShopeeDateTime(coalesce(pick(ctx, ["ship_by_date", "estimated_ship_out_date"])))
  },
  {
    key: "Ship Time",
    bucket: "derived",
    resolve: (ctx) => formatShopeeDateTime(coalesce(pick(ctx, ["ship_time"])))
  },
  {
    key: "Order Creation Date",
    bucket: "derived",
    resolve: (ctx) => formatShopeeDateTime(ctx.order.create_time)
  },
  {
    key: "Order Paid Time",
    bucket: "derived",
    resolve: (ctx) => formatShopeeDateTime(coalesce(pick(ctx, ["pay_time", "paid_time"])))
  },
  {
    key: "Parent SKU Reference No.",
    bucket: "direct",
    resolve: (ctx) => coalesce(ctx.escrowItem.item_sku, ctx.item.item_sku)
  },
  {
    key: "Product Name",
    bucket: "direct",
    // Source: get_escrow_detail.order_income.items[].item_name / get_order_detail.item_list[].item_name
    // Field ref: docs/shopee-seller-export-fields.md #10
    resolve: (ctx) => coalesce(ctx.escrowItem.item_name, ctx.item.item_name)
  },
  {
    key: "SKU Reference No.",
    bucket: "direct",
    // Source: get_escrow_detail.order_income.items[].model_sku / get_order_detail.item_list[].model_sku
    // Field ref: docs/shopee-seller-export-fields.md #11
    // Falls back to item_sku for no-variation products.
    resolve: (ctx) => coalesce(ctx.escrowItem.model_sku, ctx.item.model_sku, ctx.item.item_sku)
  },
  {
    key: "Variation Name",
    bucket: "direct",
    resolve: (ctx) => coalesce(ctx.escrowItem.model_name, ctx.item.model_name)
  },
  {
    key: "Original Price",
    bucket: "direct",
    cellType: "financial",
    // Source: get_order_detail.item_list[].model_original_price
    // Field ref: docs/shopee-seller-export-fields.md #1
    // Escrow original_price is a line total; divide by quantity only as a logged fallback.
    resolve: (ctx) => resolveOriginalPrice(ctx)
  },
  {
    key: "Deal Price",
    bucket: "direct",
    cellType: "financial",
    // Source: get_order_detail.item_list[].model_discounted_price
    // Field ref: docs/shopee-seller-export-fields.md #2
    // Escrow discounted_price/selling_price are line totals; divide by quantity only as a logged fallback.
    resolve: (ctx) => resolveDealPrice(ctx)
  },
  {
    key: "Quantity",
    bucket: "direct",
    // Source: get_escrow_detail.order_income.items[].quantity_purchased / get_order_detail.item_list[].model_quantity_purchased
    // Field ref: docs/shopee-seller-export-fields.md #12
    resolve: (ctx) => readQuantity(ctx)
  },
  {
    key: "Returned quantity",
    bucket: "gap",
    resolve: () => ""
  },
  {
    key: "Total Buyer Payment",
    bucket: "direct",
    cellType: "financial",
    // Source: get_order_detail.item_list[].model_discounted_price * model_quantity_purchased
    // Field ref: docs/shopee-seller-export-fields.md #3
    resolve: (ctx) => resolveLineSubtotal(ctx)
  },
  {
    key: "Seller Rebate",
    bucket: "escrow",
    cellType: "financial",
    // Source: get_escrow_detail.order_income.items[].seller_discount
    // Field ref: docs/shopee-seller-export-fields.md #13
    // Empirically confirmed against Seller Centre exports that Seller Rebate ≡ Seller Discount in Shopee's export format. Both columns intentionally share the same source. Do not change without empirical evidence of divergence.
    resolve: (ctx) =>
      toFinancial(coalesce(ctx.escrowItem.seller_discount, ctx.orderIncome.seller_discount))
  },
  {
    key: "Seller Discount",
    bucket: "escrow",
    cellType: "financial",
    // Source: get_escrow_detail.order_income.items[].seller_discount
    // Field ref: docs/shopee-seller-export-fields.md #14
    // Empirically confirmed against Seller Centre exports that Seller Rebate ≡ Seller Discount in Shopee's export format. Both columns intentionally share the same source. Do not change without empirical evidence of divergence.
    resolve: (ctx) =>
      toFinancial(coalesce(ctx.escrowItem.seller_discount, ctx.orderIncome.seller_discount))
  },
  {
    key: "Shopee Rebate",
    bucket: "escrow",
    cellType: "financial",
    resolve: (ctx) =>
      toFinancial(coalesce(ctx.escrowItem.shopee_discount, ctx.orderIncome.shopee_discount))
  },
  {
    key: "SKU Total Weight",
    bucket: "direct",
    resolve: (ctx) => toNum(coalesce(ctx.item.weight, ctx.item.model_weight))
  },
  {
    key: "No of product in order",
    bucket: "derived",
    resolve: (ctx) => {
      const items = ctx.order.item_list;
      return Array.isArray(items) ? items.length : toNum(ctx.discovery.packageItemsCount);
    }
  },
  {
    key: "Order Total Weight",
    bucket: "derived",
    resolve: (ctx) => toNum(coalesce(ctx.order.total_weight, ctx.order.weight))
  },
  {
    key: "Voucher Code",
    bucket: "escrow",
    resolve: (ctx) => {
      const codes = ctx.orderIncome.seller_voucher_code;
      return Array.isArray(codes) ? codes.join(";") : String(codes || "");
    }
  },
  {
    key: "Discount Voucher Amount Sponsored by Seller",
    bucket: "escrow",
    cellType: "financial",
    // Source: get_escrow_detail.order_income.voucher_from_seller
    // Field ref: docs/shopee-seller-export-fields.md #4
    // Seller Centre repeats the order-level voucher on every item row.
    resolve: (ctx) => toFinancial(ctx.orderIncome.voucher_from_seller)
  },
  {
    key: "Coin Cashback Voucher Amount Sponsored by Seller",
    bucket: "escrow",
    cellType: "financial",
    // Source: get_escrow_detail.order_income.seller_coin_cash_back
    // Field ref: docs/shopee-seller-export-fields.md #21
    resolve: (ctx) => toFinancial(ctx.orderIncome.seller_coin_cash_back)
  },
  {
    key: "Discount Voucher Amount Sponsored by Shopee",
    bucket: "escrow",
    cellType: "financial",
    // Source: get_escrow_detail.order_income.voucher_from_shopee
    // Field ref: docs/shopee-seller-export-fields.md #5
    // Seller Centre repeats the order-level voucher on every item row.
    resolve: (ctx) => toFinancial(ctx.orderIncome.voucher_from_shopee)
  },
  {
    key: "Bundle Deal Indicator",
    bucket: "gap",
    resolve: (ctx) => (ctx.item.bundle_deal_id ? "Y" : "")
  },
  {
    key: "Shopee Bundle Discount",
    bucket: "escrow",
    cellType: "financial",
    // Source: get_escrow_detail.order_income.shopee_bundle_discount
    // Field ref: docs/shopee-seller-export-fields.md #22
    resolve: (ctx) => toFinancial(ctx.orderIncome.shopee_bundle_discount)
  },
  {
    key: "Seller Bundle Discount",
    bucket: "escrow",
    cellType: "financial",
    // Source: get_escrow_detail.order_income.seller_bundle_discount
    // Field ref: docs/shopee-seller-export-fields.md #23
    resolve: (ctx) => toFinancial(ctx.orderIncome.seller_bundle_discount)
  },
  {
    key: "Coin Cashback Voucher Amount Sponsored by Shopee",
    bucket: "escrow",
    cellType: "financial",
    // Source: get_escrow_detail.order_income.coins
    // Field ref: docs/shopee-seller-export-fields.md #6
    // Live escrow returns this field in MYR (for example 6.37) while Seller Centre displays integer coin/sen units (637).
    resolve: (ctx) => resolveShopeeCoinCashback(ctx)
  },
  {
    key: "Credit Card Discount Total",
    bucket: "escrow",
    cellType: "financial",
    // Source: get_escrow_detail.order_income.credit_card_promotion
    // Field ref: docs/shopee-seller-export-fields.md #24
    resolve: (ctx) => toFinancial(ctx.orderIncome.credit_card_promotion)
  },
  {
    key: "Total Amount",
    bucket: "direct",
    cellType: "financial",
    // Source: computed from get_order_detail.item_list[] + get_escrow_detail.order_income.buyer_paid_shipping_fee
    // Field ref: docs/shopee-seller-export-fields.md #7
    // get_order_detail.total_amount is Grand Total / buyer_total_amount, not this Seller Centre column.
    resolve: (ctx) => resolveTotalAmount(ctx)
  },
  {
    key: "Buyer Paid Shipping Fee",
    bucket: "escrow",
    cellType: "financial",
    // Source: get_escrow_detail.order_income.buyer_paid_shipping_fee
    // Field ref: docs/shopee-seller-export-fields.md #15
    resolve: (ctx) => toFinancial(ctx.orderIncome.buyer_paid_shipping_fee)
  },
  {
    key: "Shipping Rebate Estimate",
    bucket: "escrow",
    cellType: "financial",
    // Source: get_escrow_detail.order_income.shopee_shipping_rebate
    // Field ref: docs/shopee-seller-export-fields.md #16
    resolve: (ctx) => resolveShippingRebateEstimate(ctx)
  },
  {
    key: "Reverse Shipping Fee",
    bucket: "escrow",
    cellType: "financial",
    // Source: get_escrow_detail.order_income.reverse_shipping_fee
    // Field ref: docs/shopee-seller-export-fields.md #25
    resolve: (ctx) => toFinancial(ctx.orderIncome.reverse_shipping_fee)
  },
  {
    key: "Transaction Fee",
    bucket: "escrow",
    cellType: "financial",
    // Source: get_escrow_detail.order_income.credit_card_transaction_fee
    // Field ref: docs/shopee-seller-export-fields.md #17
    // seller_transaction_fee is retained only as a fallback alias.
    resolve: (ctx) =>
      toFinancial(
        coalesce(ctx.orderIncome.credit_card_transaction_fee, ctx.orderIncome.seller_transaction_fee)
      )
  },
  {
    key: "Commission Fee",
    bucket: "escrow",
    cellType: "financial",
    // Source: get_escrow_detail.order_income.commission_fee
    // Field ref: docs/shopee-seller-export-fields.md #18
    resolve: (ctx) => toFinancial(ctx.orderIncome.commission_fee)
  },
  {
    key: "Service Fee",
    bucket: "escrow",
    cellType: "financial",
    // Source: get_escrow_detail.order_income.service_fee
    // Field ref: docs/shopee-seller-export-fields.md #19
    resolve: (ctx) => toFinancial(ctx.orderIncome.service_fee)
  },
  {
    key: "Grand Total",
    bucket: "escrow",
    cellType: "financial",
    // Source: get_escrow_detail.order_income.buyer_total_amount
    // Field ref: docs/shopee-seller-export-fields.md #8
    resolve: (ctx) => resolveGrandTotal(ctx)
  },
  {
    key: "Estimated Shipping Fee",
    bucket: "escrow",
    cellType: "financial",
    // Source: get_escrow_detail.order_income.estimated_shipping_fee
    // Field ref: docs/shopee-seller-export-fields.md #20
    resolve: (ctx) => toFinancial(ctx.orderIncome.estimated_shipping_fee)
  },
  {
    key: "Username (Buyer)",
    bucket: "direct",
    resolve: (ctx) => coalesce(ctx.escrow.buyer_user_name, ctx.order.buyer_username)
  },
  {
    key: "Receiver Name",
    bucket: "direct",
    resolve: (ctx) =>
      coalesce(
        ctx.recipientAddress.name,
        ctx.recipientAddress.full_name,
        ctx.discovery.buyerName
      )
  },
  {
    key: "Phone Number",
    bucket: "direct",
    cellType: "text",
    resolve: (ctx) => coalesce(ctx.recipientAddress.phone)
  },
  {
    key: "Delivery Address",
    bucket: "direct",
    resolve: (ctx) => coalesce(ctx.recipientAddress.full_address)
  },
  {
    key: "Town",
    bucket: "direct",
    resolve: (ctx) => coalesce(ctx.recipientAddress.town)
  },
  {
    key: "District",
    bucket: "direct",
    resolve: (ctx) => coalesce(ctx.recipientAddress.district)
  },
  {
    key: "City",
    bucket: "direct",
    resolve: (ctx) => coalesce(ctx.recipientAddress.city)
  },
  {
    key: "Province",
    bucket: "direct",
    resolve: (ctx) => coalesce(ctx.recipientAddress.state)
  },
  {
    key: "Country",
    bucket: "direct",
    resolve: (ctx) => coalesce(ctx.recipientAddress.region, ctx.recipientAddress.country)
  },
  {
    key: "Zip Code",
    bucket: "direct",
    cellType: "text",
    resolve: (ctx) => String(ctx.recipientAddress.zipcode || "")
  },
  {
    key: "Remark from buyer",
    bucket: "direct",
    resolve: (ctx) =>
      coalesce(ctx.order.message_to_seller, ctx.order.note, ctx.order.buyer_remark)
  },
  {
    key: "Order Complete Time",
    bucket: "derived",
    resolve: (ctx) =>
      formatShopeeDateTime(coalesce(pick(ctx, ["complete_time", "order_complete_time"])))
  },
  {
    key: "Note",
    bucket: "direct",
    resolve: (ctx) => coalesce(ctx.order.note, ctx.order.seller_note)
  }
]);

const SHOPEE_SELLER_EXPORT_HEADERS = Object.freeze(
  SHOPEE_SELLER_EXPORT_COLUMN_SPECS.map((column) => column.key)
);

const SHOPEE_SELLER_EXPORT_TEXT_COLUMN_KEYS = Object.freeze(
  SHOPEE_SELLER_EXPORT_COLUMN_SPECS.filter((column) => column.cellType === "text").map(
    (column) => column.key
  )
);

const SHOPEE_SELLER_EXPORT_FINANCIAL_COLUMN_KEYS = Object.freeze(
  SHOPEE_SELLER_EXPORT_COLUMN_SPECS.filter((column) => column.cellType === "financial").map(
    (column) => column.key
  )
);

function flattenShopeeSellerExportRows(discoveries) {
  const rows = [];
  for (const discovery of discoveries || []) {
    if (!discovery || typeof discovery !== "object") {
      continue;
    }
    if (discovery.platform && String(discovery.platform).toLowerCase() !== "shopee") {
      continue;
    }

    const packageItems =
      Array.isArray(discovery.rawPackageItems) && discovery.rawPackageItems.length
        ? discovery.rawPackageItems
        : [discovery.rawPackageItems || {}];

    const rawEscrow = asObject(discovery.rawEscrow);
    const orderIncome = asObject(rawEscrow.order_income);
    const escrowItems = Array.isArray(orderIncome.items) ? orderIncome.items : [];
    const hasEscrow = Object.keys(rawEscrow).length > 0;
    const consumedEscrowItems = new Set();

    for (const item of packageItems) {
      const ctx = createContext(discovery, item, escrowItems, consumedEscrowItems);
      const row = {};
      for (const column of SHOPEE_SELLER_EXPORT_COLUMN_SPECS) {
        const value =
          column.bucket === "escrow" && !hasEscrow ? "" : column.resolve(ctx);
        row[column.key] = normalizeCellValue(value, {
          asText: column.cellType === "text"
        });
      }
      rows.push(row);
    }
  }
  return rows;
}

module.exports = {
  SHOPEE_SELLER_EXPORT_FILE_PREFIX,
  SHOPEE_SELLER_EXPORT_SHEET_NAME,
  SHOPEE_SELLER_EXPORT_HEADERS,
  SHOPEE_SELLER_EXPORT_TEXT_COLUMN_KEYS,
  SHOPEE_SELLER_EXPORT_FINANCIAL_COLUMN_KEYS,
  SHOPEE_SELLER_EXPORT_COLUMN_SPECS,
  flattenShopeeSellerExportRows,
  formatShopeeDateTime,
  mapShopeeOrderStatusForExport
};
