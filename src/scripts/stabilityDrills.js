const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { openDatabase, upsertDiscoveredJob, listProcessableJobs, markJobRetry } = require("../db");
const { classifyError, buildNextRetryAt } = require("../utils/retry");
const { createLogger } = require("../logger");

function assert(condition, message) {
  if (!condition) {
    throw new Error(`Drill failed: ${message}`);
  }
}

async function runDrills() {
  const logger = createLogger("info");
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipping-worker-drills-"));
  const dbPath = path.join(tempDir, "drills.db");
  const db = openDatabase(dbPath, logger);
  const results = [];

  try {
    // 1) Delayed AWB generation should be retryable.
    {
      const classified = classifyError(new Error("DOCUMENT_NOT_READY for package PKG-1"));
      assert(classified.retryable, "DOCUMENT_NOT_READY must be retryable");
      results.push("Delayed AWB: PASS");
    }

    // 2) Token expiry should be retryable.
    {
      const classified = classifyError(new Error("TOKEN_EXPIRED from marketplace"));
      assert(classified.retryable, "TOKEN_EXPIRED must be retryable");
      results.push("Token expiry: PASS");
    }

    // 3) Duplicate discovery should not duplicate jobs.
    {
      upsertDiscoveredJob(db, {
        platform: "lazada",
        shopId: "lz_shop_01",
        orderId: "10001",
        packageKey: "P001",
        marketplaceStatusBefore: "toship",
        buyerName: "Buyer A"
      });
      upsertDiscoveredJob(db, {
        platform: "lazada",
        shopId: "lz_shop_01",
        orderId: "10001",
        packageKey: "P001",
        marketplaceStatusBefore: "toship",
        buyerName: "Buyer A"
      });
      const count = db
        .prepare("SELECT COUNT(*) AS total FROM shipment_jobs WHERE job_key = ?")
        .get("lazada:lz_shop_01:P001").total;
      assert(count === 1, "duplicate discovery inserted multiple rows");
      results.push("Duplicate discovery: PASS");
    }

    // 4) Crash recovery: retryable failure should remain processable after next_retry_at.
    {
      markJobRetry(
        db,
        "lazada:lz_shop_01:P001",
        "DOCUMENT_NOT_READY in poll",
        buildNextRetryAt(1, 1, 1)
      );
      await new Promise((resolve) => setTimeout(resolve, 2));
      const jobs = listProcessableJobs(db, 20);
      assert(jobs.some((j) => j.job_key === "lazada:lz_shop_01:P001"), "retry job not processable");
      results.push("Crash recovery / rerun: PASS");
    }

    // 5) Upload conflict guardrail.
    {
      const conflictBehavior = process.env.ONEDRIVE_CONFLICT_BEHAVIOR || "replace";
      assert(
        conflictBehavior === "replace" || conflictBehavior === "rename" || conflictBehavior === "fail",
        "ONEDRIVE_CONFLICT_BEHAVIOR must be replace|rename|fail"
      );
      assert(
        conflictBehavior === "replace",
        "recommended ONEDRIVE_CONFLICT_BEHAVIOR is replace for idempotent reruns"
      );
      results.push("Upload conflict policy: PASS");
    }

    for (const line of results) {
      logger.info(line);
    }
    logger.info("All stability drills passed", {
      total: results.length,
      dbPath
    });
  } finally {
    db.close();
  }
}

runDrills().catch((error) => {
  console.error(
    JSON.stringify({
      ts: new Date().toISOString(),
      level: "error",
      msg: "Stability drills failed",
      error: String(error.message || error)
    })
  );
  process.exitCode = 1;
});
