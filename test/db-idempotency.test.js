const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  openDatabase,
  upsertDiscoveredJob,
  upsertShops,
  mergeShopsWithPersistedAuth,
  getPersistedShopConfigById,
  updateShopAuthForReauth,
  listProcessableJobs,
  markJobRetry,
  markJobSkipped,
  updateJobState,
  getJobByKey,
  setJobFulfillmentMethod,
  recoverSkippedJobsForEnabledShops,
  recoverPendingPaymentJob
} = require("../src/db");
const { JOB_STATES, SKIPPED_STATES } = require("../src/constants");

function createTempDbBundle() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shipping-worker-test-"));
  const dbPath = path.join(dir, "test.db");
  const warnings = [];
  const logger = {
    info() {},
    warn(message, meta) {
      warnings.push({ message, meta });
    },
    error() {}
  };
  return {
    dbPath,
    logger,
    warnings,
    db: openDatabase(dbPath, logger)
  };
}

function createTempDb() {
  return createTempDbBundle().db;
}

test("openDatabase adds fulfillment_method migration idempotently and preserves persisted values", () => {
  const { dbPath, logger, db: firstDb } = createTempDbBundle();
  try {
    const columns = firstDb.prepare("PRAGMA table_info(shipment_jobs)").all();
    assert.ok(columns.some((column) => column.name === "fulfillment_method"));

    upsertDiscoveredJob(firstDb, {
      platform: "shopee",
      shopId: "sp_shop_01",
      orderId: "ORDER_1",
      packageKey: "PKG_1",
      marketplaceStatusBefore: "READY_TO_SHIP"
    });
    setJobFulfillmentMethod(firstDb, "shopee:sp_shop_01:PKG_1", "pickup");
    assert.equal(getJobByKey(firstDb, "shopee:sp_shop_01:PKG_1").fulfillment_method, "pickup");
  } finally {
    firstDb.close();
  }

  const reopenedDb = openDatabase(dbPath, logger);
  try {
    const columns = reopenedDb.prepare("PRAGMA table_info(shipment_jobs)").all();
    assert.ok(columns.some((column) => column.name === "fulfillment_method"));
    assert.equal(getJobByKey(reopenedDb, "shopee:sp_shop_01:PKG_1").fulfillment_method, "pickup");
  } finally {
    reopenedDb.close();
  }
});

test("setJobFulfillmentMethod writes accepted values and getJobByKey returns them", () => {
  const db = createTempDb();
  try {
    upsertDiscoveredJob(db, {
      platform: "shopee",
      shopId: "sp_shop_02",
      orderId: "ORDER_2",
      packageKey: "PKG_2",
      marketplaceStatusBefore: "READY_TO_SHIP"
    });

    setJobFulfillmentMethod(db, "shopee:sp_shop_02:PKG_2", "dropoff");
    assert.equal(getJobByKey(db, "shopee:sp_shop_02:PKG_2").fulfillment_method, "dropoff");

    setJobFulfillmentMethod(db, "shopee:sp_shop_02:PKG_2", "pickup");
    assert.equal(getJobByKey(db, "shopee:sp_shop_02:PKG_2").fulfillment_method, "pickup");
  } finally {
    db.close();
  }
});

test("setJobFulfillmentMethod ignores invalid values without clearing persisted data", () => {
  const { db, warnings } = createTempDbBundle();
  try {
    upsertDiscoveredJob(db, {
      platform: "shopee",
      shopId: "sp_shop_03",
      orderId: "ORDER_3",
      packageKey: "PKG_3",
      marketplaceStatusBefore: "READY_TO_SHIP"
    });
    setJobFulfillmentMethod(db, "shopee:sp_shop_03:PKG_3", "pickup");

    for (const invalidValue of ["foo", "", 123, null]) {
      setJobFulfillmentMethod(db, "shopee:sp_shop_03:PKG_3", invalidValue);
    }

    assert.equal(getJobByKey(db, "shopee:sp_shop_03:PKG_3").fulfillment_method, "pickup");
    assert.equal(warnings.length, 4);
  } finally {
    db.close();
  }
});

test("upsertDiscoveredJob keeps one row per package key", () => {
  const db = createTempDb();
  try {
    upsertDiscoveredJob(db, {
      platform: "lazada",
      shopId: "lz_shop_01",
      orderId: "A100",
      packageKey: "PKG100",
      marketplaceStatusBefore: "toship"
    });
    upsertDiscoveredJob(db, {
      platform: "lazada",
      shopId: "lz_shop_01",
      orderId: "A100",
      packageKey: "PKG100",
      marketplaceStatusBefore: "toship"
    });
    const row = db
      .prepare("SELECT COUNT(*) AS total FROM shipment_jobs WHERE job_key = ?")
      .get("lazada:lz_shop_01:PKG100");
    assert.equal(row.total, 1);
  } finally {
    db.close();
  }
});

