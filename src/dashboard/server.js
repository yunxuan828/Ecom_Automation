require("../dns-patch");
const fs = require("node:fs");
const path = require("node:path");
const express = require("express");
const session = require("express-session");


require("dotenv").config();

const Database = require("better-sqlite3");

const authRoutes = require("./routes/auth");
const authCallbackRoutes = require("./routes/authCallback");
const apiRoutes = require("./routes/api");
const webhookRoutes = require("./routes/webhook");
const { resolveDashboardSecurityConfig } = require("./security");

// Fail fast: no predictable login / session-secret fallbacks in a public codebase.
let securityConfig;
try {
  securityConfig = resolveDashboardSecurityConfig(process.env);
} catch (error) {
  console.error(`[dashboard] ${error.message}`);
  process.exit(1);
}

function normalizeHttpPath(value, fallback = "/") {
  const source = String(value || fallback || "/").trim() || "/";
  const normalized = source.startsWith("/") ? source : `/${source}`;
  return normalized !== "/" ? normalized.replace(/\/+$/, "") : normalized;
}

// Resolve the DB path the same way the worker does in loadConfig() (src/config.js).
const rootDir = process.cwd();
const dbPath = path.resolve(
  rootDir,
  process.env.DATABASE_PATH || "./data/shipping-worker.db"
);
const webhookPath = normalizeHttpPath(
  process.env.SHOPEE_WEBHOOK_PATH,
  "/shopee/webhook"
);


let db = null;
if (fs.existsSync(dbPath)) {
  db = new Database(dbPath, { readonly: true });
  console.log(`[dashboard] Database opened (read-only): ${dbPath}`);
} else {
  console.warn(
    `[dashboard] Database not found at ${dbPath}. Dashboard will show empty state.`
  );
}

let webhookDb = null;
if (fs.existsSync(dbPath)) {
  webhookDb = new Database(dbPath);
  webhookDb.pragma("journal_mode = WAL");
  webhookDb.pragma("foreign_keys = ON");
  console.log(`[dashboard] Webhook DB opened (read-write): ${dbPath}`);
}

const app = express();
const { host, port } = securityConfig;

app.set('trust proxy', 1);

app.locals.db = db;
app.locals.webhookDb = webhookDb;

// Capture raw body for webhook signature verification before JSON parsing/session auth.
app.use(webhookPath, (req, res, next) => {
  if (req.method !== "POST") {
    return next();
  }

  let rawData = "";
  req.on("data", (chunk) => {
    rawData += chunk;
  });
  req.on("end", () => {
    req.rawBody = rawData;
    try {
      req.body = JSON.parse(rawData);
    } catch {
      req.body = {};
    }
    next();
  });
  req.on("error", () => {
    req.rawBody = rawData;
    req.body = {};
    next();
  });
});

app.use(webhookPath, webhookRoutes);

// Public OAuth callbacks must stay outside session auth.
app.use("/", authCallbackRoutes);

app.use(express.json());
app.use(express.urlencoded({ extended: false }));

app.use(
  session({
    secret: securityConfig.sessionSecret,
    resave: false,
    saveUninitialized: false,
    // Secure cookie is mandatory off-loopback unless DASHBOARD_ALLOW_INSECURE_COOKIE=true (see security.js).
    cookie: { secure: securityConfig.cookieSecure, sameSite: 'lax', httpOnly: true }
  })
);

// Auth routes (no guard — login/logout/me are public)
app.use("/", authRoutes);

// Static files (login.html, index.html, styles.css, app.js)
app.use(express.static(path.join(__dirname, "public")));

// Prevent stale dashboard API data from browser/proxy/CDN caches.
app.use("/api", (req, res, next) => {
  res.set({
    "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate",
    Pragma: "no-cache",
    Expires: "0",
    "Surrogate-Control": "no-store"
  });
  next();
});

// Auth guard for all /api/* except /api/me
function requireAuth(req, res, next) {
  if (req.session && req.session.authenticated) {
    return next();
  }
  res.status(401).json({ error: "Not authenticated" });
}

app.use("/api", requireAuth, apiRoutes);

// Loopback by default; set DASHBOARD_HOST (e.g. 0.0.0.0) to expose it, ideally behind an HTTPS reverse proxy.
app.listen(port, host, () => {
  console.log(`[dashboard] Listening on http://${host}:${port}`);
});

// Graceful shutdown
function shutdown() {
  console.log("[dashboard] Shutting down...");
  if (db) {
    db.close();
  }
  if (webhookDb) {
    webhookDb.close();
  }
  process.exit(0);
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
