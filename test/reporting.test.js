const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ExcelJS = require("exceljs");

const {
  buildDiscoveryReport,
  buildLazadaSellerExport,
  buildLazadaSellerExportFileInfo,
  buildDiscoveryReportFileInfo,
  buildShopeeSellerExport,
  buildShopeeSellerExportFileInfo
} = require("../src/reporting");
const {
  LAZADA_SELLER_EXPORT_HEADERS,
  LAZADA_SELLER_EXPORT_TEXT_COLUMN_KEYS
} = require("../src/platforms/lazadaSellerExport");
const { SHOPEE_SELLER_EXPORT_HEADERS } = require("../src/platforms/shopeeSellerExport");
const { toLocalDateId, toDateTimeIdsInTimezone } = require("../src/utils/time");

function getColumnIndexByHeader(sheet, header) {
  const headerRow = sheet.getRow(1);
  for (let index = 1; index <= headerRow.cellCount; index += 1) {
    if (headerRow.getCell(index).value === header) {
      return index;
    }
  }
  throw new Error(`Header not found: ${header}`);
}

test("buildDiscoveryReport writes discovery workbook with raw lazada details", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shipping-worker-report-"));
  const now = new Date();
  const todayIso = now.toISOString();
  const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
  const discoveries = [
    {
      platform: "lazada",
      shopId: "lz_shop_02",
      shopName: "Marketing Shop",
      region: "my",
      orderId: "123456",
      packageKey: "PKG-1",
      marketplaceStatusBefore: "pending",
      buyerName: "Buyer One",
      courier: "LEX",
      trackingNumber: "TRACK-1",
      itemSummary: "Test Item",
      skuSummary: "SKU-1",
      qtyTotal: 2,
      statusFilterApplied: null,
      orderCreatedAt: todayIso,
      orderUpdatedAt: todayIso,
      packageItemsCount: 1,
      discoveredAt: todayIso,
      rawOrder: {
        order_id: "123456",
        status: "pending",
        extra_field: "visible-in-orders-sheet"
      },
      rawPackageItems: [
        {
          order_item_id: 1,
          sku: "SKU-1",
          nested: {
            a: 1
          }
        }
      ]
    },
    {
      platform: "lazada",
      shopId: "lz_shop_01",
      shopName: "Old Shop",
      region: "my",
      orderId: "999999",
      packageKey: "PKG-OLD",
      marketplaceStatusBefore: "pending",
      buyerName: "Older",
      courier: "LEX",
      trackingNumber: "TRACK-OLD",
      itemSummary: "Old Item",
      skuSummary: "SKU-OLD",
      qtyTotal: 1,
      statusFilterApplied: "pending",
      orderCreatedAt: yesterday,
      orderUpdatedAt: yesterday,
      packageItemsCount: 1,
      discoveredAt: yesterday,
      rawOrder: {
        order_id: "999999",
        status: "pending",
        extra_field: "should-be-filtered-out"
      },
      rawPackageItems: [
        {
          order_item_id: 2,
          sku: "SKU-OLD"
        }
      ]
    }
  ];

  const report = await buildDiscoveryReport({
    discoveries,
    reportOutputDir: dir,
    summary: {
      runId: "run-1",
      shopsEnabled: 1,
      marketplaceWriteEnabled: false,
      discovered: 1
    },
    config: {
      processLimitPerRun: 200,
      discoveryWindowHours: 720,
      discoveryReportOutputDir: dir
    }
  });

  const expectedDiscoveryFile = buildDiscoveryReportFileInfo({
    reportOutputDir: dir,
    reportDateId: toLocalDateId(now)
  });
  assert.ok(fs.existsSync(report.filePath));
  assert.equal(path.basename(report.filePath), expectedDiscoveryFile.fileName);
  assert.equal(report.rowCount, 1);
  assert.equal(report.reportDateId, toLocalDateId(now));

  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(report.filePath);

  assert.deepEqual(workbook.worksheets.map((sheet) => sheet.name), [
    "Meta",
    "Packages",
    "OrdersRaw",
    "PackageItemsRaw"
  ]);

  const packagesSheet = workbook.getWorksheet("Packages");
  assert.equal(packagesSheet.rowCount, 2);
  assert.equal(packagesSheet.getRow(2).getCell(getColumnIndexByHeader(packagesSheet, "Order ID")).value, "123456");
  assert.equal(
    packagesSheet.getRow(2).getCell(getColumnIndexByHeader(packagesSheet, "Package Items JSON")).value,
    '[{"order_item_id":1,"sku":"SKU-1","nested":{"a":1}}]'
  );

  const ordersSheet = workbook.getWorksheet("OrdersRaw");
  assert.equal(ordersSheet.rowCount, 2);
  assert.equal(
    ordersSheet.getRow(2).getCell(getColumnIndexByHeader(ordersSheet, "extra_field")).value,
    "visible-in-orders-sheet"
  );

  const itemsSheet = workbook.getWorksheet("PackageItemsRaw");
  assert.equal(itemsSheet.rowCount, 2);
  assert.equal(itemsSheet.getRow(2).getCell(getColumnIndexByHeader(itemsSheet, "sku")).value, "SKU-1");
  assert.equal(
    itemsSheet.getRow(2).getCell(getColumnIndexByHeader(itemsSheet, "nested")).value,
    '{"a":1}'
  );
});

