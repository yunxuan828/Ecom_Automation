const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const express = require("express");

const webhookRoutes = require("../src/dashboard/routes/webhook");
const {
  openDatabase,
  upsertDiscoveredJob,
  upsertShops,
  updateJobState,
  getJobByKey
} = require("../src/db");
const { JOB_STATES } = require("../src/constants");

function createTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shipping-worker-webhook-test-"));
  const dbPath = path.join(dir, "test.db");
  const logger = {
    info() {},
    warn() {},
    error() {}
  };
  return {
    dir,
    db: openDatabase(dbPath, logger)
  };
}

function createWebhookApp(db) {
  const app = express();
  app.locals.webhookDb = db;
  // Mirror src/dashboard/server.js: keep the raw body for signature verification.
  app.use(
    express.json({
      verify: (req, _res, buf) => {
        req.rawBody = buf.toString("utf8");
      }
    })
  );
  app.use("/", webhookRoutes);
  return app;
}

// Dummy verification settings used only by this test file.
const TEST_WEBHOOK_PARTNER_KEY = "test-webhook-partner-key";
const TEST_WEBHOOK_CALLBACK_URL = "https://webhook.example.test/shopee/webhook";

function signBody(rawBody) {
  return crypto
    .createHmac("sha256", TEST_WEBHOOK_PARTNER_KEY)
    .update(`${TEST_WEBHOOK_CALLBACK_URL}|${rawBody}`)
    .digest("hex");
}

// options.authorization: undefined = sign correctly, null = send no signature, string = send as-is.
async function postJson(app, body, options = {}) {
  const rawBody = JSON.stringify(body);
  const authorization =
    options.authorization === undefined ? signBody(rawBody) : options.authorization;
  const server = await new Promise((resolve) => {
    const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
  });
  try {
    const address = server.address();
    const response = await fetch(`http://127.0.0.1:${address.port}/`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        connection: "close",
        ...(authorization ? { authorization } : {})
      },
      body: rawBody
    });
    await response.text();
    return response.status;
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
}

function withWebhookEnv(tempDir, fn) {
  return async () => {
    const originalPartnerKey = process.env.SHOPEE_WEBHOOK_PARTNER_KEY;
    const originalCallbackUrl = process.env.SHOPEE_WEBHOOK_CALLBACK_URL;
    const originalTriggerPath = process.env.WEBHOOK_TRIGGER_PATH;
    process.env.SHOPEE_WEBHOOK_PARTNER_KEY = TEST_WEBHOOK_PARTNER_KEY;
    process.env.SHOPEE_WEBHOOK_CALLBACK_URL = TEST_WEBHOOK_CALLBACK_URL;
    process.env.WEBHOOK_TRIGGER_PATH = path.join(tempDir, "webhook-trigger");
    try {
      await fn();
    } finally {
      if (originalPartnerKey === undefined) {
        delete process.env.SHOPEE_WEBHOOK_PARTNER_KEY;
      } else {
        process.env.SHOPEE_WEBHOOK_PARTNER_KEY = originalPartnerKey;
      }
      if (originalCallbackUrl === undefined) {
        delete process.env.SHOPEE_WEBHOOK_CALLBACK_URL;
      } else {
        process.env.SHOPEE_WEBHOOK_CALLBACK_URL = originalCallbackUrl;
      }
      if (originalTriggerPath === undefined) {
        delete process.env.WEBHOOK_TRIGGER_PATH;
      } else {
        process.env.WEBHOOK_TRIGGER_PATH = originalTriggerPath;
      }
    }
  };
}

function seedShopeeShop(db) {
  upsertShops(db, [
    {
      id: "sp_shop_01",
      platform: "shopee",
      enabled: true,
      shopName: "Shopee Test Shop",
      shopId: "12345"
    }
  ]);
}

test("order_status_push READY_TO_SHIP recovers SKIPPED_PENDING_PAYMENT job", async () => {
  const { db, dir } = createTempDb();
  const originalLog = console.log;
  const originalWarn = console.warn;
  console.log = () => {};
  console.warn = () => {};
  try {
    const runWithEnv = withWebhookEnv(dir, async () => {
      seedShopeeShop(db);
      upsertDiscoveredJob(db, {
        platform: "shopee",
        shopId: "sp_shop_01",
        orderId: "ORDER_PENDING",
        packageKey: "PKG_PENDING",
        marketplaceStatusBefore: "UNPAID"
      });
      updateJobState(db, "shopee:sp_shop_01:PKG_PENDING", JOB_STATES.SKIPPED_PENDING_PAYMENT, {
        lastError: "Shopee status changed to UNPAID before processing"
      });

      const status = await postJson(createWebhookApp(db), {
        code: 3,
        shop_id: 12345,
        data: {
          ordersn: "ORDER_PENDING",
          package_number: "PKG_PENDING",
          status: "READY_TO_SHIP"
        }
      });

      assert.equal(status, 200);
      const job = getJobByKey(db, "shopee:sp_shop_01:PKG_PENDING");
      assert.equal(job.state, JOB_STATES.DISCOVERED);
      assert.equal(job.last_error, null);
    });
    await runWithEnv();
  } finally {
    console.log = originalLog;
    console.warn = originalWarn;
    db.close();
  }
});

