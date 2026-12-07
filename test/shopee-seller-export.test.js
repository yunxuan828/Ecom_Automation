const test = require("node:test");
const assert = require("node:assert/strict");

const {
  SHOPEE_SELLER_EXPORT_HEADERS,
  SHOPEE_SELLER_EXPORT_TEXT_COLUMN_KEYS,
  SHOPEE_SELLER_EXPORT_COLUMN_SPECS,
  flattenShopeeSellerExportRows,
  formatShopeeDateTime,
  mapShopeeOrderStatusForExport
} = require("../src/platforms/shopeeSellerExport");
const bundleDealSample = require("./fixtures/seller-export/shopee-bundle-deal-sample.json");

const EXPECTED_HEADERS = [
  "Order ID",
  "Order Status",
  "Hot Listing",
  "Cancel reason",
  "Return / Refund Status",
  "Tracking Number*",
  "Shipping Option",
  "Shipment Method",
  "Estimated Ship Out Date",
  "Ship Time",
  "Order Creation Date",
  "Order Paid Time",
  "Parent SKU Reference No.",
  "Product Name",
  "SKU Reference No.",
  "Variation Name",
  "Original Price",
  "Deal Price",
  "Quantity",
  "Returned quantity",
  "Total Buyer Payment",
  "Seller Rebate",
  "Seller Discount",
  "Shopee Rebate",
  "SKU Total Weight",
  "No of product in order",
  "Order Total Weight",
  "Voucher Code",
  "Discount Voucher Amount Sponsored by Seller",
  "Coin Cashback Voucher Amount Sponsored by Seller",
  "Discount Voucher Amount Sponsored by Shopee",
  "Bundle Deal Indicator",
  "Shopee Bundle Discount",
  "Seller Bundle Discount",
  "Coin Cashback Voucher Amount Sponsored by Shopee",
  "Credit Card Discount Total",
  "Total Amount",
  "Buyer Paid Shipping Fee",
  "Shipping Rebate Estimate",
  "Reverse Shipping Fee",
  "Transaction Fee",
  "Commission Fee",
  "Service Fee",
  "Grand Total",
  "Estimated Shipping Fee",
  "Username (Buyer)",
  "Receiver Name",
  "Phone Number",
  "Delivery Address",
  "Town",
  "District",
  "City",
  "Province",
  "Country",
  "Zip Code",
  "Remark from buyer",
  "Order Complete Time",
  "Note"
];

function buildShopeeDiscovery({
  orderSn,
  rawPackageItems,
  escrowItems = [],
  rawOrder = {},
  rawEscrow = {},
  ...overrides
}) {
  const rawEscrowOrderIncome =
    rawEscrow.order_income && typeof rawEscrow.order_income === "object"
      ? rawEscrow.order_income
      : {};

  return {
    platform: "shopee",
    shopId: "sp_test",
    orderId: orderSn,
    packageItemsCount: rawPackageItems.length,
    rawOrder: {
      order_sn: orderSn,
      recipient_address: { name: "Receiver Test" },
      item_list: rawPackageItems.map((item) => ({
        item_id: item.item_id,
        model_id: item.model_id,
        model_sku: item.model_sku
      })),
      ...rawOrder
    },
    rawPackageItems,
    rawEscrow: {
      ...rawEscrow,
      order_income: {
        ...rawEscrowOrderIncome,
        items: escrowItems
      }
    },
    ...overrides
  };
}

function getRowBySku(rows, sku) {
  const row = rows.find((entry) => entry["SKU Reference No."] === sku);
  assert.ok(row, `expected row for SKU ${sku}`);
  return row;
}

function buildBundleSampleDiscovery(orderSn) {
  const fixture = bundleDealSample.orders[orderSn];
  assert.ok(fixture, `expected sample fixture for ${orderSn}`);
  return {
    platform: "shopee",
    shopId: bundleDealSample.source.shopId,
    orderId: orderSn,
    rawOrder: fixture.orderDetail,
    rawPackageItems: fixture.orderDetail.item_list,
    rawEscrow: fixture.escrowDetail
  };
}

test("shopee seller export keeps exact seller centre header order", () => {
  assert.deepEqual(SHOPEE_SELLER_EXPORT_HEADERS, EXPECTED_HEADERS);
  assert.equal(SHOPEE_SELLER_EXPORT_HEADERS.length, 58);
  assert.equal(SHOPEE_SELLER_EXPORT_COLUMN_SPECS.length, EXPECTED_HEADERS.length);
});

test("shopee seller export text columns include required IDs", () => {
  for (const key of ["Order ID", "Tracking Number*", "Phone Number", "Zip Code"]) {
    assert.ok(SHOPEE_SELLER_EXPORT_TEXT_COLUMN_KEYS.includes(key));
  }
});

