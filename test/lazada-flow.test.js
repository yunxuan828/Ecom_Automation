const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { JOB_STATES } = require("../src/constants");
const { classifyError } = require("../src/utils/retry");
const {
  discoverLazadaPackages,
  processLazadaJob,
  uploadMergedAwbForShop,
  finalizePreparedLazadaJob,
  __internal: { resolveLazadaOrderAction, toPostPackError, LAZADA_POST_PACK_MAX_RETRIES }
} = require("../src/platforms/lazadaFlow");

function createLogger(entries = []) {
  const record = (level) => (message, meta) => entries.push({ level, message, meta });
  return { entries, info: record("info"), warn: record("warn"), error: record("error") };
}

function createDbApi() {
  const stateUpdates = [];
  const skipped = [];
  const shipmentDocs = [];
  const reportRows = [];
  return {
    stateUpdates,
    skipped,
    shipmentDocs,
    reportRows,
    updateJobState(_db, jobKey, nextState, patch) {
      stateUpdates.push({ jobKey, nextState, patch: patch || {} });
    },
    markJobSkipped(_db, jobKey, reason, skipState) {
      skipped.push({ jobKey, reason, skipState });
    },
    upsertShipmentDocument(_db, payload) {
      shipmentDocs.push(payload);
    },
    upsertReportRow(_db, payload) {
      reportRows.push(payload);
    }
  };
}

function createJob(overrides = {}) {
  return {
    job_key: "lazada:DemoShopA:ORDER-1",
    platform: "lazada",
    shop_id: "DemoShopA",
    order_id: "ORDER-1",
    package_key: "ORDER-1",
    state: JOB_STATES.DISCOVERED,
    marketplace_status_before: "pending",
    buyer_name: "Buyer",
    courier: null,
    tracking_number: null,
    retry_count: 0,
    ...overrides
  };
}

function awbPayload(label, extra = {}) {
  return {
    code: "0",
    result: {
      data: {
        file: Buffer.from(`%PDF-${label}`, "utf8").toString("base64"),
        doc_type: "PDF",
        document_id: `doc-${label}`,
        ...extra
      }
    }
  };
}

function packedEntry(orderItemId, overrides = {}) {
  return {
    order_item_id: String(orderItemId),
    item_err_code: "0",
    package_id: "FP001",
    tracking_number: "MYTRK001",
    shipment_provider: "LEX MY",
    retry: "false",
    ...overrides
  };
}

// Client whose write endpoints fail loudly unless a test overrides them.
function createClient(overrides = {}) {
  return {
    async refreshAccessTokenIfNeeded() {},
    async getOrderItems() {
      throw new Error("getOrderItems not stubbed");
    },
    async getShipmentProviders() {
      throw new Error("getShipmentProviders must not be called");
    },
    async fulfillPack() {
      throw new Error("fulfillPack must not be called");
    },
    async packageReadyToShip() {
      throw new Error("packageReadyToShip must not be called");
    },
    async getPackageDocumentByPackages() {
      throw new Error("getPackageDocumentByPackages must not be called");
    },
    ...overrides
  };
}

async function runProcess({ client, dbApi = createDbApi(), job = createJob(), logger = createLogger(), repackedAlerts }) {
  const result = await processLazadaJob({
    job,
    shop: { id: "DemoShopA", awbDocType: "PDF" },
    client,
    db: {},
    dbApi,
    config: {},
    logger,
    repackedAlerts
  });
  return { result, dbApi, logger };
}

async function captureRejection(promise) {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected promise to reject");
}

async function withImmediateTimers(fn) {
  const originalSetTimeout = global.setTimeout;
  global.setTimeout = (callback, _ms, ...args) => {
    callback(...args);
    return 0;
  };
  try {
    await fn();
  } finally {
    global.setTimeout = originalSetTimeout;
  }
}

