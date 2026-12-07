const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { toLocalDateId } = require("../src/utils/time");

const { __internal } = require("../src/runner");
const {
  openDatabase,
  upsertDiscoveredJob,
  updateJobState,
  getJobByKey,
  findJobsByOrderId,
  listProcessableJobs
} = require("../src/db");
const { JOB_STATES } = require("../src/constants");

function createLogger(warnings, infos = []) {
  return {
    info(message, meta) {
      infos.push({ message, meta });
    },
    warn(message, meta) {
      warnings.push({ message, meta });
    },
    error() {}
  };
}

function createTempDbBundle() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shipping-worker-runner-db-"));
  const dbPath = path.join(dir, "test.db");
  const logger = createLogger([]);
  return {
    dir,
    db: openDatabase(dbPath, logger)
  };
}

test("handleShopeeDuplicateDiscovery recovers pending-payment webhook job with real package key", () => {
  const { db, dir } = createTempDbBundle();
  try {
    const oldJobKey = "shopee:sp_shop_01:260505DEMO0014";
    const realPackageKey = "OFG000000000000001";
    const orderId = "260505DEMO0014";
    upsertDiscoveredJob(db, {
      platform: "shopee",
      shopId: "sp_shop_01",
      orderId,
      packageKey: orderId,
      marketplaceStatusBefore: "UNPAID"
    });
    updateJobState(db, oldJobKey, JOB_STATES.SKIPPED_PENDING_PAYMENT, {
      lastError: "Shopee status changed to UNPAID before processing"
    });

    const shipment = {
      platform: "shopee",
      shopId: "sp_shop_01",
      orderId,
      packageKey: realPackageKey,
      marketplaceStatusBefore: "READY_TO_SHIP"
    };
    const infos = [];
    const logger = createLogger([], infos);
    const currentRunJobKeys = new Set();
    const existingJobs = findJobsByOrderId(db, "shopee", "sp_shop_01", orderId);

    const handled = __internal.handleShopeeDuplicateDiscovery({
      db,
      shipment,
      existingJobs,
      currentRunJobKeys,
      logger
    });

    assert.equal(handled, true);
    const recovered = getJobByKey(db, oldJobKey);
    assert.equal(recovered.state, JOB_STATES.DISCOVERED);
    assert.equal(recovered.package_key, realPackageKey);
    assert.equal(recovered.last_error, null);
    assert.equal(currentRunJobKeys.has(oldJobKey), true);
    assert.equal(getJobByKey(db, `shopee:sp_shop_01:${realPackageKey}`), undefined);
    assert.equal(listProcessableJobs(db, 10).some((job) => job.job_key === oldJobKey), true);

    const recoveryLog = infos.find(
      (entry) => entry.message === "Recovering pending-payment webhook job with real package key from discovery"
    );
    assert.ok(recoveryLog);
    assert.deepEqual(recoveryLog.meta, {
      existingJobKey: oldJobKey,
      oldPackageKey: orderId,
      newPackageKey: realPackageKey,
      orderId,
      state: JOB_STATES.SKIPPED_PENDING_PAYMENT
    });
    assert.equal(
      infos.some((entry) => entry.message === "Skipping discovery duplicate - webhook job already completed"),
      false
    );
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("uploadDailyReport skips locked workbook and rewrites on next run", async () => {
  const reportOutputDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipping-worker-runner-report-"));
  const uploads = [];
  const warnings = [];
  const rows = [
    {
      row_key: "row-1",
      platform: "lazada",
      shop_id: "DemoShopE",
      order_id: "ORDER-1"
    }
  ];
  const config = {
    reportOutputDir,
    oneDrive: {
      folderReports: "/Orders/Reports"
    }
  };
  const logger = createLogger(warnings);
  const oneDriveClient = {
    async uploadFile(payload) {
      uploads.push(payload);
      return { id: "onedrive-report-1" };
    }
  };

  const firstResult = await __internal.uploadDailyReport({
    config,
    db: {},
    oneDriveClient,
    logger,
    listReportRowsByDateImpl() {
      return rows;
    },
    buildDailyReportImpl: async () => {
      const error = new Error("EBUSY: file is locked by Excel");
      error.code = "EBUSY";
      throw error;
    }
  });

  const expectedFile = __internal.buildDailyReportFileInfo(reportOutputDir, firstResult.reportDateId);
  assert.equal(firstResult.writeSkipped, true);
  assert.equal(firstResult.reason, "locked");
  assert.equal(firstResult.fileName, expectedFile.fileName);
  assert.equal(firstResult.filePath, expectedFile.filePath);
  assert.equal(firstResult.rowCount, 1);
  assert.equal(uploads.length, 0);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].message, /Daily report file is open/);

  const secondResult = await __internal.uploadDailyReport({
    config,
    db: {},
    oneDriveClient,
    logger,
    listReportRowsByDateImpl() {
      return rows;
    },
    buildDailyReportImpl: async () => {
      fs.writeFileSync(expectedFile.filePath, "report-content");
      return {
        fileName: expectedFile.fileName,
        filePath: expectedFile.filePath,
        content: Buffer.from("report-content", "utf8")
      };
    }
  });

  assert.equal(Boolean(secondResult.writeSkipped), false);
  assert.equal(secondResult.fileName, expectedFile.fileName);
  assert.equal(secondResult.filePath, expectedFile.filePath);
  assert.equal(secondResult.rowCount, 1);
  assert.equal(secondResult.oneDrivePath, `/Orders/Reports/${expectedFile.fileName}`);
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].path, `/Orders/Reports/${expectedFile.fileName}`);
  assert.equal(uploads[0].content.toString("utf8"), "report-content");
});

