const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const express = require("express");

const apiRoutes = require("../src/dashboard/routes/api");
const {
  openDatabase,
  upsertShops,
  recordShopeePartnerKeyExpired,
  clearShopeePartnerKeyExpired,
  listShopeePartnerKeyExpiries
} = require("../src/db");

function createLogger() {
  return {
    info() {},
    warn() {},
    error() {}
  };
}

function createDashboardApp(db) {
  const app = express();
  app.locals.db = db;
  app.use("/", apiRoutes);
  return app;
}

async function requestJson(app, urlPath) {
  const server = await new Promise((resolve) => {
    const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
  });
  try {
    const address = server.address();
    const response = await fetch(`http://127.0.0.1:${address.port}${urlPath}`, {
      headers: {
        connection: "close"
      }
    });
    return {
      status: response.status,
      data: await response.json()
    };
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
}

function withTempDb(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shipping-worker-partner-key-"));
  const db = openDatabase(path.join(dir, "test.db"), createLogger());
  return Promise.resolve()
    .then(() => fn(db))
    .finally(() => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

test("partner key expiry rows keep the first detection and clear per shop", () =>
  withTempDb((db) => {
    const first = recordShopeePartnerKeyExpired(db, "sp_demo_e", { error: "HTTP 403 Forbidden" });
    const second = recordShopeePartnerKeyExpired(db, "sp_demo_e", { error: "x".repeat(2000) });
    recordShopeePartnerKeyExpired(db, "sp_demo_a", { error: "HTTP 403 Forbidden" });
    db.prepare("INSERT INTO app_state (key, value, updated_at) VALUES (?, ?, ?)").run(
      "shopee_partner_key_expired:sp_broken",
      "not-json",
      "2026-09-25T01:00:00.000Z"
    );

    assert.equal(second.detectedAt, first.detectedAt);
    assert.equal(second.error.length, 1000);

    let expiries = listShopeePartnerKeyExpiries(db);
    assert.deepEqual([...expiries.keys()].sort(), ["sp_demo_a", "sp_demo_e"]);

    assert.equal(clearShopeePartnerKeyExpired(db, "sp_demo_e"), true);
    assert.equal(clearShopeePartnerKeyExpired(db, "sp_demo_e"), false);
    expiries = listShopeePartnerKeyExpiries(db);
    assert.deepEqual([...expiries.keys()], ["sp_demo_a"]);
  }));

test("dashboard shows Partner key expired instead of Token expired for the flagged Shopee shop", () =>
  withTempDb(async (db) => {
    upsertShops(db, [
      {
        id: "sp_demo_e",
        platform: "shopee",
        shopName: "DemoShopE",
        enabled: true,
        partnerId: "2000001",
        partnerKey: "secret-partner-key",
        tokenExpiryEpochSec: 1
      },
      {
        id: "sp_demo_a",
        platform: "shopee",
        shopName: "DemoShopA",
        enabled: true,
        partnerId: "2000001",
        partnerKey: "secret-partner-key",
        tokenExpiryEpochSec: 1
      },
      {
        id: "sp_demo_c",
        platform: "shopee",
        shopName: "DemoShopC",
        enabled: false,
        partnerId: "2000001",
        partnerKey: "secret-partner-key"
      }
    ]);
    const recorded = recordShopeePartnerKeyExpired(db, "sp_demo_e", {
      error: 'HTTP 403 Forbidden: {"error":"error_partner_key_expired"}'
    });
    recordShopeePartnerKeyExpired(db, "sp_demo_c", { error: "disabled shop" });

    const response = await requestJson(createDashboardApp(db), "/dashboard");
    assert.equal(response.status, 200);
    const byShop = new Map(response.data.authWarnings.map((warning) => [warning.shopId, warning]));

    assert.deepEqual(byShop.get("sp_demo_e").warnings, ["Partner key expired"]);
    assert.equal(byShop.get("sp_demo_e").partnerKeyExpiredAt, recorded.detectedAt);
    assert.deepEqual(byShop.get("sp_demo_a").warnings, ["Token expired"]);
    assert.equal(byShop.get("sp_demo_a").partnerKeyExpiredAt, null);
    assert.equal(byShop.has("sp_demo_c"), false);
    assert.equal(JSON.stringify(response.data).includes("secret-partner-key"), false);
  }));