test("markJobRetry pushes job to FAILED_RETRYABLE and keeps processability", async () => {
  const db = createTempDb();
  try {
    upsertDiscoveredJob(db, {
      platform: "lazada",
      shopId: "lz_shop_01",
      orderId: "A101",
      packageKey: "PKG101",
      marketplaceStatusBefore: "toship"
    });
    markJobRetry(db, "lazada:lz_shop_01:PKG101", "DOCUMENT_NOT_READY", new Date().toISOString());
    const updated = getJobByKey(db, "lazada:lz_shop_01:PKG101");
    assert.equal(updated.state, "FAILED_RETRYABLE");
    const processable = listProcessableJobs(db, 50).map((j) => j.job_key);
    assert.ok(processable.includes("lazada:lz_shop_01:PKG101"));
  } finally {
    db.close();
  }
});

test("markJobSkipped writes explicit skipped-family states and falls back on invalid state", () => {
  const { db, warnings } = createTempDbBundle();
  try {
    for (const skipState of SKIPPED_STATES) {
      const packageKey = `PKG_${skipState}`;
      const jobKey = `lazada:lz_shop_01:${packageKey}`;
      upsertDiscoveredJob(db, {
        platform: "lazada",
        shopId: "lz_shop_01",
        orderId: `ORDER_${skipState}`,
        packageKey,
        marketplaceStatusBefore: "toship"
      });

      markJobSkipped(db, jobKey, `skip as ${skipState}`, skipState);
      assert.equal(getJobByKey(db, jobKey).state, skipState);
    }

    upsertDiscoveredJob(db, {
      platform: "lazada",
      shopId: "lz_shop_01",
      orderId: "ORDER_INVALID_SKIP",
      packageKey: "PKG_INVALID_SKIP",
      marketplaceStatusBefore: "toship"
    });
    markJobSkipped(db, "lazada:lz_shop_01:PKG_INVALID_SKIP", "invalid skip", "NOPE");

    assert.equal(getJobByKey(db, "lazada:lz_shop_01:PKG_INVALID_SKIP").state, JOB_STATES.SKIPPED);
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].message, "Invalid skipped job state requested; falling back to SKIPPED");
    const processableKeys = new Set(listProcessableJobs(db, 100).map((job) => job.job_key));
    for (const skipState of SKIPPED_STATES) {
      assert.equal(processableKeys.has(`lazada:lz_shop_01:PKG_${skipState}`), false);
    }
    assert.equal(processableKeys.has("lazada:lz_shop_01:PKG_INVALID_SKIP"), false);
  } finally {
    db.close();
  }
});

test("recoverSkippedJobsForEnabledShops only recovers shop-disabled jobs for enabled shops", () => {
  const db = createTempDb();
  try {
    upsertDiscoveredJob(db, {
      platform: "shopee",
      shopId: "shopA",
      orderId: "ORDER_A_DISABLED",
      packageKey: "PKG_A_DISABLED",
      marketplaceStatusBefore: "READY_TO_SHIP"
    });
    upsertDiscoveredJob(db, {
      platform: "shopee",
      shopId: "shopB",
      orderId: "ORDER_B_DISABLED",
      packageKey: "PKG_B_DISABLED",
      marketplaceStatusBefore: "READY_TO_SHIP"
    });
    upsertDiscoveredJob(db, {
      platform: "shopee",
      shopId: "shopA",
      orderId: "ORDER_A_CANCELLED",
      packageKey: "PKG_A_CANCELLED",
      marketplaceStatusBefore: "READY_TO_SHIP"
    });

    updateJobState(db, "shopee:shopA:PKG_A_DISABLED", JOB_STATES.SKIPPED_SHOP_DISABLED, {
      lastError: "shop disabled old error",
      retryCount: 3,
      nextRetryAt: "2099-01-01T00:00:00.000Z"
    });
    updateJobState(db, "shopee:shopB:PKG_B_DISABLED", JOB_STATES.SKIPPED_SHOP_DISABLED, {
      lastError: "shop B disabled"
    });
    updateJobState(db, "shopee:shopA:PKG_A_CANCELLED", JOB_STATES.SKIPPED_CANCELLED, {
      lastError: "cancelled stays terminal"
    });

    const recovered = recoverSkippedJobsForEnabledShops(db, ["shopA"]);

    assert.deepEqual(recovered, {
      count: 1,
      jobKeys: ["shopee:shopA:PKG_A_DISABLED"]
    });
    const recoveredJob = getJobByKey(db, "shopee:shopA:PKG_A_DISABLED");
    assert.equal(recoveredJob.state, JOB_STATES.DISCOVERED);
    assert.equal(recoveredJob.last_error, null);
    assert.equal(recoveredJob.retry_count, 3);
    assert.equal(recoveredJob.next_retry_at, null);
    assert.equal(getJobByKey(db, "shopee:shopB:PKG_B_DISABLED").state, JOB_STATES.SKIPPED_SHOP_DISABLED);
    assert.equal(getJobByKey(db, "shopee:shopA:PKG_A_CANCELLED").state, JOB_STATES.SKIPPED_CANCELLED);
    assert.equal(getJobByKey(db, "shopee:shopA:PKG_A_CANCELLED").last_error, "cancelled stays terminal");
  } finally {
    db.close();
  }
});