test("discoverLazadaPackages yields one row per order carrying every item", async () => {
  const getOrdersCalls = [];
  const client = createClient({
    async getOrders(args) {
      getOrdersCalls.push(args);
      return args.offset === 0
        ? [{ order_id: 1001, status: "pending", created_at: "2026-09-22 10:00:00 +0800", customer_first_name: "Ann" }]
        : [];
    },
    async getOrderItems(orderId) {
      assert.equal(orderId, 1001);
      return [
        { order_item_id: 1, status: "pending", name: "Item A", shop_sku: "SKU-A", quantity: 1, shipment_provider: "LEX MY" },
        { order_item_id: 2, status: "pending", name: "Item B", shop_sku: "SKU-B", quantity: 2, shipment_provider: "LEX MY" }
      ];
    }
  });

  const rows = await discoverLazadaPackages({
    shop: { id: "DemoShopA", shopName: "DemoShopA", statusFilter: "pending" },
    client,
    config: { discoveryWindowHours: 72, processLimitPerRun: 200 },
    logger: createLogger()
  });

  assert.equal(getOrdersCalls.length, 1);
  assert.equal(getOrdersCalls[0].status, "pending");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].orderId, "1001");
  assert.equal(rows[0].packageKey, "1001");
  assert.equal(rows[0].packageItemsCount, 2);
  assert.equal(rows[0].rawPackageItems.length, 2);
  assert.equal(rows[0].qtyTotal, 3);
  assert.equal(rows[0].itemSummary, "Item A | Item B");
  assert.equal(rows[0].courier, "LEX MY");
  assert.equal(rows[0].buyerName, "Ann");
});

test("resolveLazadaOrderAction follows the official order status flow", () => {
  assert.equal(resolveLazadaOrderAction(["pending"]).action, "pack");
  assert.equal(resolveLazadaOrderAction(["pending", "canceled"]).action, "pack");
  assert.equal(resolveLazadaOrderAction(["packed"]).action, "awb_and_rts");
  assert.deepEqual(resolveLazadaOrderAction(["ready_to_ship_pending"]), { action: "awb_only", shipped: false });
  assert.deepEqual(resolveLazadaOrderAction(["shipped", "ready_to_ship"]), { action: "awb_only", shipped: true });
  assert.equal(resolveLazadaOrderAction(["repacked", "pending"]).action, "repacked");
  assert.deepEqual(resolveLazadaOrderAction(["canceled", "cancelled"]), {
    action: "skip",
    skipState: JOB_STATES.SKIPPED_CANCELLED,
    reason: "Order is canceled at pre-flight"
  });
  assert.deepEqual(resolveLazadaOrderAction(["delivered", "canceled"]), {
    action: "skip",
    skipState: JOB_STATES.SKIPPED_ALREADY_SHIPPED,
    reason: "Order already delivered at pre-flight"
  });
  assert.equal(resolveLazadaOrderAction(["failed_delivery"]).skipState, JOB_STATES.SKIPPED_ALREADY_SHIPPED);
  const mixed = resolveLazadaOrderAction(["pending", "packed"]);
  assert.equal(mixed.action, "skip");
  assert.equal(mixed.skipState, JOB_STATES.SKIPPED);
  assert.match(mixed.reason, /Unsupported Lazada item status mix.*pending, packed/);
  assert.equal(resolveLazadaOrderAction(["unpaid"]).skipState, JOB_STATES.SKIPPED);
});

test("processLazadaJob packs a pending order through the new fulfillment API and prepares the AWB", async () => {
  const calls = [];
  const client = createClient({
    async getOrderItems(orderId) {
      calls.push(["getOrderItems", orderId]);
      return [
        { order_item_id: 101, status: "pending", name: "Item A", shop_sku: "SKU-A", quantity: 1 },
        { order_item_id: 102, status: "pending", name: "Item B", shop_sku: "SKU-B", quantity: 2 }
      ];
    },
    async getShipmentProviders(args) {
      calls.push(["getShipmentProviders", args]);
      return { platform_default: 1, shipment_providers: [], shipping_allocate_type: "TFS" };
    },
    async fulfillPack(args) {
      calls.push(["fulfillPack", args]);
      return {
        pack_order_list: [{ order_id: "ORDER-1", order_item_list: [packedEntry(101), packedEntry(102)] }]
      };
    },
    async getPackageDocumentByPackages(args) {
      calls.push(["getPackageDocumentByPackages", args]);
      return awbPayload("one");
    }
  });

  const { result, dbApi } = await runProcess({ client });

  assert.equal(result.kind, "lazada_prepared_awb");
  assert.equal(result.packageId, "FP001");
  assert.deepEqual(result.packageIds, ["FP001"]);
  assert.deepEqual(result.orderItemIds, [101, 102]);
  assert.equal(result.finalTrackingNumber, "MYTRK001");
  assert.equal(result.finalShipmentProvider, "LEX MY");
  assert.equal(result.marketplaceDocId, "doc-one");
  assert.equal(result.skipReadyToShip, false);
  assert.equal(result.itemSummary.qtyTotal, 3);
  assert.deepEqual(
    calls.map((entry) => entry[0]),
    ["getOrderItems", "getShipmentProviders", "fulfillPack", "getPackageDocumentByPackages"]
  );
  assert.deepEqual(calls[1][1], { orderId: "ORDER-1", orderItemIds: [101, 102] });
  assert.deepEqual(calls[2][1], { orderId: "ORDER-1", orderItemIds: [101, 102], shippingAllocateType: "TFS" });
  assert.deepEqual(calls[3][1], { packages: [{ package_id: "FP001" }], docType: "PDF" });
  assert.deepEqual(
    dbApi.stateUpdates.map((entry) => [entry.nextState, entry.patch.trackingNumber, entry.patch.courier]),
    [
      [JOB_STATES.DOC_REQUESTED, "MYTRK001", "LEX MY"],
      [JOB_STATES.DOC_READY, "MYTRK001", "LEX MY"]
    ]
  );
  assert.deepEqual(dbApi.skipped, []);
});