test("order_status_push UNPAID marks matching job SKIPPED_PENDING_PAYMENT", async () => {
  const { db, dir } = createTempDb();
  const originalLog = console.log;
  const originalWarn = console.warn;
  console.log = () => {};
  console.warn = () => {};
  try {
    const runWithEnv = withWebhookEnv(dir, async () => {
      seedShopeeShop(db);
      upsertDiscoveredJob(db, {
        platform: "shopee",
        shopId: "sp_shop_01",
        orderId: "ORDER_UNPAID",
        packageKey: "PKG_UNPAID",
        marketplaceStatusBefore: "READY_TO_SHIP"
      });

      const status = await postJson(createWebhookApp(db), {
        code: 3,
        shop_id: 12345,
        data: {
          ordersn: "ORDER_UNPAID",
          status: "UNPAID"
        }
      });

      assert.equal(status, 200);
      const job = getJobByKey(db, "shopee:sp_shop_01:PKG_UNPAID");
      assert.equal(job.state, JOB_STATES.SKIPPED_PENDING_PAYMENT);
      assert.equal(job.last_error, "Shopee status changed to UNPAID before processing");
    });
    await runWithEnv();
  } finally {
    console.log = originalLog;
    console.warn = originalWarn;
    db.close();
  }
});

function createRetryShipApp(db, notifier) {
  const app = createWebhookApp(db);
  app.locals.retryShipNotifier = notifier;
  return app;
}

function flushAsyncWork() {
  return new Promise((resolve) => setImmediate(resolve));
}

async function withSilencedConsole(fn) {
  const original = { log: console.log, warn: console.warn, error: console.error };
  const errors = [];
  console.log = () => {};
  console.warn = () => {};
  console.error = (...args) => errors.push(args);
  try {
    await fn(errors);
  } finally {
    console.log = original.log;
    console.warn = original.warn;
    console.error = original.error;
  }
}

test("order_status_push RETRY_SHIP alerts without touching the finished job", async () => {
  const { db, dir } = createTempDb();
  try {
    await withSilencedConsole(async () => {
      await withWebhookEnv(dir, async () => {
        seedShopeeShop(db);
        upsertDiscoveredJob(db, {
          platform: "shopee",
          shopId: "sp_shop_01",
          orderId: "ORDER_RETRY",
          packageKey: "ORDER_RETRY",
          marketplaceStatusBefore: "READY_TO_SHIP",
          courier: "Instant Delivery (Arrange in 90 mins)",
          trackingNumber: "1000000000000000001"
        });
        updateJobState(db, "shopee:sp_shop_01:ORDER_RETRY", JOB_STATES.DONE, {
          marketplaceStatusAfter: "PROCESSED"
        });
        const before = getJobByKey(db, "shopee:sp_shop_01:ORDER_RETRY");

        const notified = [];
        const status = await postJson(
          createRetryShipApp(db, async (orders) => {
            notified.push(orders);
          }),
          {
            code: 3,
            shop_id: 12345,
            data: { ordersn: "ORDER_RETRY", status: "RETRY_SHIP" }
          }
        );
        await flushAsyncWork();

        assert.equal(status, 200);
        assert.deepEqual(notified, [
          [
            {
              shopId: "sp_shop_01",
              orderId: "ORDER_RETRY",
              orderStatus: "RETRY_SHIP",
              courier: "Instant Delivery (Arrange in 90 mins)",
              trackingNumber: "1000000000000000001",
              jobKey: "shopee:sp_shop_01:ORDER_RETRY",
              jobState: JOB_STATES.DONE,
              jobUpdatedAt: before.updated_at
            }
          ]
        ]);
        assert.deepEqual(getJobByKey(db, "shopee:sp_shop_01:ORDER_RETRY"), before);
        assert.equal(fs.existsSync(path.join(dir, "webhook-trigger")), false);
      })();
    });
  } finally {
    db.close();
  }
});

