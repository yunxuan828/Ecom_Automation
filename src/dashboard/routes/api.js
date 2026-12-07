const { execSync } = require("node:child_process");
const { Router } = require("express");
const dbApi = require("../../db");
const { JOB_STATES } = require("../../constants");
const { createLazadaClient } = require("../../platforms/lazadaClient");
const { createShopeeClient } = require("../../platforms/shopeeClient");
const {
  describeShopeePartnerKeyExpiry,
  observeShopeePartnerKey,
  confirmShopeePartnerKeyExpiry,
  parseConsoleExpiryDate
} = require("../../platforms/shopeePartnerKey");
const { parseSchedule, formatScheduleEntry } = require("../../utils/schedule");
const { createLazadaReauthState } = require("../../auth/lazadaReauthState");
const { createShopeeAuthState } = require("../../auth/shopeeAuthState");
const {
  getPersistedShops,
  getPersistedShopById,
  exportShopsJsonFromDb
} = require("./shopConfigMirror");

const router = Router();

const SECRET_MASK = "••••";
const EDITABLE_FIELDS_COMMON = ["shopName", "enabled", "statusFilter", "apiHost"];
const EDITABLE_FIELDS_LAZADA = ["sellerId", "shortCode", "region", "appKey", "appSecret", "awbDocType"];
const EDITABLE_FIELDS_SHOPEE = ["partnerId", "partnerKey", "shopId"];
const DASHBOARD_JOB_STATES = Object.values(JOB_STATES);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const ALLOWED_CONFIG_KEYS = new Set([
  "id", "platform", "shopName", "sellerId", "shortCode", "region",
  "apiHost", "enabled", "shopId", "partnerId",
  "tokenExpiryEpochSec", "refreshExpiryEpochSec",
  "statusFilter", "awbDocType",
  "reauthStatus", "reauthRequestedAt", "reauthCompletedAt",
  "lastReauthError", "lastReauthUrlSentAt"
]);