test("flattenShopeeSellerExportRows maps order-level and item-level escrow fields", () => {
  const discoveries = [
    {
      platform: "shopee",
      shopId: "sp_shop_01",
      orderId: "260406DEMO0008",
      trackingNumber: "SPX123456",
      courier: "SPX Express",
      packageItemsCount: 2,
      buyerName: "Receiver Legacy",
      rawOrder: {
        order_sn: "260406DEMO0008",
        order_status: "READY_TO_SHIP",
        create_time: 1712400000,
        recipient_address: {
          name: "Receiver A",
          phone: "0123000000",
          full_address: "Street 1",
          town: "Town A",
          district: "District A",
          city: "Kuala Lumpur",
          state: "Wilayah Persekutuan",
          country: "MY",
          zipcode: "50000"
        },
        item_list: [{ item_id: 1 }, { item_id: 2 }]
      },
      rawPackageItems: [
        {
          item_id: 10000000001,
          item_name: "Demo Brand D Dry Dog Food",
          model_sku: "DEMOFOOD7KG",
          model_name: "7 KG",
          model_original_price: 500,
          model_quantity_purchased: 1
        },
        {
          item_id: 10000000002,
          item_name: "Demo Brand D Cheese Treats",
          model_sku: "DEMOTREAT27G",
          model_name: "27g",
          model_original_price: 13.9,
          model_quantity_purchased: 2
        }
      ],
      rawEscrow: {
        buyer_user_name: "demo_buyer",
        order_income: {
          commission_fee: 37.8,
          service_fee: 17.17,
          buyer_total_amount: 214.45,
          voucher_from_seller: 20,
          seller_voucher_code: ["SVC-1", "SVC-2"],
          items: [
            {
              item_id: 10000000001,
              item_name: "Demo Brand D Dry Dog Food",
              model_sku: "DEMOFOOD7KG",
              quantity_purchased: 1,
              original_price: 500,
              discounted_price: 300,
              seller_discount: 200,
              discount_from_voucher_seller: 20
            },
            {
              item_id: 10000000002,
              item_name: "Demo Brand D Cheese Treats",
              model_sku: "DEMOTREAT27G",
              quantity_purchased: 2,
              original_price: 13.9,
              discounted_price: 10,
              seller_discount: 3.9,
              discount_from_voucher_seller: 1
            }
          ]
        }
      }
    },
    {
      platform: "lazada",
      shopId: "lz_shop"
    }
  ];

  const rows = flattenShopeeSellerExportRows(discoveries);
  assert.equal(rows.length, 2);

  assert.equal(rows[0]["Order ID"], "260406DEMO0008");
  assert.equal(rows[1]["Order ID"], "260406DEMO0008");
  assert.equal(rows[0]["Username (Buyer)"], "demo_buyer");
  assert.equal(rows[1]["Receiver Name"], "Receiver A");
  assert.equal(rows[0]["Delivery Address"], "Street 1");

  assert.equal(rows[0]["Product Name"], "Demo Brand D Dry Dog Food");
  assert.equal(rows[0]["SKU Reference No."], "DEMOFOOD7KG");
  assert.equal(rows[0].Quantity, 1);
  assert.equal(rows[0]["Original Price"], 500);

  assert.equal(rows[1]["Product Name"], "Demo Brand D Cheese Treats");
  assert.equal(rows[1]["SKU Reference No."], "DEMOTREAT27G");
  assert.equal(rows[1].Quantity, 2);
  assert.equal(rows[1]["Original Price"], 13.9);

  assert.equal(rows[0]["Seller Discount"], 200);
  assert.equal(rows[1]["Seller Discount"], 3.9);
  assert.equal(rows[0]["Discount Voucher Amount Sponsored by Seller"], 20);
  assert.equal(rows[1]["Discount Voucher Amount Sponsored by Seller"], 20);

  assert.equal(rows[0]["Commission Fee"], 37.8);
  assert.equal(rows[0]["Service Fee"], 17.17);
  assert.equal(rows[0]["Grand Total"], 214.45);

  assert.equal(rows[0]["Voucher Code"], "SVC-1;SVC-2");
});

