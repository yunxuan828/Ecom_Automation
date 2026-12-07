const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const dotenv = require("dotenv");

const { ensureDir } = require("./utils/fs");
const { parseSchedule } = require("./utils/schedule");

dotenv.config();

function parseIntEnv(name, fallback) {
  const raw = process.env[name];
  if (!raw) {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  if (Number.isNaN(parsed)) {
    throw new Error(`Invalid integer in env ${name}: ${raw}`);
  }
  return parsed;
}

function parseBoolEnv(name, fallback) {
  const raw = process.env[name];
  if (!raw) {
    return fallback;
  }
  const normalized = raw.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) {
    return true;
  }
  if (["0", "false", "no", "off"].includes(normalized)) {
    return false;
  }
  throw new Error(`Invalid boolean in env ${name}: ${raw}`);
}

function parseListEnv(name, fallback = []) {
  const raw = process.env[name];
  if (!raw) {
    return fallback;
  }
  return String(raw)
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
}

function normalizeHttpPath(value, fallback) {
  const source = String(value || fallback || "/").trim() || "/";
  return source.startsWith("/") ? source : `/${source}`;
}

function parseScheduleEnv(value) {
  return parseSchedule(String(value || ""));
}

function loadShopsConfig(filePath) {
  if (!fs.existsSync(filePath)) {
    throw new Error(
      `Missing shops config: ${filePath}. Copy config/shops.example.json -> config/shops.json and fill credentials.`
    );
  }
  const raw = fs.readFileSync(filePath, "utf8");
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new Error(`Shops config must be an array: ${filePath}`);
  }
  return parsed.map((shop) => ({
    ...shop,
    enabled: Boolean(shop.enabled)
  }));
}

// Side-effect free so the dashboard process can read SMTP settings without loadConfig().
function loadSmtpConfig() {
  return {
    host: process.env.SMTP_HOST || "",
    port: parseIntEnv("SMTP_PORT", 587),
    secure: parseBoolEnv("SMTP_SECURE", false),
    user: process.env.SMTP_USER || "",
    pass: process.env.SMTP_PASS || "",
    from: process.env.SMTP_FROM || "",
    reauthRecipients: parseListEnv("SMTP_REAUTH_TO"),
    // Falls back to reauthRecipients when unset.
    retryShipRecipients: parseListEnv("SMTP_RETRY_SHIP_TO"),
    reauthSubjectPrefix: process.env.SMTP_REAUTH_SUBJECT_PREFIX || "[Shipping Worker]"
  };
}

