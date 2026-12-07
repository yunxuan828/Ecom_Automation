const path = require("node:path");
const Database = require("better-sqlite3");

const { JOB_STATES, SKIPPED_STATES } = require("./constants");
const { createLogger } = require("./logger");
const { ensureDir } = require("./utils/fs");
const { parseSchedule } = require("./utils/schedule");
const { nowIso, toDateId } = require("./utils/time");

const defaultDbLogger = createLogger(process.env.LOG_LEVEL || "info");
const LAST_ERROR_MAX_LENGTH = 1000;
const SKIPPED_STATE_SET = new Set(SKIPPED_STATES);
const APP_SETTINGS_ID = 1;
const ONEDRIVE_REFRESH_ERROR_DESCRIPTION_MAX_LENGTH = 200;
const ONEDRIVE_STATE_KEYS = Object.freeze({
  refreshToken: "onedrive_refresh_token",
  lastSuccessAt: "onedrive_refresh_last_success_at",
  lastError: "onedrive_refresh_last_error"
});
const SHOPEE_PARTNER_KEY_EXPIRED_KEY_PREFIX = "shopee_partner_key_expired:";
const SHOPEE_PARTNER_KEY_EXPIRY_KEY_PREFIX = "shopee_partner_key_expiry:";

function openDatabase(databasePath, logger) {
  ensureDir(path.dirname(databasePath));
  const db = new Database(databasePath);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  attachDatabaseLogger(db, logger);
  initializeSchema(db);
  logger.info("Database ready", { databasePath });
  return db;
}

function attachDatabaseLogger(db, logger) {
  if (!db || !logger) {
    return;
  }
  Object.defineProperty(db, "__workerLogger", {
    value: logger,
    configurable: true,
    enumerable: false,
    writable: true
  });
}

function getDatabaseLogger(db) {
  if (db && db.__workerLogger && typeof db.__workerLogger.warn === "function") {
    return db.__workerLogger;
  }
  return defaultDbLogger;
}

function initializeSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS shops (
      id TEXT PRIMARY KEY,
      platform TEXT NOT NULL,
      shop_name TEXT NOT NULL,
      seller_id TEXT,
      short_code TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      config_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS shipment_jobs (
      job_key TEXT PRIMARY KEY,
      platform TEXT NOT NULL,
      shop_id TEXT NOT NULL,
      order_id TEXT NOT NULL,
      package_key TEXT NOT NULL,
      state TEXT NOT NULL,
      marketplace_status_before TEXT,
      marketplace_status_after TEXT,
      buyer_name TEXT,
      courier TEXT,
      tracking_number TEXT,
      retry_count INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      next_retry_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_shipment_jobs_platform_shop_package
      ON shipment_jobs(platform, shop_id, package_key);

    CREATE TABLE IF NOT EXISTS shipment_documents (
      doc_key TEXT PRIMARY KEY,
      job_key TEXT NOT NULL,
      doc_type TEXT NOT NULL,
      marketplace_doc_id TEXT,
      local_path TEXT,
      onedrive_path TEXT,
      onedrive_item_id TEXT,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(job_key) REFERENCES shipment_jobs(job_key)
    );

    CREATE TABLE IF NOT EXISTS report_rows (
      row_key TEXT PRIMARY KEY,
      platform TEXT NOT NULL,
      shop_id TEXT NOT NULL,
      order_id TEXT NOT NULL,
      package_key TEXT NOT NULL,
      buyer_name TEXT,
      item_summary TEXT,
      sku_summary TEXT,
      qty_total INTEGER,
      courier TEXT,
      tracking_number TEXT,
      status_before TEXT,
      status_after TEXT,
      awb_onedrive_path TEXT,
      processed_at TEXT NOT NULL,
      report_date_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS run_logs (
      run_id TEXT PRIMARY KEY,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      status TEXT NOT NULL,
      summary_json TEXT,
      error_text TEXT
    );

    CREATE TABLE IF NOT EXISTS app_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      processing_schedule TEXT NOT NULL DEFAULT '',
      worker_paused INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      updated_by TEXT
    );

    CREATE TABLE IF NOT EXISTS app_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);

  const shipmentJobColumns = db.prepare("PRAGMA table_info(shipment_jobs)").all();
  const hasFulfillmentMethodColumn = shipmentJobColumns.some(
    (column) => column.name === "fulfillment_method"
  );
  if (!hasFulfillmentMethodColumn) {
    db.exec("ALTER TABLE shipment_jobs ADD COLUMN fulfillment_method TEXT");
  }

  const hasShippingDocumentReadyAtColumn = shipmentJobColumns.some(
    (column) => column.name === "shipping_document_ready_at"
  );
  if (!hasShippingDocumentReadyAtColumn) {
    try {
      db.exec("ALTER TABLE shipment_jobs ADD COLUMN shipping_document_ready_at TEXT");
    } catch (error) {
      const message = String(error.message || error);
      if (!message.includes("duplicate column name")) {
        throw error;
      }
    }
  }
}

function ensureAppSettingsSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS app_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      processing_schedule TEXT NOT NULL DEFAULT '',
      worker_paused INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      updated_by TEXT
    );
  `);
}

function normalizeScheduleStr(value) {
  return String(value || "").trim();
}

function readScheduleSettingsRow(db) {
  ensureAppSettingsSchema(db);
  return db
    .prepare(
      `SELECT processing_schedule, worker_paused, updated_at, updated_by
       FROM app_settings
       WHERE id = ?`
    )
    .get(APP_SETTINGS_ID);
}

function seedScheduleSettingsIfEmpty(db, { scheduleStr } = {}) {
  ensureAppSettingsSchema(db);
  const ts = nowIso();
  db.prepare(`
    INSERT INTO app_settings (id, processing_schedule, worker_paused, updated_at, updated_by)
    SELECT @id, @processing_schedule, 0, @updated_at, @updated_by
    WHERE NOT EXISTS (SELECT 1 FROM app_settings WHERE id = @id)
  `).run({
    id: APP_SETTINGS_ID,
    processing_schedule: normalizeScheduleStr(scheduleStr),
    updated_at: ts,
    updated_by: "env-seed"
  });
}

function getScheduleSettings(db) {
  const row = readScheduleSettingsRow(db);
  if (!row) {
    return {
      scheduleStr: "",
      parsedSchedule: [],
      paused: false,
      updatedAt: null,
      updatedBy: null
    };
  }
  const scheduleStr = normalizeScheduleStr(row.processing_schedule);
  return {
    scheduleStr,
    parsedSchedule: parseSchedule(scheduleStr),
    paused: row.worker_paused === 1,
    updatedAt: row.updated_at || null,
    updatedBy: row.updated_by || null
  };
}

function saveScheduleSettings(db, { scheduleStr, paused, updatedBy } = {}) {
  ensureAppSettingsSchema(db);
  const normalizedScheduleStr = normalizeScheduleStr(scheduleStr);
  const ts = nowIso();
  db.prepare(`
    INSERT INTO app_settings (id, processing_schedule, worker_paused, updated_at, updated_by)
    VALUES (@id, @processing_schedule, @worker_paused, @updated_at, @updated_by)
    ON CONFLICT(id) DO UPDATE SET
      processing_schedule = excluded.processing_schedule,
      worker_paused = excluded.worker_paused,
      updated_at = excluded.updated_at,
      updated_by = excluded.updated_by
  `).run({
    id: APP_SETTINGS_ID,
    processing_schedule: normalizedScheduleStr,
    worker_paused: paused ? 1 : 0,
    updated_at: ts,
    updated_by: updatedBy ? String(updatedBy) : null
  });
  return getScheduleSettings(db);
}

function normalizeOneDriveRefreshErrorCode(value) {
  const normalized = String(value || "unknown_error")
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .slice(0, 100);
  return normalized || "unknown_error";
}

function formatOneDriveRefreshError({ code, description } = {}) {
  const normalizedCode = normalizeOneDriveRefreshErrorCode(code);
  const normalizedDescription = String(description || "")
    .trim()
    .slice(0, ONEDRIVE_REFRESH_ERROR_DESCRIPTION_MAX_LENGTH);
  return normalizedDescription ? `${normalizedCode}: ${normalizedDescription}` : normalizedCode;
}

function createOneDriveTokenStore(db) {
  if (!db || typeof db.prepare !== "function") {
    throw new Error("createOneDriveTokenStore requires a database connection");
  }

  function readValue(key) {
    const row = db.prepare("SELECT value FROM app_state WHERE key = ?").get(key);
    return row && typeof row.value === "string" ? row.value : null;
  }

  function writeValue(key, value, updatedAt = nowIso()) {
    db.prepare(`
      INSERT INTO app_state (key, value, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET
        value = excluded.value,
        updated_at = excluded.updated_at
    `).run(key, value, updatedAt);
  }

  function getRefreshToken() {
    const value = readValue(ONEDRIVE_STATE_KEYS.refreshToken);
    return hasUsableToken(value) ? value.trim() : null;
  }

  function saveRefreshToken(token) {
    if (!hasUsableToken(token)) {
      throw new Error("Cannot persist an empty OneDrive refresh token");
    }
    writeValue(ONEDRIVE_STATE_KEYS.refreshToken, String(token).trim());
  }

  function seedRefreshTokenIfEmpty(envToken) {
    if (getRefreshToken()) {
      return { source: "database" };
    }
    if (!hasUsableToken(envToken)) {
      return { source: "none" };
    }
    saveRefreshToken(envToken);
    return { source: "environment" };
  }

  function recordRefreshSuccess() {
    const ts = nowIso();
    db.transaction(() => {
      writeValue(ONEDRIVE_STATE_KEYS.lastSuccessAt, ts, ts);
      db.prepare("DELETE FROM app_state WHERE key = ?").run(ONEDRIVE_STATE_KEYS.lastError);
    })();
  }

  function recordRefreshError(errorDetails) {
    writeValue(ONEDRIVE_STATE_KEYS.lastError, formatOneDriveRefreshError(errorDetails));
  }

  function getHealth() {
    const rows = db
      .prepare(
        `SELECT key, value
         FROM app_state
         WHERE key IN (?, ?, ?)`
      )
      .all(
        ONEDRIVE_STATE_KEYS.refreshToken,
        ONEDRIVE_STATE_KEYS.lastSuccessAt,
        ONEDRIVE_STATE_KEYS.lastError
      );
    const values = new Map(rows.map((row) => [row.key, row.value]));
    return {
      hasRefreshToken: hasUsableToken(values.get(ONEDRIVE_STATE_KEYS.refreshToken)),
      lastSuccessAt: values.get(ONEDRIVE_STATE_KEYS.lastSuccessAt) || null,
      lastError: values.get(ONEDRIVE_STATE_KEYS.lastError) || null
    };
  }

  return {
    getRefreshToken,
    saveRefreshToken,
    seedRefreshTokenIfEmpty,
    recordRefreshSuccess,
    recordRefreshError,
    getHealth
  };
}

function parseAppStateJson(raw) {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch (error) {
    return null;
  }
}

function readAppStateJson(db, key) {
  const row = db.prepare("SELECT value FROM app_state WHERE key = ?").get(key);
  return row ? parseAppStateJson(row.value) : null;
}

function writeAppStateJson(db, key, value, updatedAt = nowIso()) {
  db.prepare(`
    INSERT INTO app_state (key, value, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET
      value = excluded.value,
      updated_at = excluded.updated_at
  `).run(key, JSON.stringify(value), updatedAt);
}

function listAppStateJsonByPrefix(db, prefix) {
  const rows = db
    .prepare("SELECT key, value FROM app_state WHERE substr(key, 1, ?) = ?")
    .all(prefix.length, prefix);
  const values = new Map();
  for (const row of rows) {
    const value = parseAppStateJson(row.value);
    if (value) {
      values.set(row.key.slice(prefix.length), value);
    }
  }
  return values;
}

// One app_state row per Shopee shop whose discovery hit error_partner_key_expired. Rows live
// in app_state rather than shops.config_json so shops.json exports and the file/DB auth merge
// never carry a stale flag; the worker deletes the row after the shop's next clean discovery.
function recordShopeePartnerKeyExpired(db, shopId, { error } = {}) {
  const key = `${SHOPEE_PARTNER_KEY_EXPIRED_KEY_PREFIX}${shopId}`;
  const ts = nowIso();
  const existing = readAppStateJson(db, key);
  const value = {
    detectedAt: existing && existing.detectedAt ? existing.detectedAt : ts,
    lastSeenAt: ts,
    error: String(error || "").slice(0, LAST_ERROR_MAX_LENGTH)
  };
  writeAppStateJson(db, key, value, ts);
  return value;
}

function clearShopeePartnerKeyExpired(db, shopId) {
  const result = db
    .prepare("DELETE FROM app_state WHERE key = ?")
    .run(`${SHOPEE_PARTNER_KEY_EXPIRED_KEY_PREFIX}${shopId}`);
  return result.changes > 0;
}

function listShopeePartnerKeyExpiries(db) {
  return listAppStateJsonByPrefix(db, SHOPEE_PARTNER_KEY_EXPIRED_KEY_PREFIX);
}

// Expected expiry of the Live API Partner Key, one row per partner_id (the key is app-wide).
// Shape: { keyFingerprint, expiresAt, source: "estimated" | "console", recordedAt, lastReminderOn }.
function getShopeePartnerKeyExpiry(db, partnerId) {
  return readAppStateJson(db, `${SHOPEE_PARTNER_KEY_EXPIRY_KEY_PREFIX}${partnerId}`);
}

function saveShopeePartnerKeyExpiry(db, partnerId, record) {
  writeAppStateJson(db, `${SHOPEE_PARTNER_KEY_EXPIRY_KEY_PREFIX}${partnerId}`, record);
}

function listShopeePartnerKeyExpiryRecords(db) {
  return listAppStateJsonByPrefix(db, SHOPEE_PARTNER_KEY_EXPIRY_KEY_PREFIX);
}

function upsertShops(db, shops) {
  const ts = nowIso();
  const stmt = db.prepare(`
    INSERT INTO shops (id, platform, shop_name, seller_id, short_code, enabled, config_json, created_at, updated_at)
    VALUES (@id, @platform, @shop_name, @seller_id, @short_code, @enabled, @config_json, @created_at, @updated_at)
    ON CONFLICT(id) DO UPDATE SET
      platform = excluded.platform,
      shop_name = excluded.shop_name,
      seller_id = excluded.seller_id,
      short_code = excluded.short_code,
      enabled = excluded.enabled,
      config_json = excluded.config_json,
      updated_at = excluded.updated_at
  `);

  const tx = db.transaction((shopRows) => {
    for (const shop of shopRows) {
      stmt.run({
        id: shop.id,
        platform: shop.platform,
        shop_name: shop.shopName || shop.id,
        seller_id: shop.sellerId || null,
        short_code: shop.shortCode || null,
        enabled: shop.enabled ? 1 : 0,
        config_json: JSON.stringify(shop),
        created_at: ts,
        updated_at: ts
      });
    }
  });

  tx(shops);
}

function parseConfigJson(raw) {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch (error) {
    return null;
  }
}

function hasUsableToken(value) {
  if (typeof value !== "string") {
    return false;
  }
  const normalized = value.trim();
  return normalized.length > 0 && !normalized.startsWith("__");
}

function hasUsableEpoch(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0;
}

function hasUsableText(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function mergeShopsWithPersistedAuth(db, inputShops) {
  const persistedRows = db.prepare("SELECT id, enabled, config_json FROM shops").all();
  const persistedMap = new Map();
  const enabledByShopId = new Map();
  for (const row of persistedRows) {
    enabledByShopId.set(row.id, row.enabled === 1);
    const parsed = parseConfigJson(row.config_json);
    if (parsed) {
      persistedMap.set(row.id, parsed);
    }
  }

  return inputShops.map((shop) => {
    const persisted = persistedMap.get(shop.id);
    if (!persisted) {
      return {
        ...shop
      };
    }

    const merged = {
      ...shop
    };
    if (enabledByShopId.has(shop.id)) {
      merged.enabled = enabledByShopId.get(shop.id);
    }
    // Keep refreshed auth from DB so scheduled runs do not refresh each cycle.
    // Shopee shopId is obtained during auth callback and must also be merged.
    if (hasUsableToken(persisted.shopId)) {
      merged.shopId = String(persisted.shopId);
    }
    if (hasUsableToken(persisted.accessToken)) {
      merged.accessToken = persisted.accessToken;
    }
    if (hasUsableToken(persisted.refreshToken)) {
      merged.refreshToken = persisted.refreshToken;
    }
    if (hasUsableEpoch(persisted.tokenExpiryEpochSec)) {
      merged.tokenExpiryEpochSec = Number(persisted.tokenExpiryEpochSec);
    }
    if (hasUsableEpoch(persisted.refreshExpiryEpochSec)) {
      merged.refreshExpiryEpochSec = Number(persisted.refreshExpiryEpochSec);
    }
    if (hasUsableText(persisted.reauthStatus)) {
      merged.reauthStatus = String(persisted.reauthStatus);
    }
    if (hasUsableText(persisted.reauthRequestedAt)) {
      merged.reauthRequestedAt = String(persisted.reauthRequestedAt);
    }
    if (hasUsableText(persisted.reauthCompletedAt)) {
      merged.reauthCompletedAt = String(persisted.reauthCompletedAt);
    }
    if (hasUsableText(persisted.lastReauthUrlSentAt)) {
      merged.lastReauthUrlSentAt = String(persisted.lastReauthUrlSentAt);
    }
    if (typeof persisted.lastReauthError === "string") {
      merged.lastReauthError = persisted.lastReauthError;
    }
    return merged;
  });
}

function getPersistedShopConfigById(db, shopId) {
  const row = db.prepare("SELECT config_json FROM shops WHERE id = ?").get(String(shopId));
  if (!row) {
    return null;
  }
  const parsed = parseConfigJson(row.config_json);
  if (!parsed) {
    return null;
  }
  return {
    ...parsed
  };
}

function updateShopAuthForReauth(
  db,
  {
    shopId,
    accessToken,
    refreshToken,
    tokenExpiryEpochSec,
    refreshExpiryEpochSec,
    reauthCompletedAt = nowIso(),
    enabled: setEnabled
  }
) {
  const id = String(shopId || "");
  if (!id) {
    throw new Error("updateShopAuthForReauth requires shopId");
  }
  if (!hasUsableToken(accessToken)) {
    throw new Error(`Invalid access token for shop ${id}`);
  }
  if (!hasUsableToken(refreshToken)) {
    throw new Error(`Invalid refresh token for shop ${id}`);
  }

  const existing = getPersistedShopConfigById(db, id);
  if (!existing) {
    throw new Error(`Shop ${id} is not persisted in database`);
  }

  const updated = {
    ...existing,
    accessToken: String(accessToken),
    refreshToken: String(refreshToken),
    reauthStatus: "completed",
    reauthCompletedAt: String(reauthCompletedAt),
    lastReauthError: null
  };
  if (hasUsableEpoch(tokenExpiryEpochSec)) {
    updated.tokenExpiryEpochSec = Number(tokenExpiryEpochSec);
  }
  if (hasUsableEpoch(refreshExpiryEpochSec)) {
    updated.refreshExpiryEpochSec = Number(refreshExpiryEpochSec);
  }
  if (setEnabled === true) {
    updated.enabled = true;
  }

  const enabledInt = updated.enabled ? 1 : 0;
  db.prepare("UPDATE shops SET config_json = ?, enabled = ?, updated_at = ? WHERE id = ?").run(
    JSON.stringify(updated),
    enabledInt,
    nowIso(),
    id
  );
  return updated;
}

function createRun(db) {
  const runId = `${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
  db.prepare(
    "INSERT INTO run_logs (run_id, started_at, status) VALUES (?, ?, ?)"
  ).run(runId, nowIso(), "RUNNING");
  return runId;
}

function completeRun(db, runId, summary) {
  db.prepare(
    "UPDATE run_logs SET finished_at = ?, status = ?, summary_json = ? WHERE run_id = ?"
  ).run(nowIso(), "SUCCEEDED", JSON.stringify(summary || {}), runId);
}

function failRun(db, runId, errorText) {
  db.prepare(
    "UPDATE run_logs SET finished_at = ?, status = ?, error_text = ? WHERE run_id = ?"
  ).run(nowIso(), "FAILED", String(errorText || ""), runId);
}

function buildJobKey(platform, shopId, packageKey) {
  return `${platform}:${shopId}:${packageKey}`;
}

function upsertDiscoveredJob(db, payload) {
  const ts = nowIso();
  const jobKey = buildJobKey(payload.platform, payload.shopId, payload.packageKey);
  db.prepare(`
    INSERT INTO shipment_jobs (
      job_key, platform, shop_id, order_id, package_key, state,
      marketplace_status_before, buyer_name, courier, tracking_number,
      retry_count, created_at, updated_at
    ) VALUES (
      @job_key, @platform, @shop_id, @order_id, @package_key, @state,
      @marketplace_status_before, @buyer_name, @courier, @tracking_number,
      0, @created_at, @updated_at
    )
    ON CONFLICT(job_key) DO UPDATE SET
      order_id = excluded.order_id,
      marketplace_status_before = COALESCE(excluded.marketplace_status_before, shipment_jobs.marketplace_status_before),
      buyer_name = COALESCE(excluded.buyer_name, shipment_jobs.buyer_name),
      courier = COALESCE(excluded.courier, shipment_jobs.courier),
      tracking_number = COALESCE(excluded.tracking_number, shipment_jobs.tracking_number),
      updated_at = excluded.updated_at
  `).run({
    job_key: jobKey,
    platform: payload.platform,
    shop_id: payload.shopId,
    order_id: String(payload.orderId),
    package_key: String(payload.packageKey),
    state: JOB_STATES.DISCOVERED,
    marketplace_status_before: payload.marketplaceStatusBefore || null,
    buyer_name: payload.buyerName || null,
    courier: payload.courier || null,
    tracking_number: payload.trackingNumber || null,
    created_at: ts,
    updated_at: ts
  });
  return getJobByKey(db, jobKey);
}

function getJobByKey(db, jobKey) {
  return db.prepare("SELECT * FROM shipment_jobs WHERE job_key = ?").get(jobKey);
}

function buildLastErrorValue(previousError, newError) {
  if (newError === null || newError === undefined) {
    return null;
  }
  const next = String(newError);
  const previous = previousError === null || previousError === undefined ? "" : String(previousError);
  const value = previous ? `${next} (previous: ${previous})` : next;
  return value.length > LAST_ERROR_MAX_LENGTH ? value.slice(0, LAST_ERROR_MAX_LENGTH) : value;
}

function setLastError(db, jobKey, newError) {
  const current = getJobByKey(db, jobKey);
  if (!current) {
    throw new Error(`Unknown job ${jobKey}`);
  }
  const lastError = buildLastErrorValue(current.last_error, newError);
  db.prepare(
    "UPDATE shipment_jobs SET last_error = ?, updated_at = ? WHERE job_key = ?"
  ).run(lastError, nowIso(), jobKey);
}

function setJobFulfillmentMethod(db, jobKey, method) {
  if (method !== "pickup" && method !== "dropoff") {
    getDatabaseLogger(db).warn("Ignoring invalid fulfillment_method update", {
      jobKey,
      fulfillmentMethod: method
    });
    return;
  }
  db.prepare(`
    UPDATE shipment_jobs
    SET fulfillment_method = @fulfillment_method
    WHERE job_key = @job_key
  `).run({
    job_key: jobKey,
    fulfillment_method: method
  });
}

function findJobsByOrderId(db, platform, shopId, orderId) {
  return db.prepare(
    "SELECT * FROM shipment_jobs WHERE platform = ? AND shop_id = ? AND order_id = ? ORDER BY created_at ASC"
  ).all(platform, shopId, String(orderId));
}

function listProcessableJobs(db, limit) {
  const now = nowIso();
  const skippedParams = Object.fromEntries(
    SKIPPED_STATES.map((state, index) => [`skipped${index}`, state])
  );
  const skippedPlaceholders = SKIPPED_STATES.map((_, index) => `@skipped${index}`).join(", ");
  return db.prepare(`
    SELECT * FROM shipment_jobs
    WHERE state NOT IN (@done, @manual, ${skippedPlaceholders})
      AND (next_retry_at IS NULL OR next_retry_at <= @now)
    ORDER BY updated_at ASC
    LIMIT @limit
  `).all({
    done: JOB_STATES.DONE,
    manual: JOB_STATES.FAILED_MANUAL,
    ...skippedParams,
    now,
    limit
  });
}

function updateJobState(db, jobKey, nextState, patch = {}) {
  const current = getJobByKey(db, jobKey);
  if (!current) {
    throw new Error(`Unknown job ${jobKey}`);
  }
  const merged = {
    ...current,
    state: nextState,
    marketplace_status_after:
      patch.marketplaceStatusAfter !== undefined
        ? patch.marketplaceStatusAfter
        : current.marketplace_status_after,
    courier: patch.courier !== undefined ? patch.courier : current.courier,
    buyer_name: patch.buyerName !== undefined ? patch.buyerName : current.buyer_name,
    tracking_number:
      patch.trackingNumber !== undefined ? patch.trackingNumber : current.tracking_number,
    last_error:
      patch.lastError !== undefined
        ? buildLastErrorValue(current.last_error, patch.lastError)
        : current.last_error,
    retry_count: patch.retryCount !== undefined ? patch.retryCount : current.retry_count,
    next_retry_at: patch.nextRetryAt !== undefined ? patch.nextRetryAt : current.next_retry_at,
    updated_at: nowIso()
  };
  db.prepare(`
    UPDATE shipment_jobs
    SET
      state = @state,
      marketplace_status_after = @marketplace_status_after,
      courier = @courier,
      buyer_name = @buyer_name,
      tracking_number = @tracking_number,
      last_error = @last_error,
      retry_count = @retry_count,
      next_retry_at = @next_retry_at,
      updated_at = @updated_at
    WHERE job_key = @job_key
  `).run({
    ...merged,
    job_key: jobKey
  });
}

function markJobRetry(db, jobKey, reason, nextRetryAt) {
  const current = getJobByKey(db, jobKey);
  if (!current) {
    throw new Error(`Unknown job ${jobKey}`);
  }
  updateJobState(db, jobKey, JOB_STATES.FAILED_RETRYABLE, {
    lastError: reason,
    retryCount: Number(current.retry_count || 0) + 1,
    nextRetryAt
  });
}

function markJobManualFailure(db, jobKey, reason) {
  updateJobState(db, jobKey, JOB_STATES.FAILED_MANUAL, {
    lastError: reason,
    nextRetryAt: null
  });
}

function normalizeSkipState(db, skipState) {
  if (SKIPPED_STATE_SET.has(skipState)) {
    return skipState;
  }
  getDatabaseLogger(db).warn("Invalid skipped job state requested; falling back to SKIPPED", {
    requestedState: skipState
  });
  return JOB_STATES.SKIPPED;
}

function markJobSkipped(db, jobKey, reason, skipState = JOB_STATES.SKIPPED) {
  updateJobState(db, jobKey, normalizeSkipState(db, skipState), {
    lastError: reason,
    nextRetryAt: null
  });
}

function recoverSkippedJobsForEnabledShops(db, enabledShopIds) {
  const shopIds = [...new Set((enabledShopIds || []).map((id) => String(id)).filter(Boolean))];
  if (shopIds.length === 0) {
    return { count: 0, jobKeys: [] };
  }

  const placeholders = shopIds.map(() => "?").join(", ");
  const jobs = db.prepare(`
    SELECT job_key
    FROM shipment_jobs
    WHERE state = ?
      AND shop_id IN (${placeholders})
    ORDER BY updated_at ASC
  `).all(JOB_STATES.SKIPPED_SHOP_DISABLED, ...shopIds);

  const recover = db.transaction((rows) => {
    for (const row of rows) {
      setLastError(db, row.job_key, null);
      db.prepare(`
        UPDATE shipment_jobs
        SET state = ?, next_retry_at = NULL, updated_at = ?
        WHERE job_key = ?
          AND state = ?
      `).run(
        JOB_STATES.DISCOVERED,
        nowIso(),
        row.job_key,
        JOB_STATES.SKIPPED_SHOP_DISABLED
      );
    }
  });
  recover(jobs);

  const jobKeys = jobs.map((job) => job.job_key);
  return { count: jobKeys.length, jobKeys };
}

function recoverPendingPaymentJob(db, jobKey, options = {}) {
  const current = getJobByKey(db, jobKey);
  if (!current || current.state !== JOB_STATES.SKIPPED_PENDING_PAYMENT) {
    return false;
  }

  const packageKey =
    options.packageKey !== undefined && options.packageKey !== null
      ? String(options.packageKey)
      : current.package_key;
  const result = db.prepare(`
    UPDATE shipment_jobs
    SET
      state = ?,
      package_key = ?,
      last_error = NULL,
      next_retry_at = NULL,
      updated_at = ?
    WHERE job_key = ?
      AND state = ?
  `).run(
    JOB_STATES.DISCOVERED,
    packageKey,
    nowIso(),
    jobKey,
    JOB_STATES.SKIPPED_PENDING_PAYMENT
  );
  return result.changes > 0;
}

function resetJobForRetry(db, jobKey) {
  const current = getJobByKey(db, jobKey);
  if (!current) {
    throw new Error(`Unknown job ${jobKey}`);
  }
  updateJobState(db, jobKey, JOB_STATES.DISCOVERED, {
    lastError: null,
    retryCount: current.retry_count,
    nextRetryAt: null
  });
}

function upsertShipmentDocument(db, payload) {
  const ts = nowIso();
  db.prepare(`
    INSERT INTO shipment_documents (
      doc_key, job_key, doc_type, marketplace_doc_id, local_path,
      onedrive_path, onedrive_item_id, status, created_at, updated_at
    ) VALUES (
      @doc_key, @job_key, @doc_type, @marketplace_doc_id, @local_path,
      @onedrive_path, @onedrive_item_id, @status, @created_at, @updated_at
    )
    ON CONFLICT(doc_key) DO UPDATE SET
      marketplace_doc_id = excluded.marketplace_doc_id,
      local_path = excluded.local_path,
      onedrive_path = excluded.onedrive_path,
      onedrive_item_id = excluded.onedrive_item_id,
      status = excluded.status,
      updated_at = excluded.updated_at
  `).run({
    doc_key: payload.docKey,
    job_key: payload.jobKey,
    doc_type: payload.docType,
    marketplace_doc_id: payload.marketplaceDocId || null,
    local_path: payload.localPath || null,
    onedrive_path: payload.oneDrivePath || null,
    onedrive_item_id: payload.oneDriveItemId || null,
    status: payload.status,
    created_at: ts,
    updated_at: ts
  });
}

function upsertReportRow(db, row) {
  const ts = nowIso();
  const processedAt = row.processedAt || ts;
  db.prepare(`
    INSERT INTO report_rows (
      row_key, platform, shop_id, order_id, package_key, buyer_name, item_summary,
      sku_summary, qty_total, courier, tracking_number, status_before, status_after,
      awb_onedrive_path, processed_at, report_date_id, created_at, updated_at
    ) VALUES (
      @row_key, @platform, @shop_id, @order_id, @package_key, @buyer_name, @item_summary,
      @sku_summary, @qty_total, @courier, @tracking_number, @status_before, @status_after,
      @awb_onedrive_path, @processed_at, @report_date_id, @created_at, @updated_at
    )
    ON CONFLICT(row_key) DO UPDATE SET
      buyer_name = excluded.buyer_name,
      item_summary = excluded.item_summary,
      sku_summary = excluded.sku_summary,
      qty_total = excluded.qty_total,
      courier = excluded.courier,
      tracking_number = excluded.tracking_number,
      status_before = excluded.status_before,
      status_after = excluded.status_after,
      awb_onedrive_path = excluded.awb_onedrive_path,
      processed_at = excluded.processed_at,
      report_date_id = excluded.report_date_id,
      updated_at = excluded.updated_at
  `).run({
    row_key: row.rowKey,
    platform: row.platform,
    shop_id: row.shopId,
    order_id: String(row.orderId),
    package_key: String(row.packageKey),
    buyer_name: row.buyerName || null,
    item_summary: row.itemSummary || null,
    sku_summary: row.skuSummary || null,
    qty_total: Number(row.qtyTotal || 0),
    courier: row.courier || null,
    tracking_number: row.trackingNumber || null,
    status_before: row.statusBefore || null,
    status_after: row.statusAfter || null,
    awb_onedrive_path: row.awbOneDrivePath || null,
    processed_at: processedAt,
    report_date_id: row.reportDateId || toDateId(new Date(processedAt)),
    created_at: ts,
    updated_at: ts
  });
}

function listReportRowsByDate(db, dateId) {
  return db.prepare(
    "SELECT * FROM report_rows WHERE report_date_id = ? ORDER BY processed_at ASC"
  ).all(dateId);
}

function listRunLogs(db, limit = 20) {
  return db.prepare("SELECT * FROM run_logs ORDER BY started_at DESC LIMIT ?").all(limit);
}

module.exports = {
  openDatabase,
  upsertShops,
  mergeShopsWithPersistedAuth,
  getPersistedShopConfigById,
  updateShopAuthForReauth,
  seedScheduleSettingsIfEmpty,
  getScheduleSettings,
  saveScheduleSettings,
  createOneDriveTokenStore,
  recordShopeePartnerKeyExpired,
  clearShopeePartnerKeyExpired,
  listShopeePartnerKeyExpiries,
  getShopeePartnerKeyExpiry,
  saveShopeePartnerKeyExpiry,
  listShopeePartnerKeyExpiryRecords,
  createRun,
  completeRun,
  failRun,
  buildJobKey,
  upsertDiscoveredJob,
  getJobByKey,
  setLastError,
  setJobFulfillmentMethod,
  findJobsByOrderId,
  listProcessableJobs,
  updateJobState,
  markJobRetry,
  markJobManualFailure,
  markJobSkipped,
  recoverSkippedJobsForEnabledShops,
  recoverPendingPaymentJob,
  resetJobForRetry,
  upsertShipmentDocument,
  upsertReportRow,
  listReportRowsByDate,
  listRunLogs,
  SKIPPED_STATES
};
