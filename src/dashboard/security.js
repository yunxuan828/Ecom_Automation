const crypto = require("node:crypto");

// Values that shipped as placeholders in older templates. They are public
// knowledge, so they are treated the same as "not set".
const PLACEHOLDER_VALUES = new Set([
  "changeme",
  "change-me",
  "change-this-to-random-string",
  "admin",
  "password"
]);

const MIN_SESSION_SECRET_LENGTH = 32;
const DEFAULT_DASHBOARD_HOST = "127.0.0.1";
const DEFAULT_DASHBOARD_PORT = 3080;

function isTruthy(value) {
  return ["1", "true", "yes", "on"].includes(String(value || "").trim().toLowerCase());
}

function isUsableSecret(value) {
  const text = String(value || "");
  return text.trim().length > 0 && !PLACEHOLDER_VALUES.has(text.trim().toLowerCase());
}

function isLoopbackHost(host) {
  const value = String(host || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  return value === "localhost" || value === "::1" || /^127(\.\d{1,3}){3}$/.test(value);
}

/**
 * Resolve the dashboard login / session / bind settings from the environment.
 * Throws a descriptive error instead of falling back to predictable defaults.
 */
function resolveDashboardSecurityConfig(env = process.env) {
  const problems = [];

  if (!isUsableSecret(env.DASHBOARD_PASS)) {
    problems.push("DASHBOARD_PASS must be set to a non-placeholder value");
  }
  if (!isUsableSecret(env.DASHBOARD_SESSION_SECRET)) {
    problems.push("DASHBOARD_SESSION_SECRET must be set to a non-placeholder value");
  } else if (String(env.DASHBOARD_SESSION_SECRET).length < MIN_SESSION_SECRET_LENGTH) {
    problems.push(
      `DASHBOARD_SESSION_SECRET must be at least ${MIN_SESSION_SECRET_LENGTH} characters of random data`
    );
  }

  const host = String(env.DASHBOARD_HOST || "").trim() || DEFAULT_DASHBOARD_HOST;
  const cookieSecure = isTruthy(env.DASHBOARD_COOKIE_SECURE);
  if (!isLoopbackHost(host) && !cookieSecure && !isTruthy(env.DASHBOARD_ALLOW_INSECURE_COOKIE)) {
    problems.push(
      `DASHBOARD_HOST=${host} is not loopback, so DASHBOARD_COOKIE_SECURE=true is required ` +
        "(serve the dashboard over HTTPS); set DASHBOARD_ALLOW_INSECURE_COOKIE=true only to " +
        "knowingly send the session cookie over plain HTTP"
    );
  }

  if (problems.length > 0) {
    throw new Error(
      `Dashboard refused to start: ${problems.join("; ")}. ` +
        "Set them in .env (see .env.example); there are no built-in defaults."
    );
  }

  return {
    username: String(env.DASHBOARD_USER || "").trim() || "admin",
    password: String(env.DASHBOARD_PASS),
    sessionSecret: String(env.DASHBOARD_SESSION_SECRET),
    host,
    port: Number(env.DASHBOARD_PORT) || DEFAULT_DASHBOARD_PORT,
    cookieSecure
  };
}

function timingSafeStringEqual(left, right) {
  const a = crypto.createHash("sha256").update(String(left)).digest();
  const b = crypto.createHash("sha256").update(String(right)).digest();
  return crypto.timingSafeEqual(a, b);
}

/**
 * Check a login attempt. Fails closed: without a usable DASHBOARD_PASS nobody can log in.
 */
function verifyDashboardLogin(username, password, env = process.env) {
  if (typeof username !== "string" || typeof password !== "string") {
    return false;
  }
  if (!isUsableSecret(env.DASHBOARD_PASS)) {
    return false;
  }
  const validUser = String(env.DASHBOARD_USER || "").trim() || "admin";
  const userOk = timingSafeStringEqual(username, validUser);
  const passOk = timingSafeStringEqual(password, String(env.DASHBOARD_PASS));
  return userOk && passOk;
}

module.exports = {
  DEFAULT_DASHBOARD_HOST,
  DEFAULT_DASHBOARD_PORT,
  MIN_SESSION_SECRET_LENGTH,
  isLoopbackHost,
  resolveDashboardSecurityConfig,
  verifyDashboardLogin
};