function parseConfigJson(raw) {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function buildStateCountMap(rows, states = DASHBOARD_JOB_STATES) {
  const counts = states.reduce((acc, state) => {
    acc[state] = 0;
    return acc;
  }, {});
  for (const row of rows || []) {
    counts[row.state] = row.count;
  }
  return counts;
}

function sanitizeConfig(config) {
  if (!config) return {};
  const safe = {};
  for (const key of ALLOWED_CONFIG_KEYS) {
    if (key in config) safe[key] = config[key];
  }
  safe.hasAccessToken = Boolean(
    config.accessToken &&
    typeof config.accessToken === "string" &&
    config.accessToken.trim().length > 0 &&
    !config.accessToken.startsWith("__")
  );
  safe.hasRefreshToken = Boolean(
    config.refreshToken &&
    typeof config.refreshToken === "string" &&
    config.refreshToken.trim().length > 0 &&
    !config.refreshToken.startsWith("__")
  );
  return safe;
}

function computeTokenStatus(config) {
  const nowSec = Math.floor(Date.now() / 1000);
  const WARN_SEC = 7 * 24 * 60 * 60;

  const tokenExp = Number(config.tokenExpiryEpochSec);
  let accessStatus = "unknown";
  if (Number.isFinite(tokenExp) && tokenExp > 0) {
    if (tokenExp <= nowSec) accessStatus = "expired";
    else if (tokenExp <= nowSec + WARN_SEC) accessStatus = "warning";
    else accessStatus = "valid";
  }

  const refreshExp = Number(config.refreshExpiryEpochSec);
  let refreshStatus = "unknown";
  if (Number.isFinite(refreshExp) && refreshExp > 0) {
    if (refreshExp <= nowSec) refreshStatus = "expired";
    else if (refreshExp <= nowSec + WARN_SEC) refreshStatus = "warning";
    else refreshStatus = "valid";
  }

  return {
    accessStatus,
    refreshStatus,
    tokenExpiryIso: Number.isFinite(tokenExp) && tokenExp > 0
      ? new Date(tokenExp * 1000).toISOString() : null,
    refreshExpiryIso: Number.isFinite(refreshExp) && refreshExp > 0
      ? new Date(refreshExp * 1000).toISOString() : null
  };
}

function safeQuery(db, sql, params) {
  if (!db) return [];
  try {
    return params ? db.prepare(sql).all(params) : db.prepare(sql).all();
  } catch {
    return [];
  }
}

function safeGet(db, sql, params) {
  if (!db) return null;
  try {
    return params ? db.prepare(sql).get(params) : db.prepare(sql).get();
  } catch {
    return null;
  }
}

function getOneDriveTokenHealth(db) {
  const missing = {
    status: "missing",
    hasRefreshToken: false,
    lastSuccessAt: null,
    lastError: null
  };
  if (!db) {
    return missing;
  }

  try {
    const health = dbApi.createOneDriveTokenStore(db).getHealth();
    let status = "missing";
    if (health.lastError) {
      status = "error";
    } else if (health.lastSuccessAt) {
      status = "healthy";
    } else if (health.hasRefreshToken) {
      status = "pending";
    }
    return {
      status,
      hasRefreshToken: health.hasRefreshToken,
      lastSuccessAt: health.lastSuccessAt,
      lastError: health.lastError
    };
  } catch (error) {
    const message = String(error.message || error);
    if (message.includes("no such table: app_state")) {
      return missing;
    }
    return {
      ...missing,
      status: "error",
      lastError: "Unable to read OneDrive token health"
    };
  }
}

function getShopeePartnerKeyExpiries(db) {
  if (!db) {
    return new Map();
  }
  try {
    return dbApi.listShopeePartnerKeyExpiries(db);
  } catch (error) {
    return new Map();
  }
}

// One entry per Shopee partner_id (the Live API Partner Key is app-wide), with the shops using it.
function listShopeePartnerKeyExpiryStatus(db, shopRows) {
  let records = new Map();
  try {
    records = dbApi.listShopeePartnerKeyExpiryRecords(db);
  } catch (error) {
    records = new Map();
  }
  const groups = new Map();
  for (const row of shopRows || []) {
    if (row.platform !== "shopee") continue;
    const config = parseConfigJson(row.config_json) || {};
    const partnerId = normalizeString(config.partnerId);
    if (!partnerId) continue;
    if (!groups.has(partnerId)) {
      groups.set(partnerId, { partnerId, shopIds: [], enabledShopIds: [] });
    }
    const group = groups.get(partnerId);
    group.shopIds.push(row.id);
    if (row.enabled === 1) group.enabledShopIds.push(row.id);
  }
  return Array.from(groups.values()).map((group) => ({
    ...group,
    ...describeShopeePartnerKeyExpiry(records.get(group.partnerId) || null)
  }));
}

// A new key typed into the shop editor starts a new 180-day lifetime. Only enabled shops count,
// so pasting an old key into a disabled shop cannot move the expiry of the key in use.
function observeSavedShopeePartnerKey(db, shop, previousPartnerKey) {
  if (!shop || shop.platform !== "shopee" || !shop.enabled) return;
  if (!hasValue(shop.partnerKey) || shop.partnerKey === previousPartnerKey) return;
  try {
    observeShopeePartnerKey(db, { partnerId: shop.partnerId, partnerKey: shop.partnerKey });
  } catch (error) {
    console.error("[dashboard] Failed to record Shopee partner key expiry:", error.message);
  }
}

function clampInt(value, min, max, fallback) {
  const n = Number.parseInt(String(value), 10);
  if (Number.isNaN(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

/** Dashboard date boundaries align with PROCESSING_TIMEZONE (default MYT). SQLite daily grouping uses +8h; only valid for UTC+8 zones. */
const DASHBOARD_TIMEZONE = process.env.PROCESSING_TIMEZONE || "Asia/Kuala_Lumpur";

function getTodayStartIso() {
  const now = new Date();
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: DASHBOARD_TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  });
  const mytDateStr = formatter.format(now);
  const midnightMYT = new Date(`${mytDateStr}T00:00:00.000+08:00`);
  return midnightMYT.toISOString();
}

function restartWorker() {
  try {
    execSync("pm2 restart shipping-worker", { timeout: 10000, stdio: "pipe" });
    return { restarted: true };
  } catch (error) {
    const stderr = error && error.stderr ? String(error.stderr).trim() : "";
    const message = stderr || String((error && error.message) || error);
    return { restarted: false, error: message };
  }
}

function hasValue(value) {
  return typeof value === "string" ? value.trim().length > 0 : value != null;
}

function normalizeString(value) {
  if (value == null) return "";
  return String(value).trim();
}

function normalizePlatform(value) {
  return normalizeString(value).toLowerCase();
}

function normalizeBoolean(value) {
  if (typeof value === "boolean") return value;
  const normalized = normalizeString(value).toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off", ""].includes(normalized)) return false;
  return Boolean(value);
}

function formatParsedSchedule(entries) {
  return (entries || []).map((entry) => ({
    days: entry.days,
    hour: entry.hour,
    minute: entry.minute,
    label: formatScheduleEntry(entry)
  }));
}

function validateSchedulePayload(body) {
  const paused = normalizeBoolean(body && body.paused);
  const rawScheduleStr = normalizeString(body && body.scheduleStr);
  const rawSegments = rawScheduleStr ? rawScheduleStr.split(",") : [];
  const hasEmptySegment = rawSegments.some((segment) => segment.trim().length === 0);
  if (hasEmptySegment) {
    return { error: "Schedule contains an empty or malformed segment" };
  }

  const segments = rawSegments.map((segment) => segment.trim());
  const scheduleStr = segments.join(",");
  const parsedSchedule = parseSchedule(scheduleStr);
  if (segments.length > 0 && parsedSchedule.length !== segments.length) {
    return { error: "Schedule contains a malformed segment" };
  }
  if (!paused && parsedSchedule.length === 0) {
    return { error: "Schedule must include at least one run window unless the worker is paused" };
  }

  return {
    scheduleStr,
    parsedSchedule,
    paused
  };
}

function normalizeCreatePayload(input) {
  return {
    id: normalizeString(input && input.id),
    platform: normalizePlatform(input && input.platform),
    enabled: normalizeBoolean(input && input.enabled),
    shopName: normalizeString(input && input.shopName),
    sellerId: normalizeString(input && input.sellerId),
    shortCode: normalizeString(input && input.shortCode),
    region: normalizeString(input && input.region),
    apiHost: normalizeString(input && input.apiHost),
    appKey: normalizeString(input && input.appKey),
    appSecret: normalizeString(input && input.appSecret),
    awbDocType: normalizeString(input && input.awbDocType),
    statusFilter: normalizeString(input && input.statusFilter),
    partnerId: normalizeString(input && input.partnerId),
    partnerKey: normalizeString(input && input.partnerKey),
    shopId: normalizeString(input && input.shopId)
  };
}

function maskSecretValue(value) {
  if (!hasValue(value)) return "";
  const secret = String(value);
  if (secret.startsWith("__")) return secret;
  return `${SECRET_MASK}${secret.slice(-4)}`;
}

function maskShopConfig(shop) {
  return {
    ...shop,
    appKey: maskSecretValue(shop.appKey),
    appSecret: maskSecretValue(shop.appSecret),
    partnerKey: maskSecretValue(shop.partnerKey),
    accessToken: hasValue(shop.accessToken) ? "(set)" : "",
    refreshToken: hasValue(shop.refreshToken) ? "(set)" : ""
  };
}

function validateShopPayload(shop, { strictId = true } = {}) {
  const errors = [];
  const id = normalizeString(shop && shop.id);
  const platform = normalizePlatform(shop && shop.platform);
  const shopName = normalizeString(shop && shop.shopName);

  if (!id) {
    errors.push("id is required");
  } else if (strictId && !/^[a-z0-9_]+$/.test(id)) {
    errors.push("id must be lowercase alphanumeric with underscores only");
  }

  if (!["lazada", "shopee"].includes(platform)) {
    errors.push("platform must be 'lazada' or 'shopee'");
  }

  if (!shopName) {
    errors.push("shopName is required");
  }

  if (platform === "lazada") {
    if (!hasValue(shop.appKey)) errors.push("appKey is required for Lazada");
    if (!hasValue(shop.appSecret)) errors.push("appSecret is required for Lazada");
  }

  if (platform === "shopee") {
    if (!hasValue(shop.partnerId)) errors.push("partnerId is required for Shopee");
    if (!hasValue(shop.partnerKey)) errors.push("partnerKey is required for Shopee");
  }

  return errors;
}

function buildShopEntry(input) {
  const base = {
    id: input.id,
    platform: input.platform,
    enabled: Boolean(input.enabled),
    shopName: input.shopName,
  };

  if (input.platform === "lazada") {
    return {
      ...base,
      sellerId: input.sellerId || "",
      shortCode: input.shortCode || "",
      region: input.region || "my",
      apiHost: input.apiHost || "https://api.lazada.com.my",
      appKey: input.appKey || "",
      appSecret: input.appSecret || "",
      accessToken: "",
      refreshToken: "",
      tokenExpiryEpochSec: 0,
      awbDocType: input.awbDocType || "PDF",
      statusFilter: input.statusFilter || "toship",
    };
  }

  return {
    ...base,
    apiHost: input.apiHost || "https://partner.shopeemobile.com",
    partnerId: input.partnerId || "",
    partnerKey: input.partnerKey || "",
    shopId: input.shopId || "",
    accessToken: "",
    refreshToken: "",
    tokenExpiryEpochSec: 0,
    statusFilter: input.statusFilter || "READY_TO_SHIP",
  };
}

function getEditableFields(platform) {
  return [
    ...EDITABLE_FIELDS_COMMON,
    ...(platform === "lazada" ? EDITABLE_FIELDS_LAZADA : EDITABLE_FIELDS_SHOPEE)
  ];
}

function applyShopUpdates(existing, updates) {
  const next = { ...existing };
  for (const field of getEditableFields(existing.platform)) {
    if (!Object.prototype.hasOwnProperty.call(updates, field)) {
      continue;
    }
    const rawValue = updates[field];
    if (typeof rawValue === "string" && rawValue.startsWith(SECRET_MASK)) {
      continue;
    }
    next[field] = field === "enabled" ? normalizeBoolean(rawValue) : normalizeString(rawValue);
  }
  next.shopName = normalizeString(next.shopName);
  next.platform = normalizePlatform(next.platform);
  return next;
}

function createAuthLogger() {
  return {
    info(msg, meta) {
      console.log(`[auth] ${msg}`, meta ? JSON.stringify(meta) : "");
    },
    warn(msg, meta) {
      console.warn(`[auth] ${msg}`, meta ? JSON.stringify(meta) : "");
    },
    error(msg, meta) {
      console.error(`[auth] ${msg}`, meta ? JSON.stringify(meta) : "");
    }
  };
}

function normalizeBaseUrl(value) {
  return String(value || "").trim().replace(/\/+$/, "");
}

function firstHeaderValue(value) {
  return String(value || "")
    .split(",")[0]
    .trim();
}

function resolveRequestBaseUrl(req) {
  const host = firstHeaderValue(req.get("x-forwarded-host") || req.get("host"));
  if (!host) {
    return "";
  }
  const protocol = firstHeaderValue(req.get("x-forwarded-proto")) || req.protocol || "http";
  return normalizeBaseUrl(`${protocol}://${host}`);
}

function resolveCallbackBaseUrl(req, platform) {
  const primaryEnv =
    platform === "lazada"
      ? process.env.LAZADA_AUTH_CALLBACK_BASE_URL
      : process.env.SHOPEE_AUTH_CALLBACK_BASE_URL;
  const secondaryEnv =
    platform === "lazada"
      ? process.env.SHOPEE_AUTH_CALLBACK_BASE_URL
      : process.env.LAZADA_AUTH_CALLBACK_BASE_URL;
  return (
    normalizeBaseUrl(primaryEnv) ||
    normalizeBaseUrl(secondaryEnv) ||
    resolveRequestBaseUrl(req) ||
    "http://localhost:3080"
  );
}

function resolvePersistedShop(db, shopId) {
  return getPersistedShopById(db, shopId);
}

function resolveLazadaAuthorizeHost(shop) {
  return normalizeBaseUrl(process.env.LAZADA_AUTH_HOST || shop.authHost) || undefined;
}

function resolveShopeeAuthorizeHost(shop) {
  return normalizeBaseUrl(process.env.SHOPEE_AUTH_HOST || shop.authHost || shop.apiHost) || undefined;
}

// ---------------------------------------------------------------------------
// GET /api/dashboard
// ---------------------------------------------------------------------------

router.get("/dashboard", (req, res) => {
  const db = req.app.locals.db;

  // Shops summary
  const allShops = safeQuery(db, "SELECT * FROM shops");
  const enabledShops = allShops.filter((s) => s.enabled === 1);
  const lazadaCount = allShops.filter((s) => s.platform === "lazada").length;
  const shopeeCount = allShops.filter((s) => s.platform === "shopee").length;

  // Today's jobs by state (midnight in dashboard timezone)
  const todayIso = getTodayStartIso();

  const todayDiscovered = safeGet(
    db,
    "SELECT COUNT(*) as count FROM shipment_jobs WHERE created_at >= ? AND state = 'DISCOVERED'",
    todayIso
  );
  const todayNew = safeGet(
    db,
    "SELECT COUNT(*) as count FROM shipment_jobs WHERE created_at >= ?",
    todayIso
  );
  const todayNewByState = safeQuery(
    db,
    "SELECT state, COUNT(*) as count FROM shipment_jobs WHERE created_at >= ? GROUP BY state",
    todayIso
  );
  const todayByState = safeQuery(
    db,
    "SELECT state, COUNT(*) as count FROM shipment_jobs WHERE updated_at >= ? GROUP BY state",
    todayIso
  );
  const todayByStateCounts = buildStateCountMap(todayByState);
  const todayProcessed = {
    done: todayByStateCounts[JOB_STATES.DONE] || 0,
    alreadyShipped: todayByStateCounts[JOB_STATES.SKIPPED_ALREADY_SHIPPED] || 0,
    failed:
      (todayByStateCounts[JOB_STATES.FAILED_RETRYABLE] || 0) +
      (todayByStateCounts[JOB_STATES.FAILED_MANUAL] || 0)
  };
  todayProcessed.total =
    todayProcessed.done + todayProcessed.alreadyShipped + todayProcessed.failed;

  // Platform breakdown for today's discovered
  const todayByPlatform = safeQuery(
    db,
    "SELECT platform, COUNT(*) as count FROM shipment_jobs WHERE created_at >= ? GROUP BY platform",
    todayIso
  );

  // Last run
  const lastRun = safeGet(db, "SELECT * FROM run_logs ORDER BY started_at DESC LIMIT 1");
  if (lastRun && lastRun.summary_json) {
    try { lastRun.summary = JSON.parse(lastRun.summary_json); } catch { lastRun.summary = null; }
  }
  const oneDriveTokenHealth = getOneDriveTokenHealth(db);
  const shopeePartnerKeyExpiries = getShopeePartnerKeyExpiries(db);
  const shopeePartnerKeyExpiry = listShopeePartnerKeyExpiryStatus(db, allShops).filter(
    (entry) => entry.enabledShopIds.length > 0
  );

  // Auth warnings
  const authWarnings = [];
  const nowSec = Math.floor(Date.now() / 1000);
  const WARN_SEC = 30 * 24 * 60 * 60; // 30 days

  for (const shop of enabledShops) {
    const config = parseConfigJson(shop.config_json);
    if (!config) continue;

    const warnings = [];
    const tokenExp = Number(config.tokenExpiryEpochSec);
    const refreshExp = Number(config.refreshExpiryEpochSec);
    const partnerKeyExpiry =
      shop.platform === "shopee" ? shopeePartnerKeyExpiries.get(shop.id) || null : null;

    // An expired partner key also blocks the token refresh, so "Token expired" would only hide the cause.
    if (partnerKeyExpiry) {
      warnings.push("Partner key expired");
    } else if (Number.isFinite(tokenExp) && tokenExp > 0 && tokenExp <= nowSec) {
      warnings.push("Token expired");
    }
    if (Number.isFinite(refreshExp) && refreshExp > 0 && refreshExp <= nowSec) {
      warnings.push("Refresh token expired");
    } else if (Number.isFinite(refreshExp) && refreshExp > 0 && refreshExp <= nowSec + WARN_SEC) {
      warnings.push("Refresh token expiring soon");
    }
    if (config.reauthStatus === "pending") {
      warnings.push("Reauth pending");
    }

    if (warnings.length > 0) {
      authWarnings.push({
        shopId: shop.id,
        shopName: shop.shop_name,
        platform: shop.platform,
        warnings,
        tokenExpiryIso: Number.isFinite(tokenExp) && tokenExp > 0
          ? new Date(tokenExp * 1000).toISOString() : null,
        refreshExpiryIso: Number.isFinite(refreshExp) && refreshExp > 0
          ? new Date(refreshExp * 1000).toISOString() : null,
        partnerKeyExpiredAt: partnerKeyExpiry ? partnerKeyExpiry.detectedAt || null : null
      });
    }
  }

  res.json({
    shops: {
      total: allShops.length,
      enabled: enabledShops.length,
      disabled: allShops.length - enabledShops.length,
      lazada: lazadaCount,
      shopee: shopeeCount
    },
    todayDiscovered: todayDiscovered ? todayDiscovered.count : 0,
    todayNew: todayNew ? todayNew.count : 0,
    todayByPlatform: todayByPlatform.reduce((acc, r) => { acc[r.platform] = r.count; return acc; }, {}),
    todayByState: todayByStateCounts,
    todayNewByState: todayNewByState.reduce((acc, r) => { acc[r.state] = r.count; return acc; }, {}),
    todayProcessed,
    lastRun,
    authWarnings,
    oneDriveTokenHealth,
    shopeePartnerKeyExpiry
  });
});

// ---------------------------------------------------------------------------
// GET /api/shops
// ---------------------------------------------------------------------------

router.get("/shops", (req, res) => {
  const db = req.app.locals.db;
  const rows = safeQuery(db, "SELECT * FROM shops ORDER BY platform, shop_name");

  const shops = rows.map((row) => {
    const config = parseConfigJson(row.config_json);
    const safeConfig = sanitizeConfig(config);
    const tokenStatus = computeTokenStatus(config || {});
    return {
      id: row.id,
      platform: row.platform,
      shop_name: row.shop_name,
      seller_id: row.seller_id,
      short_code: row.short_code,
      enabled: row.enabled === 1,
      config: safeConfig,
      tokenStatus,
      created_at: row.created_at,
      updated_at: row.updated_at
    };
  });

  res.json({ shops, shopeePartnerKeys: listShopeePartnerKeyExpiryStatus(db, rows) });
});

// ---------------------------------------------------------------------------
// PUT /api/shopee/partner-key-expiry/:partnerId — confirm the Console expiry date
// ---------------------------------------------------------------------------

router.put("/shopee/partner-key-expiry/:partnerId", (req, res) => {
  const db = req.app.locals.webhookDb;
  if (!db) {
    return res.status(500).json({ error: "Dashboard database is not available" });
  }

  const partnerId = normalizeString(req.params.partnerId);
  const shops = getPersistedShops(db).filter(
    (shop) => shop.platform === "shopee" && normalizeString(shop.partnerId) === partnerId
  );
  if (shops.length === 0) {
    return res.status(404).json({ error: `No Shopee shop uses partner_id ${partnerId}` });
  }
  const expiresOn = normalizeString(req.body && req.body.expiresOn);
  if (!parseConsoleExpiryDate(expiresOn)) {
    return res.status(400).json({ error: "expiresOn must be a real date in YYYY-MM-DD format" });
  }
  const keySource = shops.find((shop) => shop.enabled && hasValue(shop.partnerKey)) || shops[0];

  try {
    const record = confirmShopeePartnerKeyExpiry(db, {
      partnerId,
      expiresOn,
      partnerKey: keySource.partnerKey
    });
    // No restartWorker(): the worker reads the expiry record from SQLite every cycle.
    res.json({ ok: true, partnerId, ...describeShopeePartnerKeyExpiry(record) });
  } catch (error) {
    res.status(500).json({ error: `Failed to save partner key expiry: ${error.message}` });
  }
});

router.get("/schedule", (req, res) => {
  const db = req.app.locals.webhookDb;
  if (!db) {
    return res.status(500).json({ error: "Dashboard database is not available" });
  }

  try {
    const settings = dbApi.getScheduleSettings(db);
    res.json({
      scheduleStr: settings.scheduleStr,
      parsedSchedule: formatParsedSchedule(settings.parsedSchedule),
      paused: settings.paused,
      updatedAt: settings.updatedAt,
      updatedBy: settings.updatedBy
    });
  } catch (error) {
    res.status(500).json({ error: `Failed to read schedule settings: ${error.message}` });
  }
});

router.put("/schedule", (req, res) => {
  const db = req.app.locals.webhookDb;
  if (!db) {
    return res.status(500).json({ error: "Dashboard database is not available" });
  }

  const validation = validateSchedulePayload(req.body || {});
  if (validation.error) {
    return res.status(400).json({ error: validation.error });
  }

  try {
    dbApi.saveScheduleSettings(db, {
      scheduleStr: validation.scheduleStr,
      paused: validation.paused,
      updatedBy: req.session && req.session.username
    });
    // Do not call restartWorker(): the worker reads schedule settings from SQLite each tick.
    res.json({ ok: true });
  } catch (error) {
    res.status(500).json({ error: `Failed to save schedule settings: ${error.message}` });
  }
});

router.get("/shops/config", (req, res) => {
  const db = req.app.locals.webhookDb;
  if (!db) {
    return res.status(500).json({ error: "Dashboard database is not available" });
  }

  try {
    const shops = getPersistedShops(db);
    res.json({ shops: shops.map(maskShopConfig) });
  } catch (error) {
    res.status(500).json({ error: `Failed to read shops config: ${error.message}` });
  }
});

router.get("/shops/config/:id/auth-url", (req, res) => {
  const db = req.app.locals.webhookDb;
  if (!db) {
    return res.status(500).json({ error: "Dashboard database is not available" });
  }

  const shop = resolvePersistedShop(db, req.params.id);
  if (!shop) {
    return res.status(404).json({ error: "Shop not found" });
  }

  const logger = createAuthLogger();

  try {
    if (shop.platform === "lazada") {
      const stateSecret = String(process.env.LAZADA_AUTH_STATE_SECRET || "").trim();
      if (!stateSecret) {
        return res.status(500).json({ error: "LAZADA_AUTH_STATE_SECRET not configured" });
      }

      const client = createLazadaClient(shop, logger);
      const state = createLazadaReauthState({
        shopId: shop.id,
        secret: stateSecret
      });
      const redirectUri = `${resolveCallbackBaseUrl(req, "lazada")}/lazada/auth/callback`;
      const authorizeUrl = client.buildAuthorizeUrl({
        redirectUri,
        state,
        authorizeHost: resolveLazadaAuthorizeHost(shop)
      });
      return res.json({ authorizeUrl });
    }

    if (shop.platform === "shopee") {
      const stateSecret = String(process.env.SHOPEE_AUTH_STATE_SECRET || "").trim();
      if (!stateSecret) {
        return res.status(500).json({ error: "SHOPEE_AUTH_STATE_SECRET not configured" });
      }

      const client = createShopeeClient(shop, logger);
      const state = createShopeeAuthState({
        shopId: shop.id,
        secret: stateSecret
      });
      const redirectUri = `${resolveCallbackBaseUrl(req, "shopee")}/shopee/auth/callback`;
      const authorizeUrl = client.buildAuthorizeUrl({
        redirectUri,
        state,
        authBaseUrl: resolveShopeeAuthorizeHost(shop)
      });
      return res.json({ authorizeUrl });
    }

    return res.status(400).json({ error: `Unknown platform: ${shop.platform}` });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

router.post("/shops/config", (req, res) => {
  const db = req.app.locals.webhookDb;
  if (!db) {
    return res.status(500).json({ error: "Dashboard database is not available" });
  }

  try {
    const shops = getPersistedShops(db);
    const payload = normalizeCreatePayload(req.body || {});
    const errors = validateShopPayload(payload, { strictId: true });
    if (errors.length > 0) {
      return res.status(400).json({ error: errors.join("; ") });
    }
    if (shops.some((shop) => String(shop.id) === payload.id)) {
      return res.status(409).json({ error: `Shop with id '${payload.id}' already exists` });
    }

    const entry = buildShopEntry(payload);
    dbApi.upsertShops(db, [entry]);
    observeSavedShopeePartnerKey(db, entry, null);
    exportShopsJsonFromDb(db);
    const restart = restartWorker();
    res.json({ ok: true, shopId: entry.id, restart });
  } catch (error) {
    res.status(500).json({ error: `Failed to add shop: ${error.message}` });
  }
});

router.put("/shops/config/:id", (req, res) => {
  const db = req.app.locals.webhookDb;
  if (!db) {
    return res.status(500).json({ error: "Dashboard database is not available" });
  }

  try {
    const existing = getPersistedShopById(db, req.params.id);
    if (!existing) {
      return res.status(404).json({ error: "Shop not found" });
    }

    const updated = applyShopUpdates(existing, req.body || {});
    const errors = validateShopPayload(updated, { strictId: false });
    if (errors.length > 0) {
      return res.status(400).json({ error: errors.join("; ") });
    }

    dbApi.upsertShops(db, [updated]);
    observeSavedShopeePartnerKey(db, updated, existing.partnerKey);
    exportShopsJsonFromDb(db);
    const restart = restartWorker();
    res.json({ ok: true, restart });
  } catch (error) {
    res.status(500).json({ error: `Failed to update shop: ${error.message}` });
  }
});

router.delete("/shops/config/:id", (req, res) => {
  const db = req.app.locals.webhookDb;
  if (!db) {
    return res.status(500).json({ error: "Dashboard database is not available" });
  }

  try {
    const removed = getPersistedShopById(db, req.params.id);
    if (!removed) {
      return res.status(404).json({ error: "Shop not found" });
    }

    db.prepare("DELETE FROM shops WHERE id = ?").run(String(req.params.id));
    exportShopsJsonFromDb(db);
    const restart = restartWorker();
    res.json({ ok: true, removedId: removed.id, restart });
  } catch (error) {
    res.status(500).json({ error: `Failed to delete shop: ${error.message}` });
  }
});

// ---------------------------------------------------------------------------
// GET /api/jobs
// ---------------------------------------------------------------------------

router.get("/jobs", (req, res) => {
  const db = req.app.locals.db;
  const limit = clampInt(req.query.limit, 1, 200, 50);
  const offset = clampInt(req.query.offset, 0, 1000000, 0);

  const conditions = [];
  const params = {};

  if (req.query.platform) {
    conditions.push("j.platform = @platform");
    params.platform = req.query.platform;
  }
  if (req.query.status) {
    conditions.push("j.state = @status");
    params.status = req.query.status;
  }
  if (req.query.shop_id) {
    conditions.push("j.shop_id = @shop_id");
    params.shop_id = req.query.shop_id;
  }
  if (req.query.date) {
    conditions.push("j.created_at >= @date_start AND j.created_at < @date_end");
    params.date_start = `${req.query.date}T00:00:00.000Z`;
    params.date_end = `${req.query.date}T23:59:59.999Z`;
  }
  if (req.query.search) {
    conditions.push("(j.job_key LIKE @search OR j.tracking_number LIKE @search OR j.order_id LIKE @search)");
    params.search = `%${req.query.search}%`;
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

  const jobs = safeQuery(
    db,
    `SELECT j.*, s.shop_name FROM shipment_jobs j
     LEFT JOIN shops s ON j.shop_id = s.id
     ${where}
     ORDER BY j.updated_at DESC
     LIMIT @limit OFFSET @offset`,
    { ...params, limit, offset }
  );

  const countRow = safeGet(
    db,
    `SELECT COUNT(*) as total FROM shipment_jobs j ${where}`,
    params
  );

  res.json({
    jobs,
    total: countRow ? countRow.total : 0,
    limit,
    offset
  });
});

// ---------------------------------------------------------------------------
// GET /api/jobs/:jobKey
// ---------------------------------------------------------------------------

router.get("/jobs/:jobKey", (req, res) => {
  const db = req.app.locals.db;
  const jobKey = decodeURIComponent(req.params.jobKey);

  const job = safeGet(
    db,
    `SELECT j.*, s.shop_name FROM shipment_jobs j
     LEFT JOIN shops s ON j.shop_id = s.id
     WHERE j.job_key = ?`,
    jobKey
  );

  if (!job) {
    return res.status(404).json({ error: "Job not found" });
  }

  const documents = safeQuery(
    db,
    "SELECT * FROM shipment_documents WHERE job_key = ? ORDER BY created_at",
    jobKey
  );

  res.json({ job, documents });
});

// ---------------------------------------------------------------------------
// GET /api/documents
// ---------------------------------------------------------------------------

router.get("/documents", (req, res) => {
  const db = req.app.locals.db;
  const limit = clampInt(req.query.limit, 1, 200, 50);
  const offset = clampInt(req.query.offset, 0, 1000000, 0);

  const conditions = [];
  const params = {};

  if (req.query.job_key) {
    conditions.push("d.job_key = @job_key");
    params.job_key = req.query.job_key;
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

  const documents = safeQuery(
    db,
    `SELECT d.*, j.order_id, j.platform, s.shop_name
     FROM shipment_documents d
     LEFT JOIN shipment_jobs j ON d.job_key = j.job_key
     LEFT JOIN shops s ON j.shop_id = s.id
     ${where}
     ORDER BY d.updated_at DESC
     LIMIT @limit OFFSET @offset`,
    { ...params, limit, offset }
  );

  const countRow = safeGet(
    db,
    `SELECT COUNT(*) as total FROM shipment_documents d ${where}`,
    params
  );

  res.json({
    documents,
    total: countRow ? countRow.total : 0,
    limit,
    offset
  });
});

// ---------------------------------------------------------------------------
// GET /api/runs
// ---------------------------------------------------------------------------

router.get("/runs", (req, res) => {
  const db = req.app.locals.db;
  const limit = clampInt(req.query.limit, 1, 100, 20);
  const offset = clampInt(req.query.offset, 0, 1000000, 0);

  const runs = safeQuery(
    db,
    "SELECT * FROM run_logs ORDER BY started_at DESC LIMIT @limit OFFSET @offset",
    { limit, offset }
  );

  for (const run of runs) {
    if (run.summary_json) {
      try { run.summary = JSON.parse(run.summary_json); } catch { run.summary = null; }
    }
  }

  const countRow = safeGet(db, "SELECT COUNT(*) as total FROM run_logs");

  res.json({
    runs,
    total: countRow ? countRow.total : 0,
    limit,
    offset
  });
});

// ---------------------------------------------------------------------------
// GET /api/stats/daily
// ---------------------------------------------------------------------------

router.get("/stats/daily", (req, res) => {
  const db = req.app.locals.db;
  const days = clampInt(req.query.days, 1, 30, 7);
  const todayMidnightUtc = new Date(getTodayStartIso());
  const since = new Date(todayMidnightUtc.getTime() - (days - 1) * 86400000).toISOString();

  const jobStats = safeQuery(
    db,
    `SELECT DATE(created_at, '+8 hours') as date, platform, state, COUNT(*) as count
     FROM shipment_jobs
     WHERE created_at >= @since
     GROUP BY DATE(created_at, '+8 hours'), platform, state
     ORDER BY date ASC`,
    { since }
  );

  const runStats = safeQuery(
    db,
    `SELECT DATE(started_at, '+8 hours') as date, COUNT(*) as runs,
       SUM(CASE WHEN status = 'SUCCEEDED' THEN 1 ELSE 0 END) as succeeded,
       SUM(CASE WHEN status = 'FAILED' THEN 1 ELSE 0 END) as failed
     FROM run_logs
     WHERE started_at >= @since
     GROUP BY DATE(started_at, '+8 hours')
     ORDER BY date ASC`,
    { since }
  );

  res.json({ jobStats, runStats });
});

module.exports = router;