test("flattenShopeeSellerExportRows matches approved Tier A Seller Centre mappings", () => {
  const rows = flattenShopeeSellerExportRows([
    buildShopeeDiscovery({
      orderSn: "260509DEMO0004",
      rawOrder: {
        total_amount: 112.2,
        item_list: [
          { model_discounted_price: 16.2, model_quantity_purchased: 1 },
          { model_discounted_price: 18, model_quantity_purchased: 1 },
          { model_discounted_price: 49.5, model_quantity_purchased: 1 },
          { model_discounted_price: 59.4, model_quantity_purchased: 1 },
          { model_discounted_price: 12.51, model_quantity_purchased: 1 }
        ]
      },
      rawPackageItems: [
        {
          item_id: 1001,
          model_id: 2001,
          item_name: "Demo Antibacterial Pet Wipes 100 Pcs (No Alcohol, No Paraben)",
          model_sku: "DEMOWIPES100",
          model_original_price: 18,
          model_discounted_price: 16.2,
          model_quantity_purchased: 1
        },
        {
          item_id: 1002,
          model_id: 2002,
          item_name: "Multi Qty Item",
          model_sku: "DEMO04ML",
          model_original_price: 62,
          model_discounted_price: 55.8,
          model_quantity_purchased: 2
        }
      ],
      escrowItems: [
        {
          item_id: 1001,
          model_id: 2001,
          item_name: "Demo Antibacterial Pet Wipes 100 Pcs (No Alcohol, No Paraben)",
          model_sku: "DEMOWIPES100",
          quantity_purchased: 1,
          original_price: 18,
          discounted_price: 16.2,
          seller_discount: 1.8,
          discount_from_voucher_seller: 0.63,
          discount_from_voucher_shopee: 3.9,
          discount_from_coin: 6.37
        },
        {
          item_id: 1002,
          model_id: 2002,
          item_name: "Multi Qty Item",
          model_sku: "DEMO04ML",
          quantity_purchased: 2,
          original_price: 124,
          discounted_price: 111.6,
          seller_discount: 12.4,
          discount_from_voucher_seller: 1.91,
          discount_from_voucher_shopee: 11.9,
          discount_from_coin: 6.37
        }
      ],
      rawEscrow: {
        order_income: {
          buyer_total_amount: 112.2,
          buyer_paid_shipping_fee: 0,
          voucher_from_seller: 6,
          voucher_from_shopee: 37.41,
          coins: 6.37,
          shopee_shipping_rebate: 5.6,
          seller_transaction_fee: 5.66,
          commission_fee: 20.2,
          service_fee: 9.43,
          estimated_shipping_fee: 5.6
        }
      }
    })
  ]);

  const wipesRow = getRowBySku(rows, "DEMOWIPES100");
  assert.equal(wipesRow["Original Price"], 18);
  assert.equal(wipesRow["Deal Price"], 16.2);
  assert.equal(wipesRow["Total Buyer Payment"], 16.2);
  assert.equal(wipesRow["Discount Voucher Amount Sponsored by Seller"], 6);
  assert.equal(wipesRow["Discount Voucher Amount Sponsored by Shopee"], 37.41);
  assert.equal(wipesRow["Coin Cashback Voucher Amount Sponsored by Shopee"], 637);
  assert.equal(wipesRow["Total Amount"], 155.61);
  assert.equal(wipesRow["Grand Total"], 112.2);

  const multiQtyRow = getRowBySku(rows, "DEMO04ML");
  assert.equal(multiQtyRow["Original Price"], 62);
  assert.equal(multiQtyRow["Deal Price"], 55.8);
  assert.equal(multiQtyRow["Quantity"], 2);
  assert.equal(multiQtyRow["Total Buyer Payment"], 111.6);
  assert.equal(multiQtyRow["Discount Voucher Amount Sponsored by Seller"], 6);
  assert.equal(multiQtyRow["Discount Voucher Amount Sponsored by Shopee"], 37.41);
  assert.equal(multiQtyRow["Coin Cashback Voucher Amount Sponsored by Shopee"], 637);
});

test("flattenShopeeSellerExportRows falls back from escrow line totals to unit prices with quantity", () => {
  const [row] = flattenShopeeSellerExportRows([
    buildShopeeDiscovery({
      orderSn: "260509ESCROWFALLBACK",
      rawPackageItems: [
        {
          item_id: 1003,
          model_id: 2003,
          item_name: "Escrow Only Item",
          model_sku: "ESCROW2",
          model_quantity_purchased: 2
        }
      ],
      escrowItems: [
        {
          item_id: 1003,
          model_id: 2003,
          quantity_purchased: 2,
          original_price: 124,
          discounted_price: 111.6
        }
      ]
    })
  ]);

  assert.equal(row["Original Price"], 62);
  assert.equal(row["Deal Price"], 55.8);
  assert.equal(row["Total Buyer Payment"], 111.6);
});

test("flattenShopeeSellerExportRows resolves 260626DEMO0003 from sample API payloads", () => {
  const orderSn = "260626DEMO0003";
  const fixture = bundleDealSample.orders[orderSn];
  const [row] = flattenShopeeSellerExportRows([
    buildBundleSampleDiscovery(orderSn)
  ]);

  assert.equal(fixture.orderDetail.item_list[0].model_discounted_price, 0);
  assert.equal(fixture.escrowDetail.order_income.items[0].discounted_price, 128.25);
  assert.equal(row["Deal Price"], 64.13);
  assert.equal(row["Total Buyer Payment"], 128.25);
  assert.equal(row["Total Amount"], 128.25);

  const income = fixture.escrowDetail.order_income;
  const reconciledGrandTotal = Number(
    (
      row["Total Buyer Payment"] -
      income.voucher_from_seller -
      income.voucher_from_shopee +
      income.buyer_paid_shipping_fee
    ).toFixed(2)
  );
  assert.equal(reconciledGrandTotal, 105.16);
  assert.equal(reconciledGrandTotal, row["Grand Total"]);
});

