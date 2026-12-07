const test = require("node:test");
const assert = require("node:assert/strict");

const {
  LAZADA_SELLER_EXPORT_HEADERS,
  LAZADA_SELLER_EXPORT_TEXT_COLUMN_KEYS,
  LAZADA_SELLER_EXPORT_COLUMN_SPECS,
  flattenLazadaSellerExportRows,
  formatSellerDateTime
} = require("../src/platforms/lazadaSellerExport");

const EXPECTED_HEADERS = [
  "orderItemId",
  "orderType",
  "Guarantee",
  "deliveryType",
  "lazadaId",
  "sellerSku",
  "lazadaSku",
  "wareHouse",
  "createTime",
  "updateTime",
  "rtsSla",
  "ttsSla",
  "orderNumber",
  "invoiceRequired",
  "invoiceNumber",
  "deliveredDate",
  "customerName",
  "customerEmail",
  "nationalRegistrationNumber",
  "shippingName",
  "shippingAddress",
  "shippingAddress2",
  "shippingAddress3",
  "shippingAddress4",
  "shippingAddress5",
  "shippingPhone",
  "shippingPhone2",
  "shippingCity",
  "shippingPostCode",
  "shippingCountry",
  "shippingRegion",
  "billingName",
  "billingAddr",
  "billingAddr2",
  "billingAddr3",
  "billingAddr4",
  "billingAddr5",
  "billingPhone",
  "billingPhone2",
  "billingCity",
  "billingPostCode",
  "billingCountry",
  "taxCode",
  "branchNumber",
  "taxInvoiceRequested",
  "payMethod",
  "paidPrice",
  "unitPrice",
  "sellerDiscountTotal",
  "shippingFee",
  "walletCredit",
  "itemName",
  "variation",
  "cdShippingProvider",
  "shippingProvider",
  "shipmentTypeName",
  "shippingProviderType",
  "cdTrackingCode",
  "trackingCode",
  "trackingUrl",
  "shippingProviderFM",
  "trackingCodeFM",
  "trackingUrlFM",
  "promisedShippingTime",
  "premium",
  "status",
  "buyerFailedDeliveryReturnInitiator",
  "buyerFailedDeliveryReason",
  "buyerFailedDeliveryDetail",
  "buyerFailedDeliveryUserName",
  "bundleId",
  "bundleDiscount",
  "refundAmount"
];

test("lazada seller export keeps exact seller template header order", () => {
  assert.deepEqual(LAZADA_SELLER_EXPORT_HEADERS, EXPECTED_HEADERS);
  assert.deepEqual(LAZADA_SELLER_EXPORT_TEXT_COLUMN_KEYS, ["orderItemId", "lazadaId", "orderNumber"]);
  assert.equal(LAZADA_SELLER_EXPORT_COLUMN_SPECS.length, EXPECTED_HEADERS.length);
  assert.deepEqual(
    Array.from(new Set(LAZADA_SELLER_EXPORT_COLUMN_SPECS.map((column) => column.bucket))).sort(),
    ["derived", "direct", "gap"]
  );
});

