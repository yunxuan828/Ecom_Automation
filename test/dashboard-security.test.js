const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const express = require("express");

const {
  resolveDashboardSecurityConfig,
  verifyDashboardLogin,
  isLoopbackHost
} = require("../src/dashboard/security");
const { createAuthRouter, createLoginThrottle } = require("../src/dashboard/routes/auth");
const { loadConfig } = require("../src/config");

// Dummy values used only by this test file.
const TEST_PASS = "unit-test-dashboard-pass";
const TEST_SESSION_SECRET = "unit-test-session-secret-0123456789abcdef";

test("dashboard config requires DASHBOARD_PASS and DASHBOARD_SESSION_SECRET", () => {
  assert.throws(() => resolveDashboardSecurityConfig({}), /DASHBOARD_PASS must be set/);
  assert.throws(
    () => resolveDashboardSecurityConfig({ DASHBOARD_PASS: TEST_PASS }),
    /DASHBOARD_SESSION_SECRET must be set/
  );
  assert.throws(
    () => resolveDashboardSecurityConfig({ DASHBOARD_SESSION_SECRET: TEST_SESSION_SECRET }),
    /DASHBOARD_PASS must be set/
  );
});

test("dashboard config rejects legacy placeholder values and short session secrets", () => {
  for (const placeholder of ["changeme", "change-me"]) {
    assert.throws(
      () =>
        resolveDashboardSecurityConfig({
          DASHBOARD_PASS: placeholder,
          DASHBOARD_SESSION_SECRET: TEST_SESSION_SECRET
        }),
      /DASHBOARD_PASS must be set/
    );
  }
  assert.throws(
    () =>
      resolveDashboardSecurityConfig({
        DASHBOARD_PASS: TEST_PASS,
        DASHBOARD_SESSION_SECRET: "change-this-to-random-string"
      }),
    /DASHBOARD_SESSION_SECRET must be set/
  );
  assert.throws(
    () =>
      resolveDashboardSecurityConfig({
        DASHBOARD_PASS: TEST_PASS,
        DASHBOARD_SESSION_SECRET: "too-short"
      }),
    /at least 32 characters/
  );
});

test("dashboard binds to loopback with a non-secure cookie unless configured", () => {
  const defaults = resolveDashboardSecurityConfig({
    DASHBOARD_PASS: TEST_PASS,
    DASHBOARD_SESSION_SECRET: TEST_SESSION_SECRET
  });
  assert.equal(defaults.host, "127.0.0.1");
  assert.equal(defaults.port, 3080);
  assert.equal(defaults.username, "admin");
  assert.equal(defaults.cookieSecure, false);

  const custom = resolveDashboardSecurityConfig({
    DASHBOARD_PASS: TEST_PASS,
    DASHBOARD_SESSION_SECRET: TEST_SESSION_SECRET,
    DASHBOARD_HOST: "0.0.0.0",
    DASHBOARD_PORT: "4100",
    DASHBOARD_USER: "ops",
    DASHBOARD_COOKIE_SECURE: "true"
  });
  assert.equal(custom.host, "0.0.0.0");
  assert.equal(custom.port, 4100);
  assert.equal(custom.username, "ops");
  assert.equal(custom.cookieSecure, true);
});

test("non-loopback DASHBOARD_HOST requires a Secure cookie or an explicit opt-out", () => {
  const base = { DASHBOARD_PASS: TEST_PASS, DASHBOARD_SESSION_SECRET: TEST_SESSION_SECRET };

  for (const host of ["0.0.0.0", "::", "192.0.2.10", "dashboard.example.test"]) {
    assert.equal(isLoopbackHost(host), false);
    assert.throws(
      () => resolveDashboardSecurityConfig({ ...base, DASHBOARD_HOST: host }),
      /not loopback, so DASHBOARD_COOKIE_SECURE=true is required/
    );
    assert.throws(
      () => resolveDashboardSecurityConfig({ ...base, DASHBOARD_HOST: host, DASHBOARD_COOKIE_SECURE: "false" }),
      /DASHBOARD_ALLOW_INSECURE_COOKIE/
    );
    assert.equal(
      resolveDashboardSecurityConfig({ ...base, DASHBOARD_HOST: host, DASHBOARD_COOKIE_SECURE: "true" })
        .cookieSecure,
      true
    );
    assert.equal(
      resolveDashboardSecurityConfig({ ...base, DASHBOARD_HOST: host, DASHBOARD_ALLOW_INSECURE_COOKIE: "true" })
        .cookieSecure,
      false
    );
  }

  for (const host of ["127.0.0.1", "127.0.0.2", "localhost", "::1", "[::1]"]) {
    assert.equal(isLoopbackHost(host), true);
    assert.equal(resolveDashboardSecurityConfig({ ...base, DASHBOARD_HOST: host }).cookieSecure, false);
  }
});

test("login throttle blocks an IP after 5 failures and recovers after the window", () => {
  let clock = 1_000_000;
  const throttle = createLoginThrottle({ now: () => clock });

  for (let attempt = 0; attempt < 4; attempt += 1) {
    throttle.recordFailure("203.0.113.5");
  }
  assert.equal(throttle.retryAfterSeconds("203.0.113.5"), 0);
  throttle.recordFailure("203.0.113.5");
  assert.equal(throttle.retryAfterSeconds("203.0.113.5"), 15 * 60);
  assert.equal(throttle.retryAfterSeconds("203.0.113.6"), 0);

  clock += 15 * 60 * 1000 - 1000;
  assert.equal(throttle.retryAfterSeconds("203.0.113.5"), 1);
  clock += 1000;
  assert.equal(throttle.retryAfterSeconds("203.0.113.5"), 0);

  for (let attempt = 0; attempt < 5; attempt += 1) {
    throttle.recordFailure("203.0.113.7");
  }
  throttle.reset("203.0.113.7");
  assert.equal(throttle.retryAfterSeconds("203.0.113.7"), 0);
});