test("flattenShopeeSellerExportRows independently resolves both 260717DEMO0001 lines", () => {
  const orderSn = "260717DEMO0001";
  const fixture = bundleDealSample.orders[orderSn];
  const [bundleRow, regularRow] = flattenShopeeSellerExportRows([
    buildBundleSampleDiscovery(orderSn)
  ]);
  const [bundleItem, regularItem] = fixture.orderDetail.item_list;

  assert.equal(bundleItem.item_id, regularItem.item_id);
  assert.equal(bundleItem.model_id, regularItem.model_id);
  assert.equal(bundleItem.model_sku, regularItem.model_sku);
  assert.notEqual(bundleItem.line_item_id, regularItem.line_item_id);

  assert.equal(bundleRow.Quantity, 2);
  assert.equal(bundleRow["Deal Price"], 64.13);
  assert.equal(bundleRow["Total Buyer Payment"], 128.25);
  assert.equal(bundleRow["Total Amount"], 202.75);

  assert.equal(regularRow.Quantity, 1);
  assert.equal(regularRow["Deal Price"], 67.5);
  assert.equal(regularRow["Total Buyer Payment"], 67.5);
  assert.equal(regularRow["Total Amount"], 202.75);
});

test("flattenShopeeSellerExportRows resolves both 260629DEMO0002 lines from sample payloads", () => {
  const [quantityTwoRow, quantityOneRow] = flattenShopeeSellerExportRows([
    buildBundleSampleDiscovery("260629DEMO0002")
  ]);

  assert.equal(quantityTwoRow.Quantity, 2);
  assert.equal(quantityTwoRow["Deal Price"], 11.84);
  assert.equal(quantityTwoRow["Total Buyer Payment"], 23.67);
  assert.equal(quantityTwoRow["Total Amount"], 38.5);

  assert.equal(quantityOneRow.Quantity, 1);
  assert.equal(quantityOneRow["Deal Price"], 11.83);
  assert.equal(quantityOneRow["Total Buyer Payment"], 11.83);
  assert.equal(quantityOneRow["Total Amount"], 38.5);
});

test("flattenShopeeSellerExportRows preserves legitimate zero-price GWP lines", () => {
  const item = {
    item_id: 1100,
    model_id: 2200,
    model_sku: "GWP-ZERO",
    model_original_price: 99,
    model_discounted_price: 0,
    model_quantity_purchased: 1
  };
  const [row] = flattenShopeeSellerExportRows([
    buildShopeeDiscovery({
      orderSn: "GWP-ZERO",
      rawOrder: {
        item_list: [item]
      },
      rawPackageItems: [item],
      escrowItems: [
        {
          item_id: 1100,
          model_id: 2200,
          model_sku: "GWP-ZERO",
          quantity_purchased: 1,
          discounted_price: 0,
          selling_price: 99
        }
      ]
    })
  ]);

  assert.equal(row["Deal Price"], 0);
  assert.equal(row["Total Buyer Payment"], 0);
  assert.equal(row["Total Amount"], 0);
});

test("flattenShopeeSellerExportRows keeps positive detail price authoritative", () => {
  const item = {
    item_id: 3300,
    model_id: 4400,
    model_sku: "DETAIL-WINS",
    model_discounted_price: 25,
    model_quantity_purchased: 2
  };
  const [row] = flattenShopeeSellerExportRows([
    buildShopeeDiscovery({
      orderSn: "DETAIL-WINS",
      rawOrder: {
        item_list: [item]
      },
      rawPackageItems: [item],
      escrowItems: [
        {
          item_id: 3300,
          model_id: 4400,
          model_sku: "DETAIL-WINS",
          quantity_purchased: 2,
          discounted_price: 1
        }
      ]
    })
  ]);

  assert.equal(row["Deal Price"], 25);
  assert.equal(row["Total Buyer Payment"], 50);
  assert.equal(row["Total Amount"], 50);
});

test("flattenShopeeSellerExportRows computes Total Amount from order items and paid shipping", () => {
  const [row] = flattenShopeeSellerExportRows([
    buildShopeeDiscovery({
      orderSn: "260509DEMO0010",
      rawOrder: {
        order_status: "SHIPPED",
        total_amount: 87.32,
        item_list: [
          { model_discounted_price: 16.2, model_quantity_purchased: 1 },
          { model_discounted_price: 31.095, model_quantity_purchased: 2 }
        ]
      },
      rawPackageItems: [
        {
          item_id: 1004,
          model_id: 2004,
          item_name: "Total Fallback Item",
          model_sku: "TOTAL",
          model_discounted_price: 16.2,
          model_quantity_purchased: 1
        }
      ],
      rawEscrow: {
        order_income: {
          buyer_paid_shipping_fee: 18.8,
          estimated_shipping_fee: 25.8,
          shopee_shipping_rebate: 2.6,
          items: []
        }
      }
    })
  ]);

  assert.equal(row["Total Amount"], 97.19);
});

test("flattenShopeeSellerExportRows converts Shopee coin cashback from MYR to coin units", () => {
  for (const [coins, expected] of [
    [6.37, 637],
    [0.03, 3],
    [1.8, 180]
  ]) {
    const [row] = flattenShopeeSellerExportRows([
      buildShopeeDiscovery({
        orderSn: `260509COINS${expected}`,
        rawPackageItems: [
          {
            item_id: 1010,
            model_id: 2010,
            item_name: "Coin Cashback Item",
            model_sku: `COINS${expected}`,
            model_discounted_price: 10,
            model_quantity_purchased: 1
          }
        ],
        rawEscrow: {
          order_income: {
            coins,
            items: []
          }
        }
      })
    ]);

    assert.equal(row["Coin Cashback Voucher Amount Sponsored by Shopee"], expected);
  }
});