test("uploadDailyReport skips OneDrive busy conflict and uploads on next run", async () => {
  const reportOutputDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipping-worker-runner-onedrive-"));
  const uploads = [];
  const warnings = [];
  const rows = [
    {
      row_key: "row-2",
      platform: "lazada",
      shop_id: "DemoShopB",
      order_id: "ORDER-2"
    }
  ];
  const config = {
    reportOutputDir,
    oneDrive: {
      folderReports: "/Orders/Reports"
    }
  };
  const logger = createLogger(warnings);
  const expectedFile = __internal.buildDailyReportFileInfo(reportOutputDir, "20990101");
  let firstUpload = true;
  const oneDriveClient = {
    async uploadFile(payload) {
      uploads.push(payload);
      if (firstUpload) {
        firstUpload = false;
        throw new Error(
          'HTTP 409 Conflict: {"error":{"code":"nameAlreadyExists","message":"A file with the same name is currently being uploaded. Change the filename and try to save again."}}'
        );
      }
      return { id: "onedrive-report-2" };
    }
  };

  const firstResult = await __internal.uploadDailyReport({
    config,
    db: {},
    oneDriveClient,
    logger,
    listReportRowsByDateImpl() {
      return rows;
    },
    buildDailyReportImpl: async () => ({
      fileName: expectedFile.fileName,
      filePath: expectedFile.filePath,
      content: Buffer.from("report-content-2", "utf8")
    })
  });

  assert.equal(firstResult.writeSkipped, true);
  assert.equal(firstResult.reason, "onedrive_busy");
  assert.equal(firstResult.oneDrivePath, `/Orders/Reports/${expectedFile.fileName}`);
  assert.equal(uploads.length, 1);
  assert.match(
    warnings[warnings.length - 1].message,
    /Daily report upload skipped because OneDrive still has an active upload session/
  );

  const secondResult = await __internal.uploadDailyReport({
    config,
    db: {},
    oneDriveClient,
    logger,
    listReportRowsByDateImpl() {
      return rows;
    },
    buildDailyReportImpl: async () => ({
      fileName: expectedFile.fileName,
      filePath: expectedFile.filePath,
      content: Buffer.from("report-content-2", "utf8")
    })
  });

  assert.equal(Boolean(secondResult.writeSkipped), false);
  assert.equal(secondResult.oneDrivePath, `/Orders/Reports/${expectedFile.fileName}`);
  assert.equal(uploads.length, 2);
  assert.equal(uploads[1].path, `/Orders/Reports/${expectedFile.fileName}`);
  assert.equal(uploads[1].content.toString("utf8"), "report-content-2");
});

test("uploadLazadaSellerExports builds per-shop files and skips OneDrive in discovery-only mode", async () => {
  const warnings = [];
  const uploads = [];
  const calls = [];
  const cycleStartedAt = new Date("2026-03-18T01:00:00.000Z");
  const writtenSellerExportPaths = new Set();
  const logger = createLogger(warnings);
  const config = {
    marketplaceWriteEnabled: false,
    discoveryReportOutputDir: "C:/tmp/discovery",
    oneDrive: {
      folderReports: "/Orders/Reports"
    }
  };
  const discoveries = [
    { platform: "lazada", shopId: "DemoShopB", orderCreatedAt: "2026-03-18T08:00:00.000Z" },
    { platform: "lazada", shopId: "DemoShopB", orderCreatedAt: "2026-03-18T08:10:00.000Z" },
    { platform: "lazada", shopId: "DemoShopE", orderCreatedAt: "2026-03-18T09:00:00.000Z" },
    { platform: "shopee", shopId: "sp_shop_01", orderCreatedAt: "2026-03-18T10:00:00.000Z" }
  ];
  const oneDriveClient = {
    async uploadFile(payload) {
      uploads.push(payload);
      return { id: "onedrive-ignore" };
    }
  };

  const results = await __internal.uploadLazadaSellerExports({
    config,
    oneDriveClient,
    logger,
    discoveries,
    cycleStartedAt,
    writtenSellerExportPaths,
    buildLazadaSellerExportImpl: async ({
      shopId,
      discoveries: shopDiscoveries,
      cycleStartedAt: receivedCycleStart
    }) => {
      calls.push({
        shopId,
        count: shopDiscoveries.length,
        cycleStartedAt: receivedCycleStart.toISOString()
      });
      return {
        shopId,
        fileName: `LazadaSellerExport_${shopId}_20260318_(0900).xlsx`,
        filePath: `C:/tmp/discovery/${shopId}/LazadaSellerExport_${shopId}_20260318_(0900).xlsx`,
        rowCount: shopDiscoveries.length,
        reportDateId: "20260318",
        content: Buffer.from("xlsx", "utf8")
      };
    }
  });

  assert.deepEqual(calls, [
    {
      shopId: "DemoShopB",
      count: 2,
      cycleStartedAt: "2026-03-18T01:00:00.000Z"
    },
    {
      shopId: "DemoShopE",
      count: 1,
      cycleStartedAt: "2026-03-18T01:00:00.000Z"
    }
  ]);
  assert.equal(results.length, 2);
  assert.equal(results[0].shopId, "DemoShopB");
  assert.equal(results[0].oneDrivePath, null);
  assert.equal(results[0].writeSkipped, false);
  assert.equal(results[1].shopId, "DemoShopE");
  assert.equal(results[1].oneDrivePath, null);
  assert.equal(results[1].writeSkipped, false);
  assert.equal(uploads.length, 0);
  assert.equal(warnings.length, 0);
  assert.equal(writtenSellerExportPaths.size, 2);
});