test("login throttle keeps its memory bounded", () => {
  const throttle = createLoginThrottle({ maxTrackedIps: 3 });
  for (let index = 0; index < 5; index += 1) {
    throttle.recordFailure(`198.51.100.${index}`);
  }
  // Only the newest entries survive; a dropped IP simply starts counting again.
  for (let attempt = 0; attempt < 5; attempt += 1) {
    throttle.recordFailure("198.51.100.4");
  }
  assert.ok(throttle.retryAfterSeconds("198.51.100.4") > 0);
});

test("POST /login returns 429 after 5 failed attempts, even for the right password", async () => {
  const env = { DASHBOARD_USER: "ops", DASHBOARD_PASS: TEST_PASS };
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.session = { save: (callback) => callback(null) };
    next();
  });
  app.use(
    "/",
    createAuthRouter({ verifyLogin: (username, password) => verifyDashboardLogin(username, password, env) })
  );

  const server = await new Promise((resolve) => {
    const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
  });
  const login = async (password) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/login`, {
      method: "POST",
      headers: { "content-type": "application/json", connection: "close" },
      body: JSON.stringify({ username: "ops", password })
    });
    await response.text();
    return response;
  };

  try {
    // A success in between resets the counter.
    assert.equal((await login("wrong")).status, 401);
    assert.equal((await login(TEST_PASS)).status, 200);

    for (let attempt = 0; attempt < 5; attempt += 1) {
      assert.equal((await login("wrong")).status, 401);
    }
    const blocked = await login("wrong");
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers.get("retry-after")) > 0);
    assert.equal((await login(TEST_PASS)).status, 429);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("dashboard login fails closed without a configured password", () => {
  assert.equal(verifyDashboardLogin("admin", "changeme", {}), false);
  assert.equal(verifyDashboardLogin("admin", "", { DASHBOARD_PASS: "" }), false);
  assert.equal(verifyDashboardLogin("admin", "changeme", { DASHBOARD_PASS: "changeme" }), false);

  const env = { DASHBOARD_USER: "ops", DASHBOARD_PASS: TEST_PASS };
  assert.equal(verifyDashboardLogin("ops", TEST_PASS, env), true);
  assert.equal(verifyDashboardLogin("ops", "wrong", env), false);
  assert.equal(verifyDashboardLogin("admin", TEST_PASS, env), false);
  assert.equal(verifyDashboardLogin(undefined, undefined, env), false);
  assert.equal(verifyDashboardLogin({ $ne: null }, TEST_PASS, env), false);
});

test("dashboard server exits with a clear error when secrets are missing", () => {
  const env = { ...process.env, DOTENV_CONFIG_PATH: path.join(__dirname, "does-not-exist.env") };
  delete env.DASHBOARD_PASS;
  delete env.DASHBOARD_SESSION_SECRET;
  const result = spawnSync(
    process.execPath,
    [path.join(__dirname, "..", "src", "dashboard", "server.js")],
    { env, cwd: require("node:os").tmpdir(), encoding: "utf8", timeout: 30000 }
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Dashboard refused to start/);
  assert.match(result.stderr, /DASHBOARD_PASS/);
  assert.match(result.stderr, /DASHBOARD_SESSION_SECRET/);
});

test("dashboard server refuses a non-loopback bind without a Secure cookie", () => {
  const env = {
    ...process.env,
    DOTENV_CONFIG_PATH: path.join(__dirname, "does-not-exist.env"),
    DASHBOARD_PASS: TEST_PASS,
    DASHBOARD_SESSION_SECRET: TEST_SESSION_SECRET,
    DASHBOARD_HOST: "0.0.0.0"
  };
  delete env.DASHBOARD_COOKIE_SECURE;
  delete env.DASHBOARD_ALLOW_INSECURE_COOKIE;
  const result = spawnSync(
    process.execPath,
    [path.join(__dirname, "..", "src", "dashboard", "server.js")],
    { env, cwd: require("node:os").tmpdir(), encoding: "utf8", timeout: 30000 }
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Dashboard refused to start/);
  assert.match(result.stderr, /DASHBOARD_COOKIE_SECURE=true is required/);
});

test("MARKETPLACE_WRITE_ENABLED defaults to discovery-only", (t) => {
  const original = process.env.MARKETPLACE_WRITE_ENABLED;
  t.after(() => {
    if (original === undefined) delete process.env.MARKETPLACE_WRITE_ENABLED;
    else process.env.MARKETPLACE_WRITE_ENABLED = original;
  });
  const originalShopsPath = process.env.SHOPS_CONFIG_PATH;
  t.after(() => {
    if (originalShopsPath === undefined) delete process.env.SHOPS_CONFIG_PATH;
    else process.env.SHOPS_CONFIG_PATH = originalShopsPath;
  });
  process.env.SHOPS_CONFIG_PATH = path.join(__dirname, "..", "config", "shops.example.json");

  delete process.env.MARKETPLACE_WRITE_ENABLED;
  assert.equal(loadConfig().marketplaceWriteEnabled, false);

  process.env.MARKETPLACE_WRITE_ENABLED = "true";
  assert.equal(loadConfig().marketplaceWriteEnabled, true);
});