test("flattenShopeeSellerExportRows pins approved Tier B sample values", () => {
  const [row] = flattenShopeeSellerExportRows([
    buildShopeeDiscovery({
      orderSn: "260509DEMO0004",
      rawOrder: {
        total_amount: 155.61,
        item_list: [
          {
            item_id: 1005,
            model_id: 2005,
            item_name: "Demo Antibacterial Pet Wipes 100 Pcs (No Alcohol, No Paraben)",
            model_sku: "DEMOWIPES100",
            model_quantity_purchased: 1
          }
        ]
      },
      rawPackageItems: [
        {
          item_id: 1005,
          model_id: 2005,
          item_name: "Demo Antibacterial Pet Wipes 100 Pcs (No Alcohol, No Paraben)",
          model_sku: "DEMOWIPES100",
          model_original_price: 18,
          model_discounted_price: 16.2,
          model_quantity_purchased: 1
        }
      ],
      escrowItems: [
        {
          item_id: 1005,
          model_id: 2005,
          item_name: "Demo Antibacterial Pet Wipes 100 Pcs (No Alcohol, No Paraben)",
          model_sku: "DEMOWIPES100",
          quantity_purchased: 1,
          seller_discount: 1.8,
          shopee_discount: 3
        }
      ],
      rawEscrow: {
        order_income: {
          seller_discount: 1.8,
          buyer_paid_shipping_fee: 0,
          shopee_shipping_rebate: 5.6,
          seller_transaction_fee: 5.66,
          credit_card_transaction_fee: 5.66,
          commission_fee: 20.2,
          service_fee: 9.43,
          estimated_shipping_fee: 5.6
        }
      }
    })
  ]);

  assert.equal(row["Order ID"], "260509DEMO0004");
  assert.equal(
    row["Product Name"],
    "Demo Antibacterial Pet Wipes 100 Pcs (No Alcohol, No Paraben)"
  );
  assert.equal(row["SKU Reference No."], "DEMOWIPES100");
  assert.equal(row.Quantity, 1);
  assert.equal(row["Seller Rebate"], 1.8);
  assert.equal(row["Seller Discount"], 1.8);
  assert.equal(row["Buyer Paid Shipping Fee"], 0);
  assert.equal(row["Shipping Rebate Estimate"], 5.6);
  assert.equal(row["Transaction Fee"], 5.66);
  assert.equal(row["Commission Fee"], 20.2);
  assert.equal(row["Service Fee"], 9.43);
  assert.equal(row["Estimated Shipping Fee"], 5.6);
});

test("flattenShopeeSellerExportRows pins no-variation SKU fallback", () => {
  const [row] = flattenShopeeSellerExportRows([
    buildShopeeDiscovery({
      orderSn: "260509NOVARIATION",
      rawPackageItems: [
        {
          item_id: 1006,
          item_name: "No Variation Item",
          item_sku: "ITEM-SKU-ONLY",
          model_discounted_price: 12.34,
          model_quantity_purchased: 1
        }
      ],
      rawEscrow: { order_income: { items: [] } }
    })
  ]);

  assert.equal(row["SKU Reference No."], "ITEM-SKU-ONLY");
});

test("flattenShopeeSellerExportRows keeps Seller Rebate and Seller Discount on seller_discount source", () => {
  const [row] = flattenShopeeSellerExportRows([
    buildShopeeDiscovery({
      orderSn: "260509REBATELOCK",
      rawPackageItems: [
        {
          item_id: 1007,
          model_id: 2007,
          item_name: "Rebate Lock Item",
          model_sku: "REBATE",
          model_discounted_price: 10,
          model_quantity_purchased: 1
        }
      ],
      escrowItems: [
        {
          item_id: 1007,
          model_id: 2007,
          quantity_purchased: 1,
          seller_discount: 5,
          shopee_discount: 3
        }
      ],
      rawEscrow: {
        order_income: {
          seller_discount: 5,
          shopee_discount: 3
        }
      }
    })
  ]);

  assert.equal(row["Seller Rebate"], 5);
  assert.equal(row["Seller Discount"], 5);
  assert.equal(row["Shopee Rebate"], 3);
});

test("flattenShopeeSellerExportRows maps Tier C synthetic non-zero fields", () => {
  const [row] = flattenShopeeSellerExportRows([
    buildShopeeDiscovery({
      orderSn: "260509TIERC",
      rawPackageItems: [
        {
          item_id: 1009,
          model_id: 2009,
          item_name: "Tier C Item",
          model_sku: "TIERC",
          model_discounted_price: 10,
          model_quantity_purchased: 1
        }
      ],
      rawEscrow: {
        order_income: {
          seller_coin_cash_back: 12.34,
          shopee_bundle_discount: 23.45,
          seller_bundle_discount: 34.56,
          credit_card_promotion: 45.67,
          reverse_shipping_fee: 56.78,
          items: []
        }
      }
    })
  ]);

  assert.equal(row["Coin Cashback Voucher Amount Sponsored by Seller"], 12.34);
  assert.equal(row["Shopee Bundle Discount"], 23.45);
  assert.equal(row["Seller Bundle Discount"], 34.56);
  assert.equal(row["Credit Card Discount Total"], 45.67);
  assert.equal(row["Reverse Shipping Fee"], 56.78);
});