test("processLazadaJob packs only the non-canceled items of a partially cancelled order", async () => {
  let packArgs = null;
  const client = createClient({
    async getOrderItems() {
      return [
        { order_item_id: 101, status: "canceled", name: "Gone", shop_sku: "SKU-A", quantity: 1 },
        { order_item_id: 102, status: "pending", name: "Item B", shop_sku: "SKU-B", quantity: 1 }
      ];
    },
    async getShipmentProviders() {
      return { platform_default: "1", shipping_allocate_type: "TFS" };
    },
    async fulfillPack(args) {
      packArgs = args;
      return { pack_order_list: [{ order_id: "ORDER-1", order_item_list: [packedEntry(102)] }] };
    },
    async getPackageDocumentByPackages() {
      return awbPayload("partial");
    }
  });

  const { result } = await runProcess({ client });

  assert.deepEqual(packArgs.orderItemIds, [102]);
  assert.deepEqual(result.orderItemIds, [102]);
  assert.equal(result.itemSummary.itemSummary, "Item B");
});

test("processLazadaJob resumes a packed order without packing again", async () => {
  const calls = [];
  const client = createClient({
    async getOrderItems() {
      calls.push("getOrderItems");
      return [
        {
          order_item_id: 201,
          status: "packed",
          package_id: "FP002",
          tracking_code: "MYTRK002",
          shipment_provider: "NinjaVanMY",
          name: "Prepared",
          shop_sku: "SKU-201",
          quantity: 1
        }
      ];
    },
    async getPackageDocumentByPackages(args) {
      calls.push("getPackageDocumentByPackages");
      assert.deepEqual(args.packages, [{ package_id: "FP002" }]);
      return awbPayload("resume");
    }
  });

  const { result, dbApi } = await runProcess({
    client,
    job: createJob({ state: JOB_STATES.FAILED_RETRYABLE, retry_count: 1, courier: "NinjaVanMY", tracking_number: "MYTRK002" })
  });

  assert.deepEqual(calls, ["getOrderItems", "getPackageDocumentByPackages"]);
  assert.equal(result.packageId, "FP002");
  assert.equal(result.finalTrackingNumber, "MYTRK002");
  assert.equal(result.finalShipmentProvider, "NinjaVanMY");
  assert.equal(result.skipReadyToShip, false);
  assert.deepEqual(dbApi.skipped, []);
});

test("processLazadaJob fetches the AWB but skips RTS for an order that is already ready_to_ship", async () => {
  const client = createClient({
    async getOrderItems() {
      return [
        { order_item_id: 301, status: "ready_to_ship_pending", package_id: "FP003", tracking_code: "MYTRK003", shipment_provider: "LEX MY", name: "Manual", shop_sku: "SKU-301", quantity: 1 }
      ];
    },
    async getPackageDocumentByPackages() {
      return awbPayload("rts-done");
    }
  });

  const { result } = await runProcess({ client });

  assert.equal(result.skipReadyToShip, true);
  assert.equal(result.packageId, "FP003");
});

