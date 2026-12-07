const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const express = require("express");
const Database = require("better-sqlite3");

const apiRoutes = require("../src/dashboard/routes/api");
const { openDatabase, createOneDriveTokenStore } = require("../src/db");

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

test("dashboard returns safe OneDrive token health without leaking token", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shipping-worker-onedrive-health-"));
  const db = openDatabase(path.join(dir, "test.db"), createLogger());
  const secret = "stored-refresh-token-must-not-leak";
  try {
    const store = createOneDriveTokenStore(db);
    store.saveRefreshToken(secret);
    const app = createDashboardApp(db);

    let response = await requestJson(app, "/dashboard");
    assert.equal(response.status, 200);
    assert.deepEqual(response.data.oneDriveTokenHealth, {
      status: "pending",
      hasRefreshToken: true,
      lastSuccessAt: null,
      lastError: null
    });

    store.recordRefreshSuccess();
    response = await requestJson(app, "/dashboard");
    assert.equal(response.data.oneDriveTokenHealth.status, "healthy");
    assert.match(response.data.oneDriveTokenHealth.lastSuccessAt, /^\d{4}-\d{2}-\d{2}T/);

    store.recordRefreshError({
      code: "invalid_grant",
      description: "Refresh token expired"
    });
    response = await requestJson(app, "/dashboard");
    assert.equal(response.data.oneDriveTokenHealth.status, "error");
    assert.equal(
      response.data.oneDriveTokenHealth.lastError,
      "invalid_grant: Refresh token expired"
    );
    assert.equal(JSON.stringify(response.data).includes(secret), false);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("dashboard reports missing when legacy database has no app_state table", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shipping-worker-onedrive-legacy-"));
  const db = new Database(path.join(dir, "legacy.db"));
  try {
    db.exec("CREATE TABLE legacy_marker (id INTEGER PRIMARY KEY)");
    const response = await requestJson(createDashboardApp(db), "/dashboard");

    assert.equal(response.status, 200);
    assert.deepEqual(response.data.oneDriveTokenHealth, {
      status: "missing",
      hasRefreshToken: false,
      lastSuccessAt: null,
      lastError: null
    });
    const table = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'app_state'")
      .get();
    assert.equal(table, undefined);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
