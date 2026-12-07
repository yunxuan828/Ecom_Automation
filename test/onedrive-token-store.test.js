const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { openDatabase, createOneDriveTokenStore } = require("../src/db");

function createTempDbBundle() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shipping-worker-onedrive-store-"));
  const dbPath = path.join(dir, "test.db");
  const logger = {
    info() {},
    warn() {},
    error() {}
  };
  return {
    dir,
    dbPath,
    logger,
    db: openDatabase(dbPath, logger)
  };
}

function closeTempDb(bundle) {
  if (bundle.db && bundle.db.open) {
    bundle.db.close();
  }
  fs.rmSync(bundle.dir, { recursive: true, force: true });
}

test("app_state migration is idempotent and preserves OneDrive state", () => {
  const bundle = createTempDbBundle();
  try {
    const table = bundle.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'app_state'")
      .get();
    assert.equal(table.name, "app_state");

    createOneDriveTokenStore(bundle.db).saveRefreshToken("persisted-refresh-token");
    bundle.db.close();
    bundle.db = openDatabase(bundle.dbPath, bundle.logger);

    assert.equal(
      createOneDriveTokenStore(bundle.db).getRefreshToken(),
      "persisted-refresh-token"
    );
  } finally {
    closeTempDb(bundle);
  }
});

test("empty OneDrive token store seeds from environment", () => {
  const bundle = createTempDbBundle();
  try {
    const store = createOneDriveTokenStore(bundle.db);
    assert.deepEqual(store.seedRefreshTokenIfEmpty("environment-refresh-token"), {
      source: "environment"
    });
    assert.equal(store.getRefreshToken(), "environment-refresh-token");
  } finally {
    closeTempDb(bundle);
  }
});

test("stored OneDrive token wins over a different environment token", () => {
  const bundle = createTempDbBundle();
  try {
    const store = createOneDriveTokenStore(bundle.db);
    store.saveRefreshToken("database-refresh-token");

    assert.deepEqual(store.seedRefreshTokenIfEmpty("environment-refresh-token"), {
      source: "database"
    });
    assert.equal(store.getRefreshToken(), "database-refresh-token");
  } finally {
    closeTempDb(bundle);
  }
});

test("OneDrive refresh health preserves token and clears errors on success", () => {
  const bundle = createTempDbBundle();
  try {
    const store = createOneDriveTokenStore(bundle.db);
    store.saveRefreshToken("database-refresh-token");
    store.recordRefreshError({
      code: "invalid_grant",
      description: "The refresh token expired"
    });

    let health = store.getHealth();
    assert.equal(health.hasRefreshToken, true);
    assert.equal(health.lastSuccessAt, null);
    assert.equal(health.lastError, "invalid_grant: The refresh token expired");

    store.recordRefreshSuccess();
    health = store.getHealth();
    assert.equal(health.hasRefreshToken, true);
    assert.match(health.lastSuccessAt, /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(health.lastError, null);
    assert.equal(store.getRefreshToken(), "database-refresh-token");
  } finally {
    closeTempDb(bundle);
  }
});

test("OneDrive refresh errors store only code and 200 description characters", () => {
  const bundle = createTempDbBundle();
  try {
    const store = createOneDriveTokenStore(bundle.db);
    const secret = "must-not-be-persisted";
    store.recordRefreshError({
      code: "invalid grant",
      description: "x".repeat(250),
      refresh_token: secret,
      responseBody: { refresh_token: secret }
    });

    const row = bundle.db
      .prepare("SELECT value FROM app_state WHERE key = 'onedrive_refresh_last_error'")
      .get();
    assert.equal(row.value, `invalid_grant: ${"x".repeat(200)}`);
    assert.equal(row.value.includes(secret), false);
    assert.equal(row.value.includes("responseBody"), false);
  } finally {
    closeTempDb(bundle);
  }
});