test("recoverPendingPaymentJob is idempotent and only recovers pending-payment jobs", () => {
  const db = createTempDb();
  try {
    upsertDiscoveredJob(db, {
      platform: "shopee",
      shopId: "shopA",
      orderId: "ORDER_PENDING",
      packageKey: "PKG_PENDING",
      marketplaceStatusBefore: "UNPAID"
    });
    upsertDiscoveredJob(db, {
      platform: "shopee",
      shopId: "shopA",
      orderId: "ORDER_CANCELLED",
      packageKey: "PKG_CANCELLED",
      marketplaceStatusBefore: "CANCELLED"
    });
    updateJobState(db, "shopee:shopA:PKG_PENDING", JOB_STATES.SKIPPED_PENDING_PAYMENT, {
      lastError: "payment pending",
      retryCount: 2
    });
    updateJobState(db, "shopee:shopA:PKG_CANCELLED", JOB_STATES.SKIPPED_CANCELLED, {
      lastError: "cancelled"
    });

    assert.equal(
      recoverPendingPaymentJob(db, "shopee:shopA:PKG_PENDING", {
        packageKey: "REAL_PKG_PENDING"
      }),
      true
    );
    const recovered = getJobByKey(db, "shopee:shopA:PKG_PENDING");
    assert.equal(recovered.state, JOB_STATES.DISCOVERED);
    assert.equal(recovered.package_key, "REAL_PKG_PENDING");
    assert.equal(recovered.last_error, null);
    assert.equal(recovered.retry_count, 2);
    assert.equal(recoverPendingPaymentJob(db, "shopee:shopA:PKG_PENDING"), false);
    assert.equal(recoverPendingPaymentJob(db, "shopee:shopA:PKG_CANCELLED"), false);
    assert.equal(getJobByKey(db, "shopee:shopA:PKG_CANCELLED").state, JOB_STATES.SKIPPED_CANCELLED);
    assert.equal(recoverPendingPaymentJob(db, "shopee:shopA:MISSING"), false);
  } finally {
    db.close();
  }
});

test("mergeShopsWithPersistedAuth reuses refreshed auth from DB", () => {
  const db = createTempDb();
  try {
    upsertShops(db, [
      {
        id: "lz_shop_01",
        platform: "lazada",
        enabled: true,
        shopName: "Persisted Shop",
        sellerId: "1000",
        shortCode: "ABC",
        accessToken: "persisted-access-token",
        refreshToken: "persisted-refresh-token",
        tokenExpiryEpochSec: 1999999999,
        refreshExpiryEpochSec: 2999999999,
        reauthStatus: "pending",
        reauthRequestedAt: "2026-03-19T02:00:00.000Z",
        reauthCompletedAt: "2026-03-18T02:00:00.000Z",
        lastReauthUrlSentAt: "2026-03-19T03:00:00.000Z",
        lastReauthError: "test-error"
      }
    ]);

    const merged = mergeShopsWithPersistedAuth(db, [
      {
        id: "lz_shop_01",
        platform: "lazada",
        enabled: true,
        shopName: "File Shop",
        sellerId: "1000",
        shortCode: "ABC",
        accessToken: "file-access-token",
        refreshToken: "file-refresh-token",
        tokenExpiryEpochSec: 0,
        refreshExpiryEpochSec: 0
      }
    ]);

    assert.equal(merged.length, 1);
    assert.equal(merged[0].accessToken, "persisted-access-token");
    assert.equal(merged[0].refreshToken, "persisted-refresh-token");
    assert.equal(merged[0].tokenExpiryEpochSec, 1999999999);
    assert.equal(merged[0].refreshExpiryEpochSec, 2999999999);
    assert.equal(merged[0].reauthStatus, "pending");
    assert.equal(merged[0].reauthRequestedAt, "2026-03-19T02:00:00.000Z");
    assert.equal(merged[0].reauthCompletedAt, "2026-03-18T02:00:00.000Z");
    assert.equal(merged[0].lastReauthUrlSentAt, "2026-03-19T03:00:00.000Z");
    assert.equal(merged[0].lastReauthError, "test-error");
  } finally {
    db.close();
  }
});

