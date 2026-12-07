const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// shopConfigMirror resolves SHOPS_CONFIG_PATH when it is first required, so point it
// at a temp directory before loading the module (node --test isolates each file).
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipping-worker-mirror-test-"));
const shopsPath = path.join(tempDir, "shops.json");
process.env.SHOPS_CONFIG_PATH = shopsPath;

const { exportShopsJsonFromDb } = require("../src/dashboard/routes/shopConfigMirror");
const { openDatabase, upsertShops } = require("../src/db");

const silentLogger = { info() {}, warn() {}, error() {} };
const modeOf = (filePath) => fs.statSync(filePath).mode & 0o777;

test(
  "shop config mirror and its backup are written owner-only (0600)",
  { skip: process.platform === "win32" ? "POSIX file modes are not enforced on Windows" : false },
  (t) => {
    const db = openDatabase(path.join(tempDir, "test.db"), silentLogger);
    t.after(() => {
      db.close();
      fs.rmSync(tempDir, { recursive: true, force: true });
    });
    upsertShops(db, [
      { id: "sp_shop_01", platform: "shopee", enabled: true, shopName: "Shopee Test Shop", shopId: "12345" }
    ]);

    // Pre-existing files with loose permissions, as an older version would have left them.
    fs.writeFileSync(shopsPath, "[]\n", { mode: 0o644 });
    fs.writeFileSync(`${shopsPath}.bak`, "[]\n", { mode: 0o644 });
    fs.writeFileSync(`${shopsPath}.tmp`, "stale\n", { mode: 0o644 });
    for (const filePath of [shopsPath, `${shopsPath}.bak`, `${shopsPath}.tmp`]) {
      fs.chmodSync(filePath, 0o644);
    }

    const shops = exportShopsJsonFromDb(db);

    assert.equal(shops.length, 1);
    assert.equal(JSON.parse(fs.readFileSync(shopsPath, "utf8"))[0].id, "sp_shop_01");
    assert.equal(modeOf(shopsPath), 0o600);
    assert.equal(modeOf(`${shopsPath}.bak`), 0o600);
    assert.equal(fs.existsSync(`${shopsPath}.tmp`), false);

    // A fresh write with no previous file is owner-only too.
    fs.rmSync(shopsPath);
    exportShopsJsonFromDb(db);
    assert.equal(modeOf(shopsPath), 0o600);
  }
);