test("uploadLazadaSellerExports handles locked files and OneDrive busy per shop", async () => {
  const warnings = [];
  const uploads = [];
  const logger = createLogger(warnings);
  const cycleStartedAt = new Date("2026-03-18T01:00:00.000Z");
  const writtenSellerExportPaths = new Set();
  const config = {
    marketplaceWriteEnabled: true,
    discoveryReportOutputDir: "C:/tmp/discovery",
    oneDrive: {
      folderReports: "/Orders/Reports"
    }
  };
  const discoveries = [
    { platform: "lazada", shopId: "A", orderCreatedAt: "2026-03-18T08:00:00.000Z" },
    { platform: "lazada", shopId: "B", orderCreatedAt: "2026-03-18T08:00:00.000Z" },
    { platform: "lazada", shopId: "C", orderCreatedAt: "2026-03-18T08:00:00.000Z" }
  ];
  const oneDriveClient = {
    async uploadFile(payload) {
      uploads.push(payload);
      if (payload.path.includes("/B/")) {
        throw new Error(
          'HTTP 409 Conflict: {"error":{"code":"nameAlreadyExists","message":"A file with the same name is currently being uploaded. Change the filename and try to save again."}}'
        );
      }
      return { id: "ok" };
    }
  };

  const results = await __internal.uploadLazadaSellerExports({
    config,
    oneDriveClient,
    logger,
    discoveries,
    cycleStartedAt,
    writtenSellerExportPaths,
    buildLazadaSellerExportImpl: async ({ shopId }) => {
      if (shopId === "A") {
        const error = new Error("EBUSY: file is locked by Excel");
        error.code = "EBUSY";
        throw error;
      }
      return {
        shopId,
        fileName: `LazadaSellerExport_${shopId}_20260318_(0900).xlsx`,
        filePath: `C:/tmp/discovery/${shopId}/LazadaSellerExport_${shopId}_20260318_(0900).xlsx`,
        rowCount: 3,
        reportDateId: "20260318",
        content: Buffer.from("xlsx", "utf8")
      };
    },
    buildLazadaSellerExportFileInfoImpl: ({
      shopId,
      cycleStartedAt: receivedCycleStart
    }) => {
      assert.equal(
        receivedCycleStart.toISOString(),
        "2026-03-18T01:00:00.000Z"
      );
      return {
        fileName: `LazadaSellerExport_${shopId}_20260318_(0900).xlsx`,
        filePath: `C:/tmp/discovery/${shopId}/LazadaSellerExport_${shopId}_20260318_(0900).xlsx`,
        reportDateId: "20260318"
      };
    }
  });

  assert.equal(results.length, 3);
  const byShop = new Map(results.map((row) => [row.shopId, row]));

  assert.equal(byShop.get("A").writeSkipped, true);
  assert.equal(byShop.get("A").reason, "locked");
  assert.equal(byShop.get("A").oneDrivePath, null);
  assert.equal(byShop.get("A").filePath, "C:/tmp/discovery/A/LazadaSellerExport_A_20260318_(0900).xlsx");

  assert.equal(byShop.get("B").writeSkipped, true);
  assert.equal(byShop.get("B").reason, "onedrive_busy");
  assert.equal(byShop.get("B").oneDrivePath, "/Orders/Reports/B/LazadaSellerExport_B_20260318_(0900).xlsx");

  assert.equal(byShop.get("C").writeSkipped, false);
  assert.equal(byShop.get("C").reason, null);
  assert.equal(byShop.get("C").oneDrivePath, "/Orders/Reports/C/LazadaSellerExport_C_20260318_(0900).xlsx");

  assert.equal(uploads.length, 2);
  assert.equal(uploads[0].path, "/Orders/Reports/B/LazadaSellerExport_B_20260318_(0900).xlsx");
  assert.equal(uploads[1].path, "/Orders/Reports/C/LazadaSellerExport_C_20260318_(0900).xlsx");
  assert.ok(warnings.length >= 2);
  assert.equal(writtenSellerExportPaths.size, 2);
});

test("seller export upload helpers require and thread cycleStartedAt", async () => {
  const config = {
    marketplaceWriteEnabled: false,
    discoveryReportOutputDir: "C:/tmp/discovery",
    oneDrive: {
      folderReports: "/Orders/Reports"
    }
  };
  const logger = createLogger([]);

  await assert.rejects(
    __internal.uploadLazadaSellerExports({
      config,
      oneDriveClient: null,
      logger,
      discoveries: []
    }),
    /uploadLazadaSellerExports requires a valid cycleStartedAt/
  );
  await assert.rejects(
    __internal.uploadShopeeSellerExports({
      config,
      oneDriveClient: null,
      logger,
      discoveries: []
    }),
    /uploadShopeeSellerExports requires a valid cycleStartedAt/
  );
  for (const uploadSellerExports of [
    __internal.uploadLazadaSellerExports,
    __internal.uploadShopeeSellerExports
  ]) {
    await assert.rejects(
      uploadSellerExports({
        config,
        oneDriveClient: null,
        logger,
        discoveries: [],
        cycleStartedAt: "2026-09-12T05:00:00.000Z"
      }),
      /requires writtenSellerExportPaths to be a Set/
    );
  }

  let receivedCycleStart = null;
  const writtenSellerExportPaths = new Set();
  const [result] = await __internal.uploadShopeeSellerExports({
    config,
    oneDriveClient: null,
    logger,
    discoveries: [
      {
        platform: "shopee",
        shopId: "sp_test"
      }
    ],
    cycleStartedAt: "2026-09-12T05:00:00.000Z",
    writtenSellerExportPaths,
    buildShopeeSellerExportImpl: async ({
      shopId,
      cycleStartedAt
    }) => {
      receivedCycleStart = cycleStartedAt;
      return {
        shopId,
        fileName: "ShopeeSellerExport_sp_test_20260912_(1300).xlsx",
        filePath:
          "C:/tmp/discovery/sp_test/ShopeeSellerExport_sp_test_20260912_(1300).xlsx",
        rowCount: 1,
        reportDateId: "20260912",
        content: Buffer.from("xlsx", "utf8")
      };
    }
  });

  assert.equal(receivedCycleStart.toISOString(), "2026-09-12T05:00:00.000Z");
  assert.equal(
    result.fileName,
    "ShopeeSellerExport_sp_test_20260912_(1300).xlsx"
  );
  assert.equal(writtenSellerExportPaths.size, 1);
});