test("flattenShopeeSellerExportRows keeps same-item variants distinct for 260426DEMO0016", () => {
  const rows = flattenShopeeSellerExportRows([
    buildShopeeDiscovery({
      orderSn: "260426DEMO0016",
      rawPackageItems: [
        {
          item_id: 1000000003,
          model_id: 601,
          item_name: "DEMOSUP",
          model_sku: "DEMOSUP60T",
          model_name: "60 Tablets",
          model_discounted_price: 32,
          model_quantity_purchased: 1
        },
        {
          item_id: 1000000003,
          model_id: 602,
          item_name: "DEMOSUP",
          model_sku: "DEMOSUP100ML",
          model_name: "100ml Liquid",
          model_discounted_price: 46,
          model_quantity_purchased: 1
        }
      ],
      escrowItems: [
        {
          item_id: 1000000003,
          model_id: 602,
          item_name: "DEMOSUP",
          model_sku: "DEMOSUP100ML",
          model_name: "100ml Liquid",
          quantity_purchased: 1,
          discounted_price: 46
        },
        {
          item_id: 1000000003,
          model_id: 601,
          item_name: "DEMOSUP",
          model_sku: "DEMOSUP60T",
          model_name: "60 Tablets",
          quantity_purchased: 1,
          discounted_price: 32
        }
      ]
    })
  ]);

  assert.equal(rows.length, 2);
  assert.equal(new Set(rows.map((row) => row["SKU Reference No."])).size, 2);
  assert.equal(new Set(rows.map((row) => row["Variation Name"])).size, 2);

  const tabletRow = getRowBySku(rows, "DEMOSUP60T");
  const liquidRow = getRowBySku(rows, "DEMOSUP100ML");
  assert.equal(tabletRow["Variation Name"], "60 Tablets");
  assert.equal(tabletRow["Deal Price"], 32);
  assert.equal(liquidRow["Variation Name"], "100ml Liquid");
  assert.equal(liquidRow["Deal Price"], 46);
});

test("flattenShopeeSellerExportRows falls back to item_id plus model_sku when model_id is unavailable", () => {
  const rows = flattenShopeeSellerExportRows([
    buildShopeeDiscovery({
      orderSn: "260426SKUFALLBACK",
      rawPackageItems: [
        {
          item_id: 812340001,
          item_name: "Model SKU Fallback",
          model_sku: "SKU-A",
          model_name: "Variant A",
          model_discounted_price: 11,
          model_quantity_purchased: 1
        },
        {
          item_id: 812340001,
          item_name: "Model SKU Fallback",
          model_sku: "SKU-B",
          model_name: "Variant B",
          model_discounted_price: 22,
          model_quantity_purchased: 1
        }
      ],
      escrowItems: [
        {
          item_id: 812340001,
          item_name: "Model SKU Fallback",
          model_sku: "SKU-B",
          model_name: "Variant B",
          quantity_purchased: 1,
          discounted_price: 22
        },
        {
          item_id: 812340001,
          item_name: "Model SKU Fallback",
          model_sku: "SKU-A",
          model_name: "Variant A",
          quantity_purchased: 1,
          discounted_price: 11
        }
      ]
    })
  ]);

  assert.equal(rows.length, 2);
  const variantARow = getRowBySku(rows, "SKU-A");
  const variantBRow = getRowBySku(rows, "SKU-B");
  assert.equal(variantARow["Variation Name"], "Variant A");
  assert.equal(variantARow["Deal Price"], 11);
  assert.equal(variantBRow["Variation Name"], "Variant B");
  assert.equal(variantBRow["Deal Price"], 22);
});