test("processLazadaJob skips canceled, finished and unsupported orders at pre-flight without writing", async () => {
  const cases = [
    { statuses: ["canceled", "canceled"], skipState: JOB_STATES.SKIPPED_CANCELLED, reason: /canceled at pre-flight/ },
    { statuses: ["delivered"], skipState: JOB_STATES.SKIPPED_ALREADY_SHIPPED, reason: /already delivered/ },
    { statuses: ["pending", "packed"], skipState: JOB_STATES.SKIPPED, reason: /Unsupported Lazada item status mix/ }
  ];
  for (const entry of cases) {
    const client = createClient({
      async getOrderItems() {
        return entry.statuses.map((status, index) => ({ order_item_id: 400 + index, status, name: "X", quantity: 1 }));
      }
    });
    const { result, dbApi } = await runProcess({ client });
    assert.equal(result, null, entry.statuses.join());
    assert.equal(dbApi.skipped.length, 1, entry.statuses.join());
    assert.equal(dbApi.skipped[0].jobKey, "lazada:DemoShopA:ORDER-1");
    assert.equal(dbApi.skipped[0].skipState, entry.skipState, entry.statuses.join());
    assert.match(dbApi.skipped[0].reason, entry.reason);
    assert.deepEqual(dbApi.stateUpdates, []);
  }
});

test("processLazadaJob alerts on repacked orders and leaves the job untouched", async () => {
  const client = createClient({
    async getOrderItems() {
      return [{ order_item_id: 501, status: "repacked", name: "Repack me", quantity: 1 }];
    }
  });
  const repackedAlerts = [];
  const job = createJob({ state: JOB_STATES.DISCOVERED, updated_at: "2026-09-22T01:00:00.000Z" });

  const { result, dbApi, logger } = await runProcess({ client, job, repackedAlerts });

  assert.equal(result, null);
  assert.deepEqual(repackedAlerts, [
    {
      shopId: "DemoShopA",
      orderId: "ORDER-1",
      orderStatus: "repacked",
      jobKey: "lazada:DemoShopA:ORDER-1",
      jobState: JOB_STATES.DISCOVERED,
      jobUpdatedAt: "2026-09-22T01:00:00.000Z"
    }
  ]);
  assert.deepEqual(dbApi.skipped, []);
  assert.deepEqual(dbApi.stateUpdates, []);
  assert.equal(logger.entries.filter((entry) => entry.level === "warn").length, 1);

  // Without a collector the job is still left alone.
  const second = await runProcess({ client, job });
  assert.equal(second.result, null);
  assert.deepEqual(second.dbApi.skipped, []);
});

test("processLazadaJob refuses to pack when the seller must choose the shipment provider", async () => {
  let packCalls = 0;
  const client = createClient({
    async getOrderItems() {
      return [{ order_item_id: 601, status: "pending", name: "X", quantity: 1 }];
    },
    async getShipmentProviders() {
      return { platform_default: 0, shipment_providers: [{ name: "J&T", provider_code: "jnt" }], shipping_allocate_type: "TFS" };
    },
    async fulfillPack() {
      packCalls += 1;
    }
  });

  const dbApi = createDbApi();
  const error = await captureRejection(runProcess({ client, dbApi }));

  assert.match(error.message, /seller-chosen shipment provider \(platform_default=0\)/);
  assert.match(error.message, /J&T/);
  assert.equal(classifyError(error).retryable, false);
  assert.equal(packCalls, 0);
  assert.deepEqual(dbApi.stateUpdates, []);
});

test("processLazadaJob passes pre-pack failures through unchanged", async () => {
  const transient = new Error("Lazada fulfillment error 700024 on /order/fulfill/pack: failed get lock,pls try later");
  transient.code = "700024";
  transient.retryable = true;
  const dbApi = createDbApi();
  const client = createClient({
    async getOrderItems() {
      return [{ order_item_id: 701, status: "pending", name: "X", quantity: 1 }];
    },
    async getShipmentProviders() {
      return { platform_default: 1, shipping_allocate_type: "TFS" };
    },
    async fulfillPack() {
      throw transient;
    }
  });

  const error = await captureRejection(runProcess({ client, dbApi }));

  assert.equal(error, transient);
  assert.deepEqual(dbApi.stateUpdates, []);
});