function loadConfig() {
  const rootDir = process.cwd();
  const databasePath = path.resolve(
    rootDir,
    process.env.DATABASE_PATH || "./data/shipping-worker.db"
  );
  const lockFilePath = path.resolve(rootDir, process.env.LOCK_FILE_PATH || "./data/shipping-worker.lock");
  const webhookTriggerPath = path.resolve(
    rootDir,
    process.env.WEBHOOK_TRIGGER_PATH || "./data/webhook-trigger"
  );
  const reportOutputDir = path.resolve(rootDir, process.env.REPORT_OUTPUT_DIR || "./out/reports");
  const awbTempDir = path.resolve(rootDir, process.env.AWB_TEMP_DIR || "./out/awb");
  const discoveryReportOutputDir = path.resolve(
    rootDir,
    process.env.DISCOVERY_REPORT_OUTPUT_DIR || path.join(os.homedir(), "Downloads")
  );
  const shopsConfigPath = path.resolve(rootDir, process.env.SHOPS_CONFIG_PATH || "./config/shops.json");
  const lazadaAuthCallbackPath = normalizeHttpPath(
    process.env.LAZADA_AUTH_CALLBACK_PATH,
    "/lazada/auth/callback"
  );
  const lazadaAuthCallbackScheme = process.env.LAZADA_AUTH_CALLBACK_SCHEME || "http";
  const lazadaAuthCallbackHost = process.env.LAZADA_AUTH_CALLBACK_HOST || "127.0.0.1";
  const lazadaAuthCallbackPort = parseIntEnv("LAZADA_AUTH_CALLBACK_PORT", 17888);
  const lazadaAuthCallbackBaseUrl = String(
    process.env.LAZADA_AUTH_CALLBACK_BASE_URL ||
      `${lazadaAuthCallbackScheme}://${lazadaAuthCallbackHost}:${lazadaAuthCallbackPort}`
  ).replace(/\/+$/, "");
  const shopeeAuthCallbackPath = normalizeHttpPath(
    process.env.SHOPEE_AUTH_CALLBACK_PATH,
    "/shopee/auth/callback"
  );
  const shopeeAuthCallbackScheme = process.env.SHOPEE_AUTH_CALLBACK_SCHEME || "http";
  const shopeeAuthCallbackHost = process.env.SHOPEE_AUTH_CALLBACK_HOST || "127.0.0.1";
  const shopeeAuthCallbackPort = parseIntEnv("SHOPEE_AUTH_CALLBACK_PORT", 17988);
  const shopeeAuthCallbackBaseUrl = String(
    process.env.SHOPEE_AUTH_CALLBACK_BASE_URL ||
      `${shopeeAuthCallbackScheme}://${shopeeAuthCallbackHost}:${shopeeAuthCallbackPort}`
  ).replace(/\/+$/, "");
  const processingSchedule = parseScheduleEnv(process.env.PROCESSING_SCHEDULE || "");
  const processingTimezone = process.env.PROCESSING_TIMEZONE || "Asia/Kuala_Lumpur";

  ensureDir(path.dirname(databasePath));
  ensureDir(path.dirname(lockFilePath));
  ensureDir(reportOutputDir);
  ensureDir(awbTempDir);
  ensureDir(discoveryReportOutputDir);

  const shops = loadShopsConfig(shopsConfigPath);

  return {
    nodeEnv: process.env.NODE_ENV || "development",
    logLevel: process.env.LOG_LEVEL || "info",
    databasePath,
    lockFilePath,
    lockStaleMs: parseIntEnv("LOCK_STALE_MS", 2 * 60 * 60 * 1000),
    reportOutputDir,
    awbTempDir,
    discoveryReportOutputDir,
    processLimitPerRun: parseIntEnv("PROCESS_LIMIT_PER_RUN", 200),
    discoveryWindowHours: parseIntEnv("DISCOVERY_WINDOW_HOURS", 72),
    // 25 × 5s ≈ 125s; webhook ready markers typically arrive within 60s.
    // Kept low on purpose: every "not ready" poll counts as a failed API call.
    shopeeDocPollMaxAttempts: parseIntEnv("SHOPEE_DOC_POLL_MAX_ATTEMPTS", 25),
    shopeeDocPollDelayMs: parseIntEnv("SHOPEE_DOC_POLL_DELAY_MS", 5000),
    shopeeTrackingPollMaxAttempts: parseIntEnv("SHOPEE_TRACKING_POLL_MAX_ATTEMPTS", 20),
    shopeeTrackingPollDelayMs: parseIntEnv("SHOPEE_TRACKING_POLL_DELAY_MS", 5000),
    shopeeJobConcurrency: parseIntEnv("SHOPEE_JOB_CONCURRENCY", 5),
    sleepBetweenLoopsMs: parseIntEnv("SLEEP_BETWEEN_LOOPS_MS", 30 * 60 * 1000),
    processingSchedule,
    processingTimezone,
    webhookTriggerPath,
    webhookCheckIntervalMs: parseIntEnv("WEBHOOK_CHECK_INTERVAL_MS", 10000),
    cycleRetryMax: parseIntEnv("CYCLE_RETRY_MAX", 2),
    cycleRetryDelayMs: parseIntEnv("CYCLE_RETRY_DELAY_MS", 180000),
    discoveryTodayOnly: parseBoolEnv("DISCOVERY_TODAY_ONLY", false),
    marketplaceWriteEnabled: parseBoolEnv("MARKETPLACE_WRITE_ENABLED", false),
    shopsConfigPath,
    shops,
    oneDrive: {
      accessToken: process.env.ONEDRIVE_ACCESS_TOKEN || "",
      clientId: process.env.ONEDRIVE_CLIENT_ID || "",
      clientSecret: process.env.ONEDRIVE_CLIENT_SECRET || "",
      tenantId: process.env.ONEDRIVE_TENANT_ID || "common",
      refreshToken: process.env.ONEDRIVE_REFRESH_TOKEN || "",
      driveId: process.env.ONEDRIVE_DRIVE_ID || "",
      folderAwb: process.env.ONEDRIVE_FOLDER_AWB || "/Orders/AirwayBills",
      folderReports: process.env.ONEDRIVE_FOLDER_REPORTS || "/Orders/Reports",
      conflictBehavior: process.env.ONEDRIVE_CONFLICT_BEHAVIOR || "replace"
    },
    n8n: {
      notifyWebhookUrl: process.env.N8N_NOTIFY_WEBHOOK_URL || "",
      notifyWebhookToken: process.env.N8N_NOTIFY_WEBHOOK_TOKEN || ""
    },
    smtp: loadSmtpConfig(),
    lazadaAuth: {
      authHost: process.env.LAZADA_AUTH_HOST || "https://auth.lazada.com",
      callbackScheme: lazadaAuthCallbackScheme,
      callbackHost: lazadaAuthCallbackHost,
      callbackPort: lazadaAuthCallbackPort,
      callbackPath: lazadaAuthCallbackPath,
      callbackBaseUrl: lazadaAuthCallbackBaseUrl,
      redirectUri: `${lazadaAuthCallbackBaseUrl}${lazadaAuthCallbackPath}`,
      stateSecret: process.env.LAZADA_AUTH_STATE_SECRET || "",
      stateMaxAgeMs: parseIntEnv("LAZADA_AUTH_STATE_MAX_AGE_MS", 30 * 60 * 1000),
      warningDays: parseIntEnv("LAZADA_REAUTH_WARNING_DAYS", 7),
      emailCooldownHours: parseIntEnv("LAZADA_REAUTH_EMAIL_COOLDOWN_HOURS", 24)
    },
    shopeeAuth: {
      authHost: process.env.SHOPEE_AUTH_HOST || "https://openplatform.sandbox.test-stable.shopee.sg",
      callbackScheme: shopeeAuthCallbackScheme,
      callbackHost: shopeeAuthCallbackHost,
      callbackPort: shopeeAuthCallbackPort,
      callbackPath: shopeeAuthCallbackPath,
      callbackBaseUrl: shopeeAuthCallbackBaseUrl,
      redirectUri: `${shopeeAuthCallbackBaseUrl}${shopeeAuthCallbackPath}`,
      stateSecret: process.env.SHOPEE_AUTH_STATE_SECRET || "",
      stateMaxAgeMs: parseIntEnv("SHOPEE_AUTH_STATE_MAX_AGE_MS", 30 * 60 * 1000)
    }
  };
}

module.exports = {
  loadConfig,
  loadSmtpConfig
};