test("flattenShopeeSellerExportRows keeps four shared-item variants distinct for 260426DEMO0015", () => {
  const rows = flattenShopeeSellerExportRows([
    buildShopeeDiscovery({
      orderSn: "260426DEMO0015",
      rawPackageItems: [
        {
          item_id: 8844221100,
          model_id: 701,
          item_name: "DEMOCAP",
          model_sku: "DEMOCAPG24C",
          model_name: "Ginger 24 Caps",
          model_discounted_price: 132,
          model_quantity_purchased: 1
        },
        {
          item_id: 8844221100,
          model_id: 702,
          item_name: "DEMOCAP",
          model_sku: "DEMOCAPG12C",
          model_name: "Ginger 12 Caps",
          model_discounted_price: 72,
          model_quantity_purchased: 1
        },
        {
          item_id: 8844221100,
          model_id: 703,
          item_name: "DEMOCAP",
          model_sku: "DEMOCAPT24C",
          model_name: "Turmeric 24 Caps",
          model_discounted_price: 140,
          model_quantity_purchased: 1
        },
        {
          item_id: 8844221100,
          model_id: 704,
          item_name: "DEMOCAP",
          model_sku: "DEMOCAPT12C",
          model_name: "Turmeric 12 Caps",
          model_discounted_price: 80,
          model_quantity_purchased: 1
        }
      ],
      escrowItems: [
        {
          item_id: 8844221100,
          model_id: 704,
          item_name: "DEMOCAP",
          model_sku: "DEMOCAPT12C",
          model_name: "Turmeric 12 Caps",
          quantity_purchased: 1,
          discounted_price: 80
        },
        {
          item_id: 8844221100,
          model_id: 701,
          item_name: "DEMOCAP",
          model_sku: "DEMOCAPG24C",
          model_name: "Ginger 24 Caps",
          quantity_purchased: 1,
          discounted_price: 132
        },
        {
          item_id: 8844221100,
          model_id: 703,
          item_name: "DEMOCAP",
          model_sku: "DEMOCAPT24C",
          model_name: "Turmeric 24 Caps",
          quantity_purchased: 1,
          discounted_price: 140
        },
        {
          item_id: 8844221100,
          model_id: 702,
          item_name: "DEMOCAP",
          model_sku: "DEMOCAPG12C",
          model_name: "Ginger 12 Caps",
          quantity_purchased: 1,
          discounted_price: 72
        }
      ]
    })
  ]);

  assert.equal(rows.length, 4);
  assert.equal(new Set(rows.map((row) => row["SKU Reference No."])).size, 4);
  assert.equal(new Set(rows.map((row) => row["Variation Name"])).size, 4);
  assert.equal(new Set(rows.map((row) => row["Deal Price"])).size, 4);

  const expectedRows = [
    ["DEMOCAPG24C", "Ginger 24 Caps", 132],
    ["DEMOCAPG12C", "Ginger 12 Caps", 72],
    ["DEMOCAPT24C", "Turmeric 24 Caps", 140],
    ["DEMOCAPT12C", "Turmeric 12 Caps", 80]
  ];
  for (const [sku, variationName, dealPrice] of expectedRows) {
    const row = getRowBySku(rows, sku);
    assert.equal(row["Variation Name"], variationName);
    assert.equal(row["Deal Price"], dealPrice);
  }
});

test("flattenShopeeSellerExportRows keeps multi-product different-item mapping for 260425DEMO0017", () => {
  const rows = flattenShopeeSellerExportRows([
    buildShopeeDiscovery({
      orderSn: "260425DEMO0017",
      rawPackageItems: [
        {
          item_id: 991001,
          model_id: 801,
          item_name: "DemoShopE Shampoo",
          model_sku: "PET-SHAMPOO",
          model_name: "500ml",
          model_discounted_price: 21,
          model_quantity_purchased: 1
        },
        {
          item_id: 991002,
          model_id: 802,
          item_name: "DemoShopE Spray",
          model_sku: "PET-SPRAY",
          model_name: "250ml",
          model_discounted_price: 34,
          model_quantity_purchased: 1
        }
      ],
      escrowItems: [
        {
          item_id: 991002,
          model_id: 802,
          item_name: "DemoShopE Spray",
          model_sku: "PET-SPRAY",
          model_name: "250ml",
          quantity_purchased: 1,
          discounted_price: 34
        },
        {
          item_id: 991001,
          model_id: 801,
          item_name: "DemoShopE Shampoo",
          model_sku: "PET-SHAMPOO",
          model_name: "500ml",
          quantity_purchased: 1,
          discounted_price: 21
        }
      ]
    })
  ]);

  assert.equal(rows.length, 2);

  const shampooRow = getRowBySku(rows, "PET-SHAMPOO");
  const sprayRow = getRowBySku(rows, "PET-SPRAY");
  assert.equal(shampooRow["Product Name"], "DemoShopE Shampoo");
  assert.equal(shampooRow["Deal Price"], 21);
  assert.equal(sprayRow["Product Name"], "DemoShopE Spray");
  assert.equal(sprayRow["Deal Price"], 34);
});

test("flattenShopeeSellerExportRows falls back to item_id-only matching for single-variation products", () => {
  const [row] = flattenShopeeSellerExportRows([
    buildShopeeDiscovery({
      orderSn: "260426SINGLEVAR",
      rawPackageItems: [
        {
          item_id: 440011,
          item_name: "Single Variation Oil",
          item_sku: "SINGLE-OIL",
          quantity: 1
        }
      ],
      escrowItems: [
        {
          item_id: 440011,
          item_name: "Single Variation Oil",
          item_sku: "SINGLE-OIL",
          quantity_purchased: 1,
          discounted_price: 88
        }
      ]
    })
  ]);

  assert.equal(row["Order ID"], "260426SINGLEVAR");
  assert.equal(row["Product Name"], "Single Variation Oil");
  assert.equal(row["SKU Reference No."], "SINGLE-OIL");
  assert.equal(row["Deal Price"], 88);
  assert.equal(row.Quantity, 1);
});