test("processLazadaJob surfaces per-item pack failures as non-retryable before any state change", async () => {
  const dbApi = createDbApi();
  const client = createClient({
    async getOrderItems() {
      return [{ order_item_id: 801, status: "pending", name: "X", quantity: 1 }];
    },
    async getShipmentProviders() {
      return { platform_default: 1, shipping_allocate_type: "TFS" };
    },
    async fulfillPack() {
      return {
        pack_order_list: [
          {
            order_id: "ORDER-1",
            order_item_list: [
              packedEntry(801, { item_err_code: "700026", msg: "item current status not allow to pack", package_id: undefined, tracking_number: undefined })
            ]
          }
        ]
      };
    }
  });

  const error = await captureRejection(runProcess({ client, dbApi }));

  assert.match(error.message, /\/order\/fulfill\/pack item failure: 801: 700026 item current status not allow to pack/);
  assert.equal(error.code, "700026");
  assert.equal(classifyError(error).retryable, false);
  assert.deepEqual(dbApi.stateUpdates, []);
});

test("processLazadaJob keeps post-pack AWB failures retryable up to the cap", async () => {
  const boom = new Error("Lazada API error 500: document service unavailable");
  const buildClient = () =>
    createClient({
      async getOrderItems() {
        return [{ order_item_id: 901, status: "packed", package_id: "FP009", tracking_code: "MYTRK009", shipment_provider: "LEX MY", name: "X", quantity: 1 }];
      },
      async getPackageDocumentByPackages() {
        throw boom;
      }
    });
  assert.equal(classifyError(boom).retryable, false);

  const retryable = await captureRejection(runProcess({ client: buildClient(), job: createJob({ retry_count: 0 }) }));
  assert.equal(retryable.code, "LAZADA_POST_PACK_FAILED");
  assert.match(retryable.message, /order already packed, AWB\/RTS not completed yet: Lazada API error 500/);
  assert.equal(classifyError(retryable).retryable, true);

  const manual = await captureRejection(
    runProcess({ client: buildClient(), job: createJob({ retry_count: LAZADA_POST_PACK_MAX_RETRIES }) })
  );
  assert.equal(manual.code, "LAZADA_POST_PACK_FAILED");
  assert.match(manual.message, new RegExp(`still incomplete after ${LAZADA_POST_PACK_MAX_RETRIES} retries`));
  assert.equal(classifyError(manual).retryable, false);

  // Errors that are already retryable (e.g. DOCUMENT_NOT_READY) are passed through untouched.
  const alreadyRetryable = new Error("DOCUMENT_NOT_READY for job x");
  alreadyRetryable.retryable = true;
  assert.equal(toPostPackError(alreadyRetryable, createJob()), alreadyRetryable);
});

test("processLazadaJob marks a shipped order as already shipped when the AWB is gone", async () => {
  const client = createClient({
    async getOrderItems() {
      return [{ order_item_id: 1001, status: "shipped", package_id: "FP010", tracking_code: "MYTRK010", shipment_provider: "LEX MY", name: "X", quantity: 1 }];
    },
    async getPackageDocumentByPackages() {
      throw new Error("Lazada fulfillment error 600002 on /order/package/document/get: package already shipped");
    }
  });

  const { result, dbApi } = await runProcess({ client });

  assert.equal(result, null);
  assert.deepEqual(dbApi.skipped, [
    {
      jobKey: "lazada:DemoShopA:ORDER-1",
      reason: "Order already shipped at marketplace, AWB no longer retrievable from Lazada",
      skipState: JOB_STATES.SKIPPED_ALREADY_SHIPPED
    }
  ]);
});

test("processLazadaJob polls order items for the tracking number when pack does not return one", async () => {
  await withImmediateTimers(async () => {
    let itemReads = 0;
    const client = createClient({
      async getOrderItems() {
        itemReads += 1;
        if (itemReads === 1) {
          return [{ order_item_id: 1101, status: "pending", name: "X", quantity: 1 }];
        }
        return [
          { order_item_id: 1101, status: "packed", package_id: "FP011", tracking_code: itemReads >= 3 ? "MYTRK011" : null, shipment_provider: "LEX MY" }
        ];
      },
      async getShipmentProviders() {
        return { platform_default: 1, shipping_allocate_type: "TFS" };
      },
      async fulfillPack() {
        return { pack_order_list: [{ order_id: "ORDER-1", order_item_list: [packedEntry(1101, { package_id: "FP011", tracking_number: undefined, shipment_provider: undefined })] }] };
      },
      async getPackageDocumentByPackages() {
        return awbPayload("polled");
      }
    });

    const { result, dbApi } = await runProcess({ client });

    assert.equal(itemReads, 3);
    assert.equal(result.finalTrackingNumber, "MYTRK011");
    assert.equal(result.finalShipmentProvider, "LEX MY");
    assert.equal(dbApi.stateUpdates[0].nextState, JOB_STATES.DOC_REQUESTED);
    assert.equal(dbApi.stateUpdates[0].patch.trackingNumber, "MYTRK011");
  });
});