test("flattenLazadaSellerExportRows returns one row per order item with normalized values", () => {
  const discoveries = [
    {
      platform: "lazada",
      shopId: "DemoShopE",
      courier: "LEX MY",
      trackingNumber: "MYDEMO00000001",
      marketplaceStatusBefore: "pending",
      rawOrder: {
        order_id: 400000000000001,
        order_type: "NORMAL",
        guarantee: false,
        delivery_type: "STANDARD",
        created_at: "18 Mar 2026 03:06",
        updated_at: "18 Mar 2026 13:04",
        tts_sla: "25 Apr 2026 23:59",
        invoice_required: false,
        customer_name: "Test Buyer",
        payment_method: "GN_TNG_EBANK",
        premium: false,
        status: "ready_to_ship",
        tax_invoice_requested: false,
        address_shipping: {
          full_name: "Jane D***",
          address1: "Jalan Contoh 1",
          address3: "Wilayah Contoh",
          address4: "Bandar Contoh",
          address5: "5***0",
          city: "Bandar Contoh",
          postcode: 50000,
          country: "Malaysia"
        },
        address_billing: {
          full_name: "Jane D***",
          address1: "Jalan Contoh 1",
          address3: "Wilayah Contoh",
          address4: "Bandar Contoh",
          address5: "5***0",
          phone: "0********0",
          city: "Bandar Contoh",
          postcode: "5***0",
          country: "Malaysia"
        }
      },
      rawPackageItems: [
        {
          order_item_id: 400000000000101,
          shop_sku: "1000000001_MY-10000000001",
          sku: "DEMO08ML",
          paid_price: "67.08",
          unit_price: 80,
          voucher_seller: 2.43,
          shipping_fee: "0.1",
          name: "Demo Cat Flea Treatment 4x0.8ml",
          shipment_provider: "LEX MY",
          shipment_type_name: "dropshipping",
          shipping_provider_type: "STANDARD",
          tracking_code: "MYDEMO00000001",
          shipping_provider_fm: "Drop-off: LEX MY",
          status: "ready_to_ship"
        },
        {
          order_item_id: 400000000000102,
          shop_sku: "1000000002_MY-10000000002",
          sku: "DEMO04ML",
          paid_price: 52,
          unit_price: "62",
          shipping_fee: 0.1,
          name: "Demo Cat Flea Treatment 4x0.4ml",
          status: "ready_to_ship"
        }
      ]
    }
  ];

  const rows = flattenLazadaSellerExportRows(discoveries);
  assert.equal(rows.length, 2);

  assert.equal(rows[0].orderItemId, "400000000000101");
  assert.equal(rows[0].lazadaId, "400000000000101");
  assert.equal(rows[0].orderNumber, "400000000000001");
  assert.equal(rows[0].Guarantee, "non-Guarantee");
  assert.equal(rows[0].invoiceRequired, "No");
  assert.equal(rows[0].createTime, "18 Mar 2026 03:06");
  assert.equal(rows[0].updateTime, "18 Mar 2026 13:04");
  assert.equal(rows[0].ttsSla, "25 Apr 2026 23:59");
  assert.equal(rows[0].shippingPostCode, 50000);
  assert.equal(rows[0].billingPostCode, "5***0");
  assert.equal(rows[0].taxInvoiceRequested, false);
  assert.equal(rows[0].payMethod, "GN_TNG_EBANK");
  assert.equal(rows[0].paidPrice, 67.08);
  assert.equal(rows[0].sellerSku, "DEMO08ML");
  assert.equal(rows[0].lazadaSku, "1000000001_MY-10000000001");
  assert.equal(rows[0].sellerDiscountTotal, "-2.43");
  assert.equal(rows[0].shippingProvider, "LEX MY");
  assert.equal(rows[0].trackingCode, "MYDEMO00000001");
  assert.equal(rows[0].shippingProviderFM, "Drop-off: LEX MY");
  assert.equal(rows[0].premium, "No");

  assert.equal(rows[1].orderItemId, "400000000000102");
  assert.equal(rows[1].sellerSku, "DEMO04ML");
  assert.equal(rows[1].lazadaSku, "1000000002_MY-10000000002");
  assert.equal(rows[1].paidPrice, 52);
  assert.equal(rows[1].unitPrice, 62);
  assert.equal(rows[1].sellerDiscountTotal, "0.00");
  assert.equal(rows[1].shippingProvider, "LEX MY");
  assert.equal(rows[1].trackingCode, "MYDEMO00000001");
});

test("formatSellerDateTime formats parseable timestamps", () => {
  assert.equal(formatSellerDateTime("18 Mar 2026 03:06"), "18 Mar 2026 03:06");
  assert.match(formatSellerDateTime("2026-03-18T03:06:59Z"), /^\d{2} [A-Za-z]{3} 2026 \d{2}:\d{2}$/);
});