test("seller export filenames use cycle-start HHMM in Asia/Kuala_Lumpur", () => {
  const cases = [
    {
      cycleStartedAt: "2026-09-12T05:00:00.000Z",
      expectedDateId: "20260912",
      expectedTimeId: "1300"
    },
    {
      cycleStartedAt: "2026-09-12T06:00:00.000Z",
      expectedDateId: "20260912",
      expectedTimeId: "1400"
    },
    {
      cycleStartedAt: "2026-09-14T01:00:00.000Z",
      expectedDateId: "20260914",
      expectedTimeId: "0900"
    },
    {
      cycleStartedAt: "2026-09-14T06:00:00.000Z",
      expectedDateId: "20260914",
      expectedTimeId: "1400"
    }
  ];

  for (const testCase of cases) {
    const lazada = buildLazadaSellerExportFileInfo({
      shopId: "DemoShopE",
      reportOutputDir: "/tmp/reports",
      cycleStartedAt: testCase.cycleStartedAt
    });
    const shopee = buildShopeeSellerExportFileInfo({
      shopId: "sp_demo_e",
      reportOutputDir: "/tmp/reports",
      cycleStartedAt: testCase.cycleStartedAt
    });

    assert.equal(
      lazada.fileName,
      `LazadaSellerExport_DemoShopE_${testCase.expectedDateId}_(${testCase.expectedTimeId}).xlsx`
    );
    assert.equal(
      shopee.fileName,
      `ShopeeSellerExport_sp_demo_e_${testCase.expectedDateId}_(${testCase.expectedTimeId}).xlsx`
    );
  }
});

test("seller export file info rejects missing or invalid cycleStartedAt", () => {
  for (const buildFileInfo of [
    buildLazadaSellerExportFileInfo,
    buildShopeeSellerExportFileInfo
  ]) {
    for (const cycleStartedAt of [undefined, null, "not-a-date"]) {
      assert.throws(
        () =>
          buildFileInfo({
            shopId: "shop",
            reportOutputDir: "/tmp/reports",
            cycleStartedAt
          }),
        /requires a valid cycleStartedAt/
      );
    }
  }
});