test("uploadShopeeSellerExports rejects a duplicate target path within one run", async () => {
  const config = {
    marketplaceWriteEnabled: true,
    discoveryReportOutputDir: "/tmp/discovery",
    oneDrive: {
      folderReports: "/Orders/Reports"
    }
  };
  const logger = createLogger([]);
  const cycleStartedAt = new Date("2026-09-12T05:00:00.000Z");
  const writtenSellerExportPaths = new Set();
  const targetFileName = "ShopeeSellerExport_sp_test_20260912_(1300).xlsx";
  const targetFilePath = `/tmp/discovery/sp_test/${targetFileName}`;
  let buildCalls = 0;
  let uploadCalls = 0;

  const runUpload = () =>
    __internal.uploadShopeeSellerExports({
      config,
      oneDriveClient: {
        async uploadFile() {
          uploadCalls += 1;
          return { id: `uploaded-${uploadCalls}` };
        }
      },
      logger,
      discoveries: [
        {
          platform: "shopee",
          shopId: "sp_test"
        }
      ],
      cycleStartedAt,
      writtenSellerExportPaths,
      buildShopeeSellerExportFileInfoImpl: () => ({
        fileName: targetFileName,
        filePath: targetFilePath,
        reportDateId: "20260912"
      }),
      buildShopeeSellerExportImpl: async () => {
        buildCalls += 1;
        return {
          fileName: targetFileName,
          filePath: targetFilePath,
          rowCount: 1,
          reportDateId: "20260912",
          content: Buffer.from("xlsx", "utf8")
        };
      }
    });

  await runUpload();
  await assert.rejects(
    runUpload(),
    /Duplicate Shopee seller export target path in run/
  );

  assert.equal(buildCalls, 1);
  assert.equal(uploadCalls, 1);
  assert.deepEqual(Array.from(writtenSellerExportPaths), [targetFilePath]);
});

test("discovery report locked fallback uses LazadaDiscovery_DDMMYYYY naming", () => {
  const reportOutputDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipping-worker-discovery-name-"));
  const nowDateId = toLocalDateId();
  const fileInfo = __internal.buildDiscoveryReportFileInfo({
    reportOutputDir
  });
  assert.ok(fileInfo.fileName.startsWith("LazadaDiscovery_"));
  assert.ok(fileInfo.fileName.endsWith(".xlsx"));
  const datePart = fileInfo.fileName.replace("LazadaDiscovery_", "").replace(".xlsx", "");
  assert.match(datePart, /^\d{8}$/);
  const expectedDatePart = `${nowDateId.slice(6, 8)}${nowDateId.slice(4, 6)}${nowDateId.slice(0, 4)}`;
  assert.equal(datePart, expectedDatePart);
  assert.equal(fileInfo.filePath, path.resolve(reportOutputDir, fileInfo.fileName));
});

test("maybeTriggerLazadaReauth sends one email per cooldown window", async () => {
  const warnings = [];
  const runtimeShops = [
    {
      id: "DemoShopE",
      platform: "lazada",
      enabled: true,
      shopName: "DemoShopE",
      appKey: "100001",
      appSecret: "secret",
      refreshExpiryEpochSec: 0
    }
  ];
  const logger = createLogger(warnings);
  const sentPayloads = [];
  const nowMs = Date.parse("2026-03-19T00:00:00.000Z");
  const nowSec = Math.floor(nowMs / 1000);
  runtimeShops[0].refreshExpiryEpochSec = nowSec + 6 * 24 * 60 * 60;
  const config = {
    lazadaAuth: {
      warningDays: 7,
      emailCooldownHours: 24,
      redirectUri: "http://127.0.0.1:17888/lazada/auth/callback",
      stateSecret: "state-secret",
      authHost: "https://auth.lazada.com"
    }
  };

  const firstAlerts = await __internal.maybeTriggerLazadaReauth({
    runtimeShops,
    config,
    logger,
    nowMs,
    createLazadaClientImpl: () => ({
      buildAuthorizeUrl() {
        return "https://auth.lazada.com/oauth/authorize?dummy=1";
      }
    }),
    createLazadaReauthStateImpl: () => "signed-state-1",
    sendLazadaReauthEmailImpl: async (_cfg, _logger, payload) => {
      sentPayloads.push(payload);
      return { sent: true };
    }
  });

  assert.equal(firstAlerts.length, 1);
  assert.equal(sentPayloads.length, 1);
  assert.equal(runtimeShops[0].reauthStatus, "pending");
  assert.ok(runtimeShops[0].reauthRequestedAt);
  assert.ok(runtimeShops[0].lastReauthUrlSentAt);
  assert.equal(runtimeShops[0].lastReauthError, null);

  const secondAlerts = await __internal.maybeTriggerLazadaReauth({
    runtimeShops,
    config,
    logger,
    nowMs: nowMs + 60 * 60 * 1000,
    createLazadaClientImpl: () => ({
      buildAuthorizeUrl() {
        return "https://auth.lazada.com/oauth/authorize?dummy=2";
      }
    }),
    createLazadaReauthStateImpl: () => "signed-state-2",
    sendLazadaReauthEmailImpl: async (_cfg, _logger, payload) => {
      sentPayloads.push(payload);
      return { sent: true };
    }
  });
  assert.equal(secondAlerts.length, 0);
  assert.equal(sentPayloads.length, 1);

  const thirdAlerts = await __internal.maybeTriggerLazadaReauth({
    runtimeShops,
    config,
    logger,
    nowMs: nowMs + 25 * 60 * 60 * 1000,
    createLazadaClientImpl: () => ({
      buildAuthorizeUrl() {
        return "https://auth.lazada.com/oauth/authorize?dummy=3";
      }
    }),
    createLazadaReauthStateImpl: () => "signed-state-3",
    sendLazadaReauthEmailImpl: async (_cfg, _logger, payload) => {
      sentPayloads.push(payload);
      return { sent: true };
    }
  });
  assert.equal(thirdAlerts.length, 1);
  assert.equal(sentPayloads.length, 2);
});