test("updateShopAuthForReauth stores completed status and new token fields", () => {
  const db = createTempDb();
  try {
    upsertShops(db, [
      {
        id: "lz_shop_99",
        platform: "lazada",
        enabled: true,
        shopName: "Reauth Shop",
        sellerId: "1001",
        shortCode: "DEF",
        accessToken: "old-access",
        refreshToken: "old-refresh",
        tokenExpiryEpochSec: 1000
      }
    ]);

    const updated = updateShopAuthForReauth(db, {
      shopId: "lz_shop_99",
      accessToken: "new-access",
      refreshToken: "new-refresh",
      tokenExpiryEpochSec: 4000,
      refreshExpiryEpochSec: 8000,
      reauthCompletedAt: "2026-03-19T05:00:00.000Z"
    });

    assert.equal(updated.accessToken, "new-access");
    assert.equal(updated.refreshToken, "new-refresh");
    assert.equal(updated.tokenExpiryEpochSec, 4000);
    assert.equal(updated.refreshExpiryEpochSec, 8000);
    assert.equal(updated.reauthStatus, "completed");
    assert.equal(updated.reauthCompletedAt, "2026-03-19T05:00:00.000Z");
    assert.equal(updated.lastReauthError, null);

    const persisted = getPersistedShopConfigById(db, "lz_shop_99");
    assert.equal(persisted.accessToken, "new-access");
    assert.equal(persisted.refreshToken, "new-refresh");
    assert.equal(persisted.reauthStatus, "completed");

    const row = db.prepare("SELECT enabled FROM shops WHERE id = ?").get("lz_shop_99");
    assert.equal(row.enabled, 1);
  } finally {
    db.close();
  }
});

test("updateShopAuthForReauth with enabled true sets column and config_json", () => {
  const db = createTempDb();
  try {
    upsertShops(db, [
      {
        id: "lz_shop_enable",
        platform: "lazada",
        enabled: false,
        shopName: "Disabled Shop",
        sellerId: "1001",
        shortCode: "DEF",
        accessToken: "old-access",
        refreshToken: "old-refresh",
        tokenExpiryEpochSec: 1000
      }
    ]);

    updateShopAuthForReauth(db, {
      shopId: "lz_shop_enable",
      accessToken: "new-access",
      refreshToken: "new-refresh",
      tokenExpiryEpochSec: 4000,
      refreshExpiryEpochSec: 8000,
      enabled: true
    });

    const row = db.prepare("SELECT enabled FROM shops WHERE id = ?").get("lz_shop_enable");
    assert.equal(row.enabled, 1);
    const persisted = getPersistedShopConfigById(db, "lz_shop_enable");
    assert.equal(persisted.enabled, true);
  } finally {
    db.close();
  }
});

test("mergeShopsWithPersistedAuth uses enabled column over file shop when they differ", () => {
  const db = createTempDb();
  try {
    upsertShops(db, [
      {
        id: "lz_shop_01",
        platform: "lazada",
        enabled: false,
        shopName: "Persisted Shop",
        sellerId: "1000",
        shortCode: "ABC",
        accessToken: "persisted-access-token",
        refreshToken: "persisted-refresh-token",
        tokenExpiryEpochSec: 1999999999
      }
    ]);
    db.prepare("UPDATE shops SET enabled = 1 WHERE id = ?").run("lz_shop_01");

    const merged = mergeShopsWithPersistedAuth(db, [
      {
        id: "lz_shop_01",
        platform: "lazada",
        enabled: false,
        shopName: "File Shop",
        sellerId: "1000",
        shortCode: "ABC",
        accessToken: "file-access-token",
        refreshToken: "file-refresh-token",
        tokenExpiryEpochSec: 0
      }
    ]);

    assert.equal(merged.length, 1);
    assert.equal(merged[0].enabled, true);
    assert.equal(merged[0].accessToken, "persisted-access-token");
  } finally {
    db.close();
  }
});