test("buildLazadaSellerExport writes seller-center-like workbook with fixed headers", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shipping-worker-seller-export-"));
  const now = new Date();
  const todayIso = now.toISOString();
  const yesterdayIso = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
  const discoveries = [
    {
      platform: "lazada",
      shopId: "DemoShopB",
      orderCreatedAt: todayIso,
      rawOrder: {
        order_id: "ORDER-1001",
        order_type: "NORMAL",
        guarantee: false,
        delivery_type: "STANDARD",
        created_at: "18 Mar 2026 03:06",
        updated_at: "18 Mar 2026 13:04",
        invoice_required: false,
        customer_name: "Test Buyer",
        payment_method: "GN_TNG_EBANK",
        status: "ready_to_ship",
        premium: false,
        tax_invoice_requested: false,
        address_shipping: {
          full_name: "Jane D***",
          address1: "Jalan Contoh 1",
          city: "Kuala Lumpur",
          postcode: 50000,
          country: "Malaysia"
        },
        address_billing: {
          full_name: "Jane D***",
          address1: "Jalan Contoh 1",
          city: "Kuala Lumpur",
          postcode: "5***0",
          country: "Malaysia"
        }
      },
      rawPackageItems: [
        {
          order_item_id: 10010001,
          shop_sku: "1000000001_MY-10000000001",
          sku: "DEMO08ML",
          paid_price: 67.08,
          unit_price: 80,
          voucher_seller: 2.43,
          shipping_fee: 0.1,
          name: "Demo Cat Flea Treatment 4x0.8ml",
          shipment_provider: "LEX MY",
          shipment_type_name: "dropshipping",
          shipping_provider_type: "STANDARD",
          tracking_code: "MYDEMO00000001",
          status: "ready_to_ship"
        }
      ]
    },
    {
      platform: "lazada",
      shopId: "DemoShopB",
      orderCreatedAt: yesterdayIso,
      orderUpdatedAt: todayIso,
      rawOrder: {
        order_id: "ORDER-OLD"
      },
      rawPackageItems: [
        {
          order_item_id: 20020002
        }
      ]
    },
    {
      platform: "lazada",
      shopId: "DemoShopE",
      orderCreatedAt: todayIso,
      rawOrder: {
        order_id: "ORDER-DEMOSHOPE"
      },
      rawPackageItems: [
        {
          order_item_id: 30030003
        }
      ]
    }
  ];

  const report = await buildLazadaSellerExport({
    shopId: "DemoShopB",
    discoveries,
    reportOutputDir: dir,
    cycleStartedAt: now
  });

  assert.ok(report);
  const expectedFileInfo = buildLazadaSellerExportFileInfo({
    shopId: "DemoShopB",
    reportOutputDir: dir,
    cycleStartedAt: now
  });
  assert.ok(fs.existsSync(report.filePath));
  assert.equal(path.basename(report.filePath), expectedFileInfo.fileName);
  assert.equal(path.dirname(report.filePath), expectedFileInfo.outputDir);
  assert.equal(report.rowCount, 2);
  assert.equal(report.reportDateId, toDateTimeIdsInTimezone(now).dateId);

  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(report.filePath);
  const sheet = workbook.getWorksheet("sheet1");
  assert.ok(sheet);

  const headerRow = sheet.getRow(1);
  const headers = [];
  for (let index = 1; index <= headerRow.cellCount; index += 1) {
    headers.push(headerRow.getCell(index).value);
  }
  assert.deepEqual(headers, LAZADA_SELLER_EXPORT_HEADERS);
  assert.equal(sheet.autoFilter, undefined);

  const dataRow = sheet.getRow(2);
  const orderItemIdCell = dataRow.getCell(getColumnIndexByHeader(sheet, "orderItemId"));
  const lazadaIdCell = dataRow.getCell(getColumnIndexByHeader(sheet, "lazadaId"));
  const orderNumberCell = dataRow.getCell(getColumnIndexByHeader(sheet, "orderNumber"));
  assert.equal(orderItemIdCell.value, "10010001");
  assert.equal(lazadaIdCell.value, "10010001");
  assert.equal(orderNumberCell.value, "ORDER-1001");
  assert.equal(orderItemIdCell.numFmt, "@");
  assert.equal(lazadaIdCell.numFmt, "@");
  assert.equal(orderNumberCell.numFmt, "@");
  assert.deepEqual(LAZADA_SELLER_EXPORT_TEXT_COLUMN_KEYS, ["orderItemId", "lazadaId", "orderNumber"]);
  assert.equal(dataRow.getCell(getColumnIndexByHeader(sheet, "Guarantee")).value, "non-Guarantee");
  assert.equal(dataRow.getCell(getColumnIndexByHeader(sheet, "invoiceRequired")).value, "No");
  assert.equal(dataRow.getCell(getColumnIndexByHeader(sheet, "taxInvoiceRequested")).value, false);
  assert.equal(dataRow.getCell(getColumnIndexByHeader(sheet, "payMethod")).value, "GN_TNG_EBANK");
  assert.equal(dataRow.getCell(getColumnIndexByHeader(sheet, "sellerSku")).value, "DEMO08ML");
  assert.equal(
    dataRow.getCell(getColumnIndexByHeader(sheet, "lazadaSku")).value,
    "1000000001_MY-10000000001"
  );
  assert.equal(dataRow.getCell(getColumnIndexByHeader(sheet, "sellerDiscountTotal")).value, "-2.43");
  assert.equal(dataRow.getCell(getColumnIndexByHeader(sheet, "trackingCode")).value, "MYDEMO00000001");
  assert.equal(dataRow.getCell(getColumnIndexByHeader(sheet, "status")).value, "ready_to_ship");

  const carryOverRow = sheet.getRow(3);
  assert.equal(
    carryOverRow.getCell(getColumnIndexByHeader(sheet, "orderItemId")).value,
    "20020002"
  );
  assert.equal(
    carryOverRow.getCell(getColumnIndexByHeader(sheet, "orderNumber")).value,
    "ORDER-OLD"
  );
});

