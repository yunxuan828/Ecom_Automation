const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { withProcessLock } = require("../src/lock");

function createLogger() {
  return {
    info() {},
    warn() {},
    error() {}
  };
}

test("withProcessLock removes orphaned lock pid and runs callback", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shipping-worker-lock-"));
  const lockPath = path.join(dir, "shipping-worker.lock");
  fs.writeFileSync(lockPath, "999999", "utf8");

  let called = false;
  await withProcessLock(lockPath, 2 * 60 * 60 * 1000, createLogger(), async () => {
    called = true;
    assert.equal(fs.existsSync(lockPath), true);
  });

  assert.equal(called, true);
  assert.equal(fs.existsSync(lockPath), false);
});