test("uploadMergedAwbForShop requests one batch document and uploads one shared PDF", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipping-worker-lazada-batch-awb-"));
  const awbTempDir = path.join(tempDir, "awb");
  const uploaded = [];
  const downloadCalls = [];
  let batchCalls = 0;

  const client = {
    async refreshAccessTokenIfNeeded() {},
    async getPackageDocumentByPackages({ packages, docType }) {
      batchCalls += 1;
      assert.equal(docType, "PDF");
      assert.deepEqual(packages, [
        { package_id: "PKG-A", order_item_ids: [301] },
        { package_id: "PKG-B", order_item_ids: [401, 402] },
        { package_id: "PKG-C", order_item_ids: [401, 402] }
      ]);
      return {
        code: "0",
        result: {
          data: {
            file: Buffer.from('<iframe src="https://example.com/wrapper.pdf"></iframe>', "utf8").toString("base64"),
            pdf_url: "https://example.com/merged-awb.pdf",
            doc_type: "PDF",
            document_id: "merged-doc-1"
          }
        }
      };
    },
    async downloadDocument(url) {
      downloadCalls.push(url);
      assert.equal(url, "https://example.com/merged-awb.pdf");
      return Buffer.from("%PDF-merged-awb", "utf8");
    }
  };

  const oneDriveClient = {
    async uploadFile(payload) {
      uploaded.push(payload);
      return { id: "onedrive-merged-1" };
    }
  };

  const runId = "run123";
  const result = await uploadMergedAwbForShop({
    shop: {
      id: "DemoShopE",
      awbDocType: "PDF"
    },
    client,
    preparedJobs: [
      {
        packageId: "PKG-A",
        orderItemIds: [301]
      },
      {
        // An order Lazada split into two packages carries every package id.
        packageId: "PKG-B",
        packageIds: ["PKG-B", "PKG-C"],
        orderItemIds: [401, 402]
      }
    ],
    oneDriveClient,
    config: {
      awbTempDir,
      oneDrive: {
        folderAwb: "/Orders/AirwayBills"
      }
    },
    logger: createLogger(),
    runId,
    cycleStartedAt: new Date("2026-09-23T01:00:00.000Z"),
    writtenMergedAwbPaths: new Set()
  });

  const expectedFileName = "20260923_(0900).pdf";
  const expectedLocalPath = path.resolve(awbTempDir, "DemoShopE", expectedFileName);
  const expectedOneDrivePath = `/Orders/AirwayBills/DemoShopE/${expectedFileName}`;

  assert.equal(batchCalls, 1);
  assert.deepEqual(downloadCalls, ["https://example.com/merged-awb.pdf"]);
  assert.equal(uploaded.length, 1);
  assert.equal(uploaded[0].path, expectedOneDrivePath);
  assert.equal(uploaded[0].contentType, "application/pdf");
  assert.equal(uploaded[0].content.subarray(0, 4).toString("ascii"), "%PDF");
  assert.ok(fs.existsSync(expectedLocalPath));
  assert.equal(result.localAwbPath, expectedLocalPath);
  assert.equal(result.oneDrivePath, expectedOneDrivePath);
  assert.equal(result.oneDriveItemId, "onedrive-merged-1");
  assert.equal(result.marketplaceDocId, "merged-doc-1");
});