test("order_status_push RETRY_SHIP still returns 200 when the alert fails", async () => {
  const { db, dir } = createTempDb();
  try {
    await withSilencedConsole(async (errors) => {
      await withWebhookEnv(dir, async () => {
        seedShopeeShop(db);
        const status = await postJson(
          createRetryShipApp(db, async () => {
            throw new Error("SMTP down");
          }),
          {
            code: 3,
            shop_id: 12345,
            data: { ordersn: "ORDER_NO_JOB", status: "RETRY_SHIP" }
          }
        );
        await flushAsyncWork();

        assert.equal(status, 200);
        assert.equal(errors.length, 1);
        assert.equal(errors[0][0], "[webhook] Failed to send RETRY_SHIP alert");
        assert.deepEqual(errors[0][1], { orderSn: "ORDER_NO_JOB", error: "SMTP down" });
      })();
    });
  } finally {
    db.close();
  }
});

test("order_status_push RETRY_SHIP for an unknown shop does not alert", async () => {
  const { db, dir } = createTempDb();
  try {
    await withSilencedConsole(async () => {
      await withWebhookEnv(dir, async () => {
        const notified = [];
        const status = await postJson(
          createRetryShipApp(db, async (orders) => {
            notified.push(orders);
          }),
          {
            code: 3,
            shop_id: 99999,
            data: { ordersn: "ORDER_OTHER_SHOP", status: "RETRY_SHIP" }
          }
        );
        await flushAsyncWork();

        assert.equal(status, 200);
        assert.deepEqual(notified, []);
      })();
    });
  } finally {
    db.close();
  }
});

function seedPendingPaymentJob(db) {
  seedShopeeShop(db);
  upsertDiscoveredJob(db, {
    platform: "shopee",
    shopId: "sp_shop_01",
    orderId: "ORDER_PENDING",
    packageKey: "PKG_PENDING",
    marketplaceStatusBefore: "UNPAID"
  });
  updateJobState(db, "shopee:sp_shop_01:PKG_PENDING", JOB_STATES.SKIPPED_PENDING_PAYMENT, {
    lastError: "Shopee status changed to UNPAID before processing"
  });
}

const READY_TO_SHIP_PUSH = {
  code: 3,
  shop_id: 12345,
  data: {
    ordersn: "ORDER_PENDING",
    package_number: "PKG_PENDING",
    status: "READY_TO_SHIP"
  }
};

for (const missing of ["SHOPEE_WEBHOOK_PARTNER_KEY", "SHOPEE_WEBHOOK_CALLBACK_URL"]) {
  test(`webhook fails closed with 503 when ${missing} is not set`, async () => {
    const { db, dir } = createTempDb();
    try {
      await withSilencedConsole(
        withWebhookEnv(dir, async () => {
          seedPendingPaymentJob(db);
          process.env[missing] = "";

          const status = await postJson(createWebhookApp(db), READY_TO_SHIP_PUSH);

          assert.equal(status, 503);
          const job = getJobByKey(db, "shopee:sp_shop_01:PKG_PENDING");
          assert.equal(job.state, JOB_STATES.SKIPPED_PENDING_PAYMENT);
        })
      );
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("webhook answers 503 for missing verification settings even before the database exists", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shipping-worker-webhook-test-"));
  try {
    await withSilencedConsole(
      withWebhookEnv(dir, async () => {
        const appWithoutDb = createWebhookApp(null);

        process.env.SHOPEE_WEBHOOK_PARTNER_KEY = "";
        assert.equal(await postJson(appWithoutDb, READY_TO_SHIP_PUSH), 503);

        process.env.SHOPEE_WEBHOOK_PARTNER_KEY = TEST_WEBHOOK_PARTNER_KEY;
        process.env.SHOPEE_WEBHOOK_CALLBACK_URL = "";
        assert.equal(await postJson(appWithoutDb, READY_TO_SHIP_PUSH), 503);

        // Fully configured but no database yet: acknowledged, nothing to process.
        process.env.SHOPEE_WEBHOOK_CALLBACK_URL = TEST_WEBHOOK_CALLBACK_URL;
        assert.equal(await postJson(appWithoutDb, READY_TO_SHIP_PUSH), 200);
      })
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

for (const [label, authorization] of [
  ["missing", null],
  ["wrong", "0".repeat(64)]
]) {
  test(`webhook ignores a push with a ${label} signature`, async () => {
    const { db, dir } = createTempDb();
    try {
      await withSilencedConsole(
        withWebhookEnv(dir, async () => {
          seedPendingPaymentJob(db);

          const status = await postJson(createWebhookApp(db), READY_TO_SHIP_PUSH, { authorization });

          assert.equal(status, 200);
          const job = getJobByKey(db, "shopee:sp_shop_01:PKG_PENDING");
          assert.equal(job.state, JOB_STATES.SKIPPED_PENDING_PAYMENT);
        })
      );
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}