test("maybeTriggerLazadaReauth records errors without throwing", async () => {
  const warnings = [];
  const runtimeShops = [
    {
      id: "DemoShopE",
      platform: "lazada",
      enabled: true,
      shopName: "DemoShopE",
      appKey: "100001",
      appSecret: "secret",
      refreshExpiryEpochSec: 0
    }
  ];
  const logger = createLogger(warnings);
  const nowMs = Date.parse("2026-03-19T00:00:00.000Z");
  const nowSec = Math.floor(nowMs / 1000);
  runtimeShops[0].refreshExpiryEpochSec = nowSec + 24 * 60 * 60;
  const config = {
    lazadaAuth: {
      warningDays: 7,
      emailCooldownHours: 24,
      redirectUri: "http://127.0.0.1:17888/lazada/auth/callback",
      stateSecret: "state-secret",
      authHost: "https://auth.lazada.com"
    }
  };

  const alerts = await __internal.maybeTriggerLazadaReauth({
    runtimeShops,
    config,
    logger,
    nowMs,
    createLazadaClientImpl: () => ({
      buildAuthorizeUrl() {
        return "https://auth.lazada.com/oauth/authorize?dummy=1";
      }
    }),
    createLazadaReauthStateImpl: () => "signed-state-1",
    sendLazadaReauthEmailImpl: async () => {
      throw new Error("SMTP down");
    }
  });

  assert.equal(alerts.length, 0);
  assert.match(runtimeShops[0].lastReauthError, /SMTP down/i);
});

function seedWebhookJob(db, { orderId, state, courier = null, trackingNumber = null }) {
  const jobKey = `shopee:sp_shop_01:${orderId}`;
  upsertDiscoveredJob(db, {
    platform: "shopee",
    shopId: "sp_shop_01",
    orderId,
    packageKey: orderId,
    marketplaceStatusBefore: "READY_TO_SHIP",
    courier,
    trackingNumber
  });
  updateJobState(db, jobKey, state, { marketplaceStatusAfter: "PROCESSED" });
  return getJobByKey(db, jobKey);
}

function rediscoverShipment(db, { orderId, packageKey, orderStatus, retryShipAlerts, warnings }) {
  const shipment = {
    platform: "shopee",
    shopId: "sp_shop_01",
    orderId,
    packageKey,
    marketplaceStatusBefore: "READY_TO_SHIP",
    rawOrder: orderStatus === undefined ? { order_sn: orderId } : { order_sn: orderId, order_status: orderStatus }
  };
  return __internal.handleShopeeDuplicateDiscovery({
    db,
    shipment,
    existingJobs: findJobsByOrderId(db, "shopee", "sp_shop_01", orderId),
    currentRunJobKeys: new Set(),
    logger: createLogger(warnings),
    retryShipAlerts
  });
}