function createPreparedJob(suffix, overrides = {}) {
  return {
    job: {
      job_key: `lazada:DemoShopE:ORDER-${suffix}`,
      platform: "lazada",
      shop_id: "DemoShopE",
      order_id: `ORDER-${suffix}`,
      package_key: `ORDER-${suffix}`,
      marketplace_status_before: "pending",
      buyer_name: `Buyer ${suffix}`,
      tracking_number: `TRACK-${suffix}`,
      courier: "LEX MY",
      retry_count: 0
    },
    orderItemIds: [Number(`50${suffix.charCodeAt(0)}`)],
    packageId: `PKG-${suffix}`,
    packageIds: [`PKG-${suffix}`],
    itemSummary: {
      itemSummary: `Item ${suffix}`,
      skuSummary: `SKU-${suffix}`,
      qtyTotal: 1
    },
    finalShipmentProvider: "LEX MY",
    finalTrackingNumber: `TRACK-${suffix}`,
    marketplaceDocId: `pkg-doc-${suffix.toLowerCase()}`,
    skipReadyToShip: false,
    ...overrides
  };
}

const sharedMergedAwb = {
  localAwbPath: "C:/tmp/DemoShopE/20260923_(0900).pdf",
  oneDrivePath: "/Orders/AirwayBills/DemoShopE/20260923_(0900).pdf",
  oneDriveItemId: "onedrive-merged-2",
  marketplaceDocId: "merged-doc-2"
};

test("finalizePreparedLazadaJob sets RTS per package and applies one shared AWB path across jobs", async () => {
  const dbApi = createDbApi();
  const rtsCalls = [];
  const client = {
    async packageReadyToShip(payload) {
      rtsCalls.push(payload);
      return { packages: payload.packageIds.map((packageId) => ({ package_id: packageId, item_err_code: "0" })) };
    }
  };
  const preparedJobs = [createPreparedJob("A"), createPreparedJob("B", { packageIds: ["PKG-B", "PKG-B2"] })];

  for (const preparedJob of preparedJobs) {
    await finalizePreparedLazadaJob({ preparedJob, mergedAwb: sharedMergedAwb, client, db: {}, dbApi });
  }

  assert.deepEqual(rtsCalls, [{ packageIds: ["PKG-A"] }, { packageIds: ["PKG-B", "PKG-B2"] }]);
  assert.equal(dbApi.shipmentDocs.length, 2);
  assert.equal(dbApi.reportRows.length, 2);
  assert.ok(dbApi.shipmentDocs.every((row) => row.oneDrivePath === sharedMergedAwb.oneDrivePath));
  assert.ok(dbApi.shipmentDocs.every((row) => row.localPath === sharedMergedAwb.localAwbPath));
  assert.ok(dbApi.reportRows.every((row) => row.awbOneDrivePath === sharedMergedAwb.oneDrivePath));
  assert.ok(dbApi.reportRows.every((row) => row.statusAfter === "ready_to_ship"));
  assert.equal(dbApi.stateUpdates.filter((entry) => entry.nextState === JOB_STATES.DONE).length, 2);
  assert.ok(
    dbApi.stateUpdates.some(
      (entry) => entry.nextState === JOB_STATES.MARKETPLACE_UPDATED && entry.patch.marketplaceStatusAfter === "ready_to_ship"
    )
  );
});

test("finalizePreparedLazadaJob skips RTS for orders that were already ready to ship", async () => {
  const dbApi = createDbApi();
  const client = {
    async packageReadyToShip() {
      throw new Error("RTS must not be called");
    }
  };

  await finalizePreparedLazadaJob({
    preparedJob: createPreparedJob("C", { skipReadyToShip: true }),
    mergedAwb: sharedMergedAwb,
    client,
    db: {},
    dbApi
  });

  assert.equal(dbApi.reportRows[0].statusAfter, "rts_already_completed");
  assert.ok(
    dbApi.stateUpdates.some(
      (entry) =>
        entry.nextState === JOB_STATES.MARKETPLACE_UPDATED && entry.patch.marketplaceStatusAfter === "rts_already_completed"
    )
  );
  assert.equal(dbApi.stateUpdates.at(-1).nextState, JOB_STATES.DONE);
});

test("finalizePreparedLazadaJob turns RTS failures into capped post-pack retries", async () => {
  const dbApi = createDbApi();
  const client = {
    async packageReadyToShip() {
      return { packages: [{ package_id: "PKG-D", item_err_code: "600002", msg: "package already cancelled", retry: "false" }] };
    }
  };

  const error = await captureRejection(
    finalizePreparedLazadaJob({ preparedJob: createPreparedJob("D"), mergedAwb: sharedMergedAwb, client, db: {}, dbApi })
  );

  assert.equal(error.code, "LAZADA_POST_PACK_FAILED");
  assert.match(error.message, /\/order\/package\/rts item failure: PKG-D: 600002 package already cancelled/);
  assert.equal(classifyError(error).retryable, true);
  assert.equal(dbApi.reportRows.length, 0);
  assert.ok(!dbApi.stateUpdates.some((entry) => entry.nextState === JOB_STATES.DONE));
  // The AWB was already uploaded, so the document row is kept for the retry.
  assert.equal(dbApi.shipmentDocs.length, 1);
});