test("flattenShopeeSellerExportRows does not reuse one escrow row across multiple items when escrow data is partial", () => {
  const rows = flattenShopeeSellerExportRows([
    buildShopeeDiscovery({
      orderSn: "260426PARTIALESCROW",
      rawPackageItems: [
        {
          item_id: 550077,
          model_id: 901,
          item_name: "Fallback Pack",
          model_sku: "MISS-A",
          model_name: "Missing A",
          model_discounted_price: 18,
          model_quantity_purchased: 1
        },
        {
          item_id: 550077,
          model_id: 902,
          item_name: "Fallback Pack",
          model_sku: "MISS-B",
          model_name: "Missing B",
          model_discounted_price: 29,
          model_quantity_purchased: 1
        }
      ],
      escrowItems: [
        {
          item_id: 550077,
          model_id: 901,
          item_name: "Fallback Pack",
          model_sku: "MISS-A",
          model_name: "Missing A",
          quantity_purchased: 1,
          discounted_price: 18
        }
      ]
    })
  ]);

  assert.equal(rows.length, 2);
  assert.equal(new Set(rows.map((row) => row["SKU Reference No."])).size, 2);

  const firstRow = getRowBySku(rows, "MISS-A");
  const secondRow = getRowBySku(rows, "MISS-B");
  assert.equal(firstRow["Variation Name"], "Missing A");
  assert.equal(firstRow["Deal Price"], 18);
  assert.equal(secondRow["Variation Name"], "Missing B");
  assert.equal(secondRow["Deal Price"], 29);
});

test("flattenShopeeSellerExportRows keeps escrow bucket columns empty when escrow missing", () => {
  const discovery = {
    platform: "shopee",
    shopId: "sp_shop_02",
    rawOrder: {
      order_sn: "ORDER_NO_ESCROW",
      recipient_address: {
        name: "Receiver B"
      }
    },
    rawPackageItems: [
      {
        item_id: 11,
        item_name: "Item A",
        model_sku: "SKU-A",
        model_quantity_purchased: 1
      }
    ],
    rawEscrow: null
  };

  const [row] = flattenShopeeSellerExportRows([discovery]);
  for (const column of SHOPEE_SELLER_EXPORT_COLUMN_SPECS) {
    if (column.bucket === "escrow") {
      assert.equal(row[column.key], "");
    }
  }
});

test("formatShopeeDateTime handles epoch, blank values, and preformatted string", () => {
  const formatted = formatShopeeDateTime(1712400000);
  assert.match(formatted, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  assert.equal(formatShopeeDateTime(null), "");
  assert.equal(formatShopeeDateTime(0), "");
  assert.equal(formatShopeeDateTime("2026-04-08 12:30"), "2026-04-08 12:30");
});

test("mapShopeeOrderStatusForExport maps PROCESSED to completed", () => {
  assert.equal(mapShopeeOrderStatusForExport("PROCESSED"), "completed");
  assert.equal(mapShopeeOrderStatusForExport("processed"), "completed");
  assert.equal(mapShopeeOrderStatusForExport(" Processed "), "completed");
});

test("mapShopeeOrderStatusForExport passes other statuses through unchanged", () => {
  assert.equal(mapShopeeOrderStatusForExport("READY_TO_SHIP"), "READY_TO_SHIP");
  assert.equal(mapShopeeOrderStatusForExport("CANCELLED"), "CANCELLED");
  assert.equal(mapShopeeOrderStatusForExport("SHIPPED"), "SHIPPED");
  assert.equal(mapShopeeOrderStatusForExport("Shipped"), "Shipped");
  assert.equal(mapShopeeOrderStatusForExport(""), "");
  assert.equal(mapShopeeOrderStatusForExport(null), "");
  assert.equal(mapShopeeOrderStatusForExport(undefined), "");
});

test("flattenShopeeSellerExportRows applies status mapping in Order Status column", () => {
  const rows = flattenShopeeSellerExportRows([
    {
      platform: "shopee",
      shopId: "sp_test",
      orderId: "ORDER-X",
      marketplaceStatusAfter: "PROCESSED",
      rawOrder: { order_sn: "ORDER-X", order_status: "PROCESSED", item_list: [{ item_id: 1 }] },
      rawPackageItems: [
        { item_id: 1, item_name: "X", model_sku: "SKU-X", model_quantity_purchased: 1 }
      ],
      rawEscrow: {}
    },
    {
      platform: "shopee",
      shopId: "sp_test",
      orderId: "ORDER-Y",
      marketplaceStatusAfter: "CANCELLED",
      rawOrder: { order_sn: "ORDER-Y", order_status: "CANCELLED", item_list: [{ item_id: 2 }] },
      rawPackageItems: [
        { item_id: 2, item_name: "Y", model_sku: "SKU-Y", model_quantity_purchased: 1 }
      ],
      rawEscrow: {}
    }
  ]);
  assert.equal(rows.length, 2);
  assert.equal(rows[0]["Order Status"], "completed");
  assert.equal(rows[1]["Order Status"], "CANCELLED");
});
