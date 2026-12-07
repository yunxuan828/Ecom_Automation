const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const childProcess = require("node:child_process");
const express = require("express");

const originalExecSync = childProcess.execSync;
let restartCalls = 0;
childProcess.execSync = (...args) => {
  restartCalls += 1;
  throw new Error(`Unexpected execSync call: ${args[0]}`);
};
const apiRoutes = require("../src/dashboard/routes/api");
childProcess.execSync = originalExecSync;

const {
  openDatabase,
  seedScheduleSettingsIfEmpty,
  getScheduleSettings,
  saveScheduleSettings
} = require("../src/db");

function createTempDbBundle() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shipping-worker-schedule-test-"));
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

function closeTempDb(bundle) {
  bundle.db.close();
  fs.rmSync(bundle.dir, { recursive: true, force: true });
}

function createScheduleApp(db) {
  const app = express();
  app.locals.webhookDb = db;
  app.use(express.json());
  app.use((req, _res, next) => {
    req.session = {
      username: "test-user"
    };
    next();
  });
  app.use("/", apiRoutes);
  return app;
}

async function requestJson(app, method, urlPath, body) {
  const server = await new Promise((resolve) => {
    const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
  });
  try {
    const address = server.address();
    const response = await fetch(`http://127.0.0.1:${address.port}${urlPath}`, {
      method,
      headers: {
        "content-type": "application/json",
        connection: "close"
      },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    let data = {};
    try {
      data = await response.json();
    } catch {
      data = {};
    }
    return {
      status: response.status,
      data
    };
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
}

test("schedule settings seed only inserts first-run env value", () => {
  const bundle = createTempDbBundle();
  try {
    seedScheduleSettingsIfEmpty(bundle.db, { scheduleStr: "mon-sat:09:00,mon-sat:14:00" });
    let settings = getScheduleSettings(bundle.db);
    assert.equal(settings.scheduleStr, "mon-sat:09:00,mon-sat:14:00");
    assert.equal(settings.paused, false);
    assert.equal(settings.updatedBy, "env-seed");

    seedScheduleSettingsIfEmpty(bundle.db, { scheduleStr: "sun:10:00" });
    settings = getScheduleSettings(bundle.db);
    assert.equal(settings.scheduleStr, "mon-sat:09:00,mon-sat:14:00");
    assert.equal(settings.parsedSchedule.length, 2);
  } finally {
    closeTempDb(bundle);
  }
});

test("schedule settings save and get round-trip paused flag and audit fields", () => {
  const bundle = createTempDbBundle();
  try {
    const saved = saveScheduleSettings(bundle.db, {
      scheduleStr: "mon-fri:08:30,sat:12:00",
      paused: true,
      updatedBy: "alice"
    });
    assert.equal(saved.scheduleStr, "mon-fri:08:30,sat:12:00");
    assert.equal(saved.paused, true);
    assert.equal(saved.updatedBy, "alice");
    assert.match(saved.updatedAt, /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(saved.parsedSchedule.length, 2);

    const settings = getScheduleSettings(bundle.db);
    assert.equal(settings.scheduleStr, "mon-fri:08:30,sat:12:00");
    assert.equal(settings.paused, true);
    assert.equal(settings.updatedBy, "alice");
  } finally {
    closeTempDb(bundle);
  }
});

test("schedule API validates schedules and never calls restartWorker", async () => {
  restartCalls = 0;
  const bundle = createTempDbBundle();
  try {
    const app = createScheduleApp(bundle.db);

    const malformed = await requestJson(app, "PUT", "/schedule", {
      scheduleStr: "mon-sat:09:00,nope",
      paused: false
    });
    assert.equal(malformed.status, 400);
    assert.match(malformed.data.error, /malformed/i);

    const emptyActive = await requestJson(app, "PUT", "/schedule", {
      scheduleStr: "",
      paused: false
    });
    assert.equal(emptyActive.status, 400);
    assert.match(emptyActive.data.error, /at least one run window/i);

    const pausedEmpty = await requestJson(app, "PUT", "/schedule", {
      scheduleStr: "",
      paused: true
    });
    assert.equal(pausedEmpty.status, 200);
    assert.deepEqual(pausedEmpty.data, { ok: true });

    const valid = await requestJson(app, "PUT", "/schedule", {
      scheduleStr: "mon-sat:09:00,mon-sat:14:00",
      paused: false
    });
    assert.equal(valid.status, 200);
    assert.deepEqual(valid.data, { ok: true });
    assert.equal(restartCalls, 0);

    const settings = getScheduleSettings(bundle.db);
    assert.equal(settings.scheduleStr, "mon-sat:09:00,mon-sat:14:00");
    assert.equal(settings.paused, false);
    assert.equal(settings.updatedBy, "test-user");

    const fetched = await requestJson(app, "GET", "/schedule");
    assert.equal(fetched.status, 200);
    assert.equal(fetched.data.scheduleStr, "mon-sat:09:00,mon-sat:14:00");
    assert.equal(fetched.data.parsedSchedule.length, 2);
    assert.equal(fetched.data.parsedSchedule[0].label, "mon,tue,wed,thu,fri,sat@09:00");
  } finally {
    closeTempDb(bundle);
  }
});