test("handleShopeeDuplicateDiscovery raises RETRY_SHIP alerts only for confirmed re-arrange cases", () => {
  const { db, dir } = createTempDbBundle();
  try {
    // orderStatus undefined = get_order_detail missing during discovery.
    const cases = [
      { orderId: "ORDER_RETRY_DONE", state: JOB_STATES.DONE, orderStatus: "RETRY_SHIP", expectAlert: true },
      { orderId: "ORDER_UNKNOWN_DONE", state: JOB_STATES.DONE, orderStatus: undefined, expectAlert: true },
      {
        orderId: "ORDER_RETRY_ALREADY_SHIPPED",
        state: JOB_STATES.SKIPPED_ALREADY_SHIPPED,
        orderStatus: "RETRY_SHIP",
        expectAlert: true
      },
      { orderId: "ORDER_PROCESSED_DONE", state: JOB_STATES.DONE, orderStatus: "PROCESSED", expectAlert: false },
      { orderId: "ORDER_RETRY_MANUAL", state: JOB_STATES.SKIPPED_MANUAL, orderStatus: "RETRY_SHIP", expectAlert: false },
      {
        orderId: "ORDER_UNKNOWN_CANCELLED",
        state: JOB_STATES.SKIPPED_CANCELLED,
        orderStatus: undefined,
        expectAlert: false
      }
    ];

    for (const entry of cases) {
      const job = seedWebhookJob(db, {
        orderId: entry.orderId,
        state: entry.state,
        courier: "Instant Delivery (Arrange in 90 mins)",
        trackingNumber: "1000000000000000001"
      });
      const retryShipAlerts = [];
      const warnings = [];
      const handled = rediscoverShipment(db, {
        orderId: entry.orderId,
        packageKey: `OFG_${entry.orderId}`,
        orderStatus: entry.orderStatus,
        retryShipAlerts,
        warnings
      });

      assert.equal(handled, true, entry.orderId);
      assert.equal(getJobByKey(db, job.job_key).state, entry.state, entry.orderId);
      if (!entry.expectAlert) {
        assert.deepEqual(retryShipAlerts, [], entry.orderId);
        assert.deepEqual(warnings, [], entry.orderId);
        continue;
      }
      assert.deepEqual(
        retryShipAlerts,
        [
          {
            shopId: "sp_shop_01",
            orderId: entry.orderId,
            orderStatus: entry.orderStatus ?? null,
            courier: "Instant Delivery (Arrange in 90 mins)",
            trackingNumber: "1000000000000000001",
            jobKey: job.job_key,
            jobState: entry.state,
            jobUpdatedAt: job.updated_at
          }
        ],
        entry.orderId
      );
      assert.equal(warnings.length, 1, entry.orderId);
      assert.equal(warnings[0].message, "Shopee order needs shipment re-arranged (RETRY_SHIP)");
    }
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("handleShopeeDuplicateDiscovery raises RETRY_SHIP alert for discovery-created DONE job", () => {
  const { db, dir } = createTempDbBundle();
  try {
    const orderId = "ORDER_EXACT";
    const packageKey = "OFG_EXACT";
    const jobKey = `shopee:sp_shop_01:${packageKey}`;
    upsertDiscoveredJob(db, {
      platform: "shopee",
      shopId: "sp_shop_01",
      orderId,
      packageKey,
      marketplaceStatusBefore: "READY_TO_SHIP"
    });
    updateJobState(db, jobKey, JOB_STATES.DONE, { marketplaceStatusAfter: "PROCESSED" });
    const before = getJobByKey(db, jobKey);

    const retryShipAlerts = [];
    const handled = rediscoverShipment(db, {
      orderId,
      packageKey,
      orderStatus: "RETRY_SHIP",
      retryShipAlerts,
      warnings: []
    });

    assert.equal(handled, true);
    assert.equal(getJobByKey(db, jobKey).state, JOB_STATES.DONE);
    assert.equal(retryShipAlerts.length, 1);
    assert.equal(retryShipAlerts[0].jobKey, jobKey);
    assert.equal(retryShipAlerts[0].jobUpdatedAt, before.updated_at);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("handleShopeeDuplicateDiscovery reports a split RETRY_SHIP order once", () => {
  const { db, dir } = createTempDbBundle();
  try {
    seedWebhookJob(db, { orderId: "ORDER_SPLIT", state: JOB_STATES.DONE });
    const retryShipAlerts = [];
    const warnings = [];
    for (const packageKey of ["OFG_SPLIT_1", "OFG_SPLIT_2"]) {
      rediscoverShipment(db, {
        orderId: "ORDER_SPLIT",
        packageKey,
        orderStatus: "RETRY_SHIP",
        retryShipAlerts,
        warnings
      });
    }
    assert.equal(retryShipAlerts.length, 1);
    assert.equal(warnings.length, 1);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("handleShopeeDuplicateDiscovery works without a RETRY_SHIP collector", () => {
  const { db, dir } = createTempDbBundle();
  try {
    seedWebhookJob(db, { orderId: "ORDER_NO_COLLECTOR", state: JOB_STATES.DONE });
    const handled = rediscoverShipment(db, {
      orderId: "ORDER_NO_COLLECTOR",
      packageKey: "OFG_NO_COLLECTOR",
      orderStatus: "RETRY_SHIP",
      retryShipAlerts: undefined,
      warnings: []
    });
    assert.equal(handled, true);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("notifyShopeeRetryShipAlerts sends discovery alerts and never throws", async () => {
  const errors = [];
  const logger = {
    info() {},
    warn() {},
    error(message, meta) {
      errors.push({ message, meta });
    }
  };
  const calls = [];
  const config = { smtp: {} };

  assert.equal(
    await __internal.notifyShopeeRetryShipAlerts({
      config,
      logger,
      retryShipAlerts: [],
      sendShopeeRetryShipEmailImpl: async () => {
        calls.push("unexpected");
      }
    }),
    null
  );
  assert.deepEqual(calls, []);

  const alerts = [{ orderId: "ORDER_1" }];
  const sent = await __internal.notifyShopeeRetryShipAlerts({
    config,
    logger,
    retryShipAlerts: alerts,
    sendShopeeRetryShipEmailImpl: async (cfg, _logger, payload) => {
      calls.push({ cfg, payload });
      return { sent: true };
    }
  });
  assert.deepEqual(sent, { sent: true });
  assert.deepEqual(calls, [{ cfg: config, payload: { orders: alerts, source: "discovery" } }]);

  const failed = await __internal.notifyShopeeRetryShipAlerts({
    config,
    logger,
    retryShipAlerts: alerts,
    sendShopeeRetryShipEmailImpl: async () => {
      throw new Error("SMTP down");
    }
  });
  assert.deepEqual(failed, { sent: false, reason: "error" });
  assert.equal(errors.length, 1);
  assert.equal(errors[0].message, "Failed to send Shopee RETRY_SHIP alert email");
  assert.deepEqual(errors[0].meta, { orderIds: ["ORDER_1"], error: "SMTP down" });
});

function createDiscoverySummary() {
  return { discoveryByShop: [], discovered: 0, errors: [] };
}

function createRecordingLogger() {
  const entries = [];
  const record = (level) => (message, meta) => entries.push({ level, message, meta });
  return { entries, info: record("info"), warn: record("warn"), error: record("error") };
}

test("discoverShopIsolated records discoveries for a healthy shop", async () => {
  const summary = createDiscoverySummary();
  const logger = createRecordingLogger();
  const shop = { id: "sp_demo_a", platform: "shopee", statusFilter: "READY_TO_SHIP" };
  const rows = [{ orderId: "A" }, { orderId: "B" }];
  const calls = [];

  const discovered = await __internal.discoverShopIsolated({
    shop,
    config: { marker: true },
    logger,
    summary,
    discoverShipmentsForShopImpl: async (args) => {
      calls.push(args);
      return rows;
    }
  });

  assert.equal(discovered, rows);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].shop, shop);
  assert.deepEqual(calls[0].config, { marker: true });
  assert.deepEqual(summary.discoveryByShop, [
    { shopId: "sp_demo_a", platform: "shopee", statusFilter: "READY_TO_SHIP", discovered: 2 }
  ]);
  assert.equal(summary.discovered, 2);
  assert.deepEqual(summary.errors, []);
  assert.equal(logger.entries.filter((entry) => entry.level === "error").length, 0);
});

test("discoverShopIsolated keeps other shops running when one shop's discovery fails", async () => {
  const summary = createDiscoverySummary();
  const logger = createRecordingLogger();
  const shops = [
    { id: "DemoShopA", platform: "lazada", statusFilter: "pending" },
    { id: "sp_demo_e", platform: "shopee", statusFilter: "READY_TO_SHIP" }
  ];
  const discoverShipmentsForShopImpl = async ({ shop }) => {
    if (shop.platform === "lazada") {
      throw new Error("Lazada API error IllegalRefreshToken: refresh token expired");
    }
    return [{ orderId: "SP1" }];
  };

  const allDiscovered = [];
  for (const shop of shops) {
    allDiscovered.push(
      ...(await __internal.discoverShopIsolated({
        shop,
        config: {},
        logger,
        summary,
        discoverShipmentsForShopImpl
      }))
    );
  }

  assert.deepEqual(allDiscovered, [{ orderId: "SP1" }]);
  assert.equal(summary.discovered, 1);
  assert.deepEqual(summary.discoveryByShop, [
    {
      shopId: "DemoShopA",
      platform: "lazada",
      statusFilter: "pending",
      discovered: 0,
      error: "Lazada API error IllegalRefreshToken: refresh token expired"
    },
    { shopId: "sp_demo_e", platform: "shopee", statusFilter: "READY_TO_SHIP", discovered: 1 }
  ]);
  assert.deepEqual(summary.errors, [
    {
      phase: "discovery",
      shopId: "DemoShopA",
      platform: "lazada",
      error: "Lazada API error IllegalRefreshToken: refresh token expired"
    }
  ]);
  const errorLogs = logger.entries.filter((entry) => entry.level === "error");
  assert.equal(errorLogs.length, 1);
  assert.equal(errorLogs[0].message, "Shop discovery failed; continuing with other shops");
  assert.equal(errorLogs[0].meta.shopId, "DemoShopA");
});

test("uploadLazadaSellerExportsIsolated forwards arguments and reports failures without throwing", async () => {
  const logger = createRecordingLogger();
  const summary = createDiscoverySummary();
  const writtenSellerExportPaths = new Set();
  const results = [{ shopId: "DemoShopA", rowCount: 3 }];
  const received = [];

  const ok = await __internal.uploadLazadaSellerExportsIsolated({
    config: { marker: true },
    oneDriveClient: null,
    logger,
    summary,
    discoveries: [],
    cycleStartedAt: "2026-09-22T01:00:00.000Z",
    writtenSellerExportPaths,
    uploadLazadaSellerExportsImpl: async (args) => {
      received.push(args);
      return results;
    }
  });
  assert.equal(ok, results);
  assert.equal(received.length, 1);
  assert.equal(received[0].logger, logger);
  assert.equal(received[0].writtenSellerExportPaths, writtenSellerExportPaths);
  assert.equal(received[0].cycleStartedAt, "2026-09-22T01:00:00.000Z");
  assert.equal("summary" in received[0], false);
  assert.deepEqual(summary.errors, []);

  const failed = await __internal.uploadLazadaSellerExportsIsolated({
    config: {},
    oneDriveClient: null,
    logger,
    summary,
    discoveries: [],
    cycleStartedAt: "2026-09-22T01:00:00.000Z",
    writtenSellerExportPaths,
    uploadLazadaSellerExportsImpl: async () => {
      throw new Error("OneDrive upload failed (500)");
    }
  });
  assert.deepEqual(failed, []);
  assert.deepEqual(summary.errors, [
    { phase: "lazada_seller_export", error: "OneDrive upload failed (500)" }
  ]);
  const warnings = logger.entries.filter((entry) => entry.level === "warn");
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].message, "Lazada seller export generation failed");
});

test("notifyLazadaRepackedAlerts sends repacked alerts and never throws", async () => {
  const errors = [];
  const logger = {
    info() {},
    warn() {},
    error(message, meta) {
      errors.push({ message, meta });
    }
  };
  const config = { smtp: {} };
  const calls = [];

  assert.equal(
    await __internal.notifyLazadaRepackedAlerts({
      config,
      logger,
      repackedAlerts: [],
      sendLazadaRepackedEmailImpl: async () => {
        calls.push("unexpected");
      }
    }),
    null
  );
  assert.deepEqual(calls, []);

  const alerts = [{ orderId: "510000000000001" }];
  const sent = await __internal.notifyLazadaRepackedAlerts({
    config,
    logger,
    repackedAlerts: alerts,
    sendLazadaRepackedEmailImpl: async (cfg, _logger, payload) => {
      calls.push({ cfg, payload });
      return { sent: true };
    }
  });
  assert.deepEqual(sent, { sent: true });
  assert.deepEqual(calls, [{ cfg: config, payload: { orders: alerts } }]);

  const failed = await __internal.notifyLazadaRepackedAlerts({
    config,
    logger,
    repackedAlerts: alerts,
    sendLazadaRepackedEmailImpl: async () => {
      throw new Error("SMTP down");
    }
  });
  assert.deepEqual(failed, { sent: false, reason: "error" });
  assert.deepEqual(errors, [
    {
      message: "Failed to send Lazada repacked alert email",
      meta: { orderIds: ["510000000000001"], error: "SMTP down" }
    }
  ]);
});

test("--only-shop selection limits enabled shops and processable jobs without touching the rest", () => {
  const { normalizeOnlyShopIds, selectCycleShops, selectCycleJobs } = __internal;
  assert.equal(normalizeOnlyShopIds(null), null);
  assert.equal(normalizeOnlyShopIds([]), null);
  assert.equal(normalizeOnlyShopIds("  "), null);
  assert.deepEqual(Array.from(normalizeOnlyShopIds("DemoShopA")), ["DemoShopA"]);
  assert.deepEqual(Array.from(normalizeOnlyShopIds([" DemoShopA ", "", "sp_demo_e"])), ["DemoShopA", "sp_demo_e"]);

  const shops = [
    { id: "DemoShopA", platform: "lazada", enabled: true },
    { id: "DemoShopE", platform: "lazada", enabled: false },
    { id: "sp_demo_e", platform: "shopee", enabled: true }
  ];
  assert.deepEqual(
    selectCycleShops(shops, null).map((shop) => shop.id),
    ["DemoShopA", "sp_demo_e"]
  );
  assert.deepEqual(
    selectCycleShops(shops, normalizeOnlyShopIds("DemoShopA")).map((shop) => shop.id),
    ["DemoShopA"]
  );
  // A disabled shop is never selected, even when named explicitly.
  assert.deepEqual(selectCycleShops(shops, normalizeOnlyShopIds("DemoShopE")), []);

  const jobs = [
    { job_key: "lazada:DemoShopA:1", shop_id: "DemoShopA" },
    { job_key: "shopee:sp_demo_e:2", shop_id: "sp_demo_e" },
    { job_key: "shopee:sp_demo_a:3", shop_id: "sp_demo_a" }
  ];
  assert.equal(selectCycleJobs(jobs, null), jobs);
  assert.deepEqual(
    selectCycleJobs(jobs, normalizeOnlyShopIds("DemoShopA")).map((job) => job.job_key),
    ["lazada:DemoShopA:1"]
  );
});

function createPartnerKeyExpiredError() {
  const error = new Error(
    'HTTP 403 Forbidden: {"error":"error_partner_key_expired","message":"Your API partner key has expired"}'
  );
  error.status = 403;
  error.body = { error: "error_partner_key_expired", message: "Your API partner key has expired" };
  return error;
}

test("discoverShopIsolated collects a partner key alert only for Shopee error_partner_key_expired", async () => {
  const summary = { ...createDiscoverySummary(), shopeePartnerKeyAlerts: [] };
  const logger = createRecordingLogger();
  const shops = [
    { id: "sp_demo_e", platform: "shopee", shopName: "DemoShopE", partnerId: 2000001 },
    { id: "sp_demo_a", platform: "shopee", shopName: "DemoShopA" },
    { id: "DemoShopA", platform: "lazada", shopName: "DemoShopA" }
  ];
  const discoverShipmentsForShopImpl = async ({ shop }) => {
    if (shop.id === "sp_demo_e") {
      throw createPartnerKeyExpiredError();
    }
    if (shop.id === "sp_demo_a") {
      throw new Error("fetch failed");
    }
    throw new Error("error_partner_key_expired but from a Lazada shop");
  };

  for (const shop of shops) {
    await __internal.discoverShopIsolated({
      shop,
      config: {},
      logger,
      summary,
      discoverShipmentsForShopImpl
    });
  }

  assert.deepEqual(summary.shopeePartnerKeyAlerts, [
    {
      shopId: "sp_demo_e",
      shopName: "DemoShopE",
      partnerId: "2000001",
      detectedAt: null,
      error:
        'HTTP 403 Forbidden: {"error":"error_partner_key_expired","message":"Your API partner key has expired"}'
    }
  ]);
  assert.equal(summary.errors.length, 3);
  assert.equal(summary.discoveryByShop.length, 3);
});

test("syncShopeePartnerKeyHealth records, keeps first detection, clears on clean discovery and ignores other errors", () => {
  const {
    listShopeePartnerKeyExpiries,
    recordShopeePartnerKeyExpired
  } = require("../src/db");
  const { db, dir } = createTempDbBundle();
  try {
    recordShopeePartnerKeyExpired(db, "sp_demo_a", { error: "old expiry" });
    recordShopeePartnerKeyExpired(db, "sp_demo_d", { error: "old expiry" });
    recordShopeePartnerKeyExpired(db, "sp_demo_e", { error: "first expiry" });
    db.prepare("UPDATE app_state SET value = json_set(value, '$.detectedAt', ?) WHERE key = ?").run(
      "2026-09-25T01:00:06.960Z",
      "shopee_partner_key_expired:sp_demo_e"
    );

    const alert = { shopId: "sp_demo_e", partnerId: "2000001", detectedAt: null, error: "second expiry" };
    const summary = {
      discoveryByShop: [
        { shopId: "sp_demo_e", platform: "shopee", discovered: 0, error: "second expiry" },
        { shopId: "sp_demo_a", platform: "shopee", discovered: 3 },
        { shopId: "sp_demo_d", platform: "shopee", discovered: 0, error: "fetch failed" },
        { shopId: "DemoShopA", platform: "lazada", discovered: 1 }
      ],
      shopeePartnerKeyAlerts: [alert]
    };
    const logger = createRecordingLogger();

    __internal.syncShopeePartnerKeyHealth({ db, summary, logger });

    const expiries = listShopeePartnerKeyExpiries(db);
    assert.deepEqual([...expiries.keys()].sort(), ["sp_demo_d", "sp_demo_e"]);
    assert.equal(expiries.get("sp_demo_e").detectedAt, "2026-09-25T01:00:06.960Z");
    assert.equal(expiries.get("sp_demo_e").error, "second expiry");
    assert.notEqual(expiries.get("sp_demo_e").lastSeenAt, "2026-09-25T01:00:06.960Z");
    assert.equal(expiries.get("sp_demo_d").error, "old expiry");
    assert.equal(alert.detectedAt, "2026-09-25T01:00:06.960Z");
    assert.deepEqual(
      logger.entries.map((entry) => [entry.level, entry.message, entry.meta.shopId]),
      [
        ["error", "Shopee Live API Partner Key expired; shop cannot process orders", "sp_demo_e"],
        ["info", "Shopee partner key accepted again; cleared expired flag", "sp_demo_a"]
      ]
    );
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("syncShopeePartnerKeyHealth logs instead of throwing when the database write fails", () => {
  const logger = createRecordingLogger();
  const brokenDb = {
    prepare() {
      throw new Error("database is locked");
    }
  };
  __internal.syncShopeePartnerKeyHealth({
    db: brokenDb,
    summary: {
      discoveryByShop: [{ shopId: "sp_demo_e", platform: "shopee", discovered: 0, error: "expired" }],
      shopeePartnerKeyAlerts: [{ shopId: "sp_demo_e", error: "expired" }]
    },
    logger
  });
  assert.deepEqual(logger.entries, [
    {
      level: "error",
      message: "Failed to persist Shopee partner key health",
      meta: { shopId: "sp_demo_e", error: "database is locked" }
    }
  ]);
});

test("notifyShopeePartnerKeyAlerts sends one email per cycle and never throws", async () => {
  const logger = createRecordingLogger();
  const config = { smtp: {} };
  const calls = [];

  assert.equal(
    await __internal.notifyShopeePartnerKeyAlerts({
      config,
      logger,
      alerts: [],
      sendShopeePartnerKeyExpiredEmailImpl: async () => calls.push("unexpected")
    }),
    null
  );
  assert.deepEqual(calls, []);

  const alerts = [{ shopId: "sp_demo_e" }, { shopId: "sp_demo_a" }];
  assert.deepEqual(
    await __internal.notifyShopeePartnerKeyAlerts({
      config,
      logger,
      alerts,
      sendShopeePartnerKeyExpiredEmailImpl: async (cfg, _logger, payload) => {
        calls.push({ cfg, payload });
        return { sent: true };
      }
    }),
    { sent: true }
  );
  assert.deepEqual(calls, [{ cfg: config, payload: { alerts } }]);

  assert.deepEqual(
    await __internal.notifyShopeePartnerKeyAlerts({
      config,
      logger,
      alerts,
      sendShopeePartnerKeyExpiredEmailImpl: async () => {
        throw new Error("SMTP down");
      }
    }),
    { sent: false, reason: "error" }
  );
  assert.deepEqual(logger.entries, [
    {
      level: "error",
      message: "Failed to send Shopee partner key expired alert email",
      meta: { shopIds: ["sp_demo_e", "sp_demo_a"], error: "SMTP down" }
    }
  ]);
});