function createMergedAwbFixture() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipping-worker-lazada-awb-name-"));
  const uploaded = [];
  return {
    uploaded,
    args: {
      shop: { id: "DemoShopA", awbDocType: "PDF" },
      client: {
        async refreshAccessTokenIfNeeded() {},
        async getPackageDocumentByPackages() {
          return {
            code: "0",
            result: {
              data: {
                file: Buffer.from("%PDF-demoshopa-awb", "utf8").toString("base64"),
                doc_type: "PDF",
                document_id: "doc-1"
              }
            }
          };
        }
      },
      preparedJobs: [{ packageId: "PKG-A", orderItemIds: [301] }],
      oneDriveClient: {
        async uploadFile(payload) {
          uploaded.push(payload.path);
          return { id: `item-${uploaded.length}` };
        }
      },
      config: {
        awbTempDir: path.join(tempDir, "awb"),
        oneDrive: { folderAwb: "/Orders/AirwayBills" }
      },
      logger: createLogger(),
      runId: "run-name"
    }
  };
}

test("uploadMergedAwbForShop keeps Saturday 13:00 and 14:00 AWBs apart", async () => {
  const fixture = createMergedAwbFixture();
  const saturday1300 = await uploadMergedAwbForShop({
    ...fixture.args,
    cycleStartedAt: new Date("2026-09-26T05:00:00.000Z"),
    writtenMergedAwbPaths: new Set()
  });
  const saturday1400 = await uploadMergedAwbForShop({
    ...fixture.args,
    cycleStartedAt: new Date("2026-09-26T06:00:00.000Z"),
    writtenMergedAwbPaths: new Set()
  });

  assert.equal(saturday1300.oneDrivePath, "/Orders/AirwayBills/DemoShopA/20260926_(1300).pdf");
  assert.equal(saturday1400.oneDrivePath, "/Orders/AirwayBills/DemoShopA/20260926_(1400).pdf");
  assert.deepEqual(fixture.uploaded, [
    "/Orders/AirwayBills/DemoShopA/20260926_(1300).pdf",
    "/Orders/AirwayBills/DemoShopA/20260926_(1400).pdf"
  ]);
  assert.ok(fs.existsSync(saturday1300.localAwbPath));
  assert.ok(fs.existsSync(saturday1400.localAwbPath));
});

test("uploadMergedAwbForShop rejects a duplicate target path within one run", async () => {
  const fixture = createMergedAwbFixture();
  const writtenMergedAwbPaths = new Set();
  const cycleStartedAt = new Date("2026-09-23T01:00:00.000Z");

  await uploadMergedAwbForShop({ ...fixture.args, cycleStartedAt, writtenMergedAwbPaths });
  await assert.rejects(
    uploadMergedAwbForShop({ ...fixture.args, cycleStartedAt, writtenMergedAwbPaths }),
    /Duplicate Lazada merged AWB target path in run: \/Orders\/AirwayBills\/DemoShopA\/20260923_\(0900\)\.pdf/
  );
  assert.deepEqual(fixture.uploaded, ["/Orders/AirwayBills/DemoShopA/20260923_(0900).pdf"]);
});

test("uploadMergedAwbForShop requires cycleStartedAt and writtenMergedAwbPaths", async () => {
  const fixture = createMergedAwbFixture();
  for (const cycleStartedAt of [undefined, null, "not-a-date"]) {
    await assert.rejects(
      uploadMergedAwbForShop({ ...fixture.args, cycleStartedAt, writtenMergedAwbPaths: new Set() }),
      /requires a valid cycleStartedAt/
    );
  }
  await assert.rejects(
    uploadMergedAwbForShop({
      ...fixture.args,
      cycleStartedAt: new Date("2026-09-23T01:00:00.000Z"),
      writtenMergedAwbPaths: []
    }),
    /requires writtenMergedAwbPaths to be a Set/
  );
  assert.deepEqual(fixture.uploaded, []);
});