test(
  "buildLazadaSellerExport includes carry-over orders created on previous days (matches Shopee behavior)",
  async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shipping-worker-lazada-carryover-"));
    const now = new Date();
    const todayIso = now.toISOString();
    const yesterdayIso = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
    const twoDaysAgoIso = new Date(now.getTime() - 2 * 24 * 60 * 60 * 1000).toISOString();

    // Simulate a carry-over scenario: order from 2 days ago carried over through multiple batches,
    // plus a yesterday order, plus a fresh order from today.
    const discoveries = [
      {
        platform: "lazada",
        shopId: "DemoShopE",
        orderCreatedAt: twoDaysAgoIso,
        orderUpdatedAt: yesterdayIso,
        discoveredAt: todayIso,
        rawOrder: {
          order_id: "ORDER-CARRYOVER",
          created_at: twoDaysAgoIso
        },
        rawPackageItems: [{ order_item_id: 99990001 }]
      },
      {
        platform: "lazada",
        shopId: "DemoShopE",
        orderCreatedAt: yesterdayIso,
        discoveredAt: todayIso,
        rawOrder: {
          order_id: "ORDER-YESTERDAY",
          created_at: yesterdayIso
        },
        rawPackageItems: [{ order_item_id: 99990002 }]
      },
      {
        platform: "lazada",
        shopId: "DemoShopE",
        orderCreatedAt: todayIso,
        rawOrder: {
          order_id: "ORDER-FRESH",
          created_at: todayIso
        },
        rawPackageItems: [{ order_item_id: 99990003 }]
      }
    ];

    const report = await buildLazadaSellerExport({
      shopId: "DemoShopE",
      discoveries,
      reportOutputDir: dir,
      cycleStartedAt: now
    });

    assert.ok(report, "buildLazadaSellerExport must return a report when discoveries exist");
    assert.equal(
      report.rowCount,
      3,
      "All discovered orders must be included regardless of orderCreatedAt (carry-over behavior)"
    );

    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.readFile(report.filePath);
    const sheet = workbook.getWorksheet("sheet1");
    assert.ok(sheet);

    const orderNumbers = new Set();
    for (let rowIndex = 2; rowIndex <= 4; rowIndex += 1) {
      orderNumbers.add(
        sheet.getRow(rowIndex).getCell(getColumnIndexByHeader(sheet, "orderNumber")).value
      );
    }
    assert.ok(orderNumbers.has("ORDER-CARRYOVER"), "carry-over order must be present");
    assert.ok(orderNumbers.has("ORDER-YESTERDAY"), "yesterday order must be present");
    assert.ok(orderNumbers.has("ORDER-FRESH"), "today order must be present");
  }
);

test("buildShopeeSellerExport produces sheet with no auto-filter and PROCESSED -> completed", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shipping-worker-shopee-export-"));
  const discoveries = [
    {
      platform: "shopee",
      shopId: "sp_test",
      orderId: "ORDER-Z",
      marketplaceStatusAfter: "PROCESSED",
      trackingNumber: "SPX-TEST-1",
      rawOrder: {
        order_sn: "ORDER-Z",
        order_status: "PROCESSED",
        create_time: 1712400000,
        item_list: [{ item_id: 1 }],
        recipient_address: { name: "Receiver", phone: "0123", full_address: "Addr" }
      },
      rawPackageItems: [
        { item_id: 1, item_name: "Item Z", model_sku: "SKU-Z", model_quantity_purchased: 1 }
      ],
      rawEscrow: {}
    }
  ];

  const report = await buildShopeeSellerExport({
    shopId: "sp_test",
    discoveries,
    reportOutputDir: dir,
    cycleStartedAt: "2026-09-14T01:00:00.000Z"
  });

  assert.ok(report);
  assert.ok(fs.existsSync(report.filePath));

  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(report.filePath);
  const sheet = workbook.getWorksheet("orders");
  assert.ok(sheet);

  // No auto-filter on the Shopee export sheet
  assert.equal(sheet.autoFilter, undefined);

  // Headers in row 1, data in row 2
  const headerRow = sheet.getRow(1);
  assert.equal(headerRow.getCell(1).value, SHOPEE_SELLER_EXPORT_HEADERS[0]);
  assert.equal(headerRow.getCell(2).value, SHOPEE_SELLER_EXPORT_HEADERS[1]);

  const dataRow = sheet.getRow(2);
  assert.equal(dataRow.getCell(1).value, "ORDER-Z");
  assert.equal(dataRow.getCell(2).value, "completed");
});
