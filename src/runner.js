const fs = require("node:fs");
const path = require("node:path");
const pLimit = require("p-limit");

const dbApi = require("./db");
const { JOB_STATES, TERMINAL_SKIPPED_STATES } = require("./constants");
const { classifyError, buildNextRetryAt } = require("./utils/retry");
const { toDateId, startOfLocalDayIso } = require("./utils/time");
const { createLazadaClient } = require("./platforms/lazadaClient");
const {
  discoverLazadaPackages,
  processLazadaJob,
  uploadMergedAwbForShop,
  finalizePreparedLazadaJob,
  __internal: lazadaFlowInternal
} = require("./platforms/lazadaFlow");
const {
  createShopeeClient,
  isShopeePartnerKeyExpiredError
} = require("./platforms/shopeeClient");
const { checkShopeePartnerKeyExpiry } = require("./platforms/shopeePartnerKey");
const {
  discoverShopeeShipments,
  processShopeeJob,
  prepareShopeeJob,
  uploadMergedShopeeAwbs,
  finalizeShopeeJobWithMergedAwb,
  buildSyntheticDiscovery
} = require("./platforms/shopeeFlow");
const { createOneDriveClient } = require("./onedriveClient");
const {
  buildDailyReport,
  buildDiscoveryReport,
  buildLazadaSellerExport,
  buildLazadaSellerExportFileInfo,
  buildShopeeSellerExport,
  buildShopeeSellerExportFileInfo,
  buildDiscoveryReportFileInfo
} = require("./reporting");
const {
  sendRunSummary,
  sendLazadaReauthEmail,
  sendShopeeRetryShipEmail,
  sendLazadaRepackedEmail,
  sendShopeePartnerKeyExpiredEmail
} = require("./notifications");
const { createLazadaReauthState } = require("./auth/lazadaReauthState");

const REDISCOVERABLE_FAILED_STATES = new Set([
  JOB_STATES.FAILED_RETRYABLE,
  JOB_STATES.FAILED_MANUAL
]);
const SHOPEE_DUPLICATE_TERMINAL_STATES = new Set([
  JOB_STATES.DONE,
  ...TERMINAL_SKIPPED_STATES
]);
const SHOPEE_DUPLICATE_ACTIVE_STATES = new Set([
  JOB_STATES.DISCOVERED,
  JOB_STATES.MARKETPLACE_UPDATED,
  JOB_STATES.DOC_REQUESTED,
  JOB_STATES.DOC_READY,
  JOB_STATES.DOC_DOWNLOADED,
  JOB_STATES.ONEDRIVE_DONE,
  JOB_STATES.REPORTED
]);
const CONTINUABLE_JOB_STATES = new Set([
  JOB_STATES.FAILED_RETRYABLE,
  JOB_STATES.MARKETPLACE_UPDATED,
  JOB_STATES.DOC_REQUESTED,
  JOB_STATES.DOC_READY,
  JOB_STATES.DOC_DOWNLOADED,
  JOB_STATES.ONEDRIVE_DONE,
  JOB_STATES.REPORTED
]);
function buildDailyReportFileInfo(reportOutputDir, dateId) {
  const fileName = `ToShipped_${dateId}.xlsx`;
  return {
    fileName,
    filePath: path.resolve(reportOutputDir, fileName)
  };
}

function isLockedFileError(error) {
  const code = error && error.code ? String(error.code).toUpperCase() : "";
  const message = String(error && error.message ? error.message : "");
  return code === "EBUSY" || code === "EPERM" || message.includes("EBUSY:") || message.includes("EPERM:");
}

function isOneDriveUploadBusyError(error) {
  const status = Number(error && error.status);
  const message = String(error && error.message ? error.message : "").toLowerCase();
  const is409Conflict =
    (status === 409 || message.includes("409 conflict") || message.includes("(409)")) &&
    (message.includes("namealreadyexists") ||
      message.includes("currently being uploaded") ||
      message.includes("currently uploaded") ||
      message.includes("name already exists"));

  const is423Locked =
    status === 423 ||
    message.includes("423") ||
    message.includes("resourcelocked") ||
    message.includes("resource locked");

  return is409Conflict || is423Locked;
}

function indexShops(shops) {
  const map = new Map();
  for (const shop of shops) {
    map.set(shop.id, shop);
  }
  return map;
}

function isLazadaShop(shop) {
  return Boolean(shop && String(shop.platform || "").toLowerCase() === "lazada");
}

function toFiniteEpochSeconds(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return null;
  }
  return parsed;
}

function shouldSendReauthEmail(shop, nowMs, cooldownMs) {
  if (!shop.lastReauthUrlSentAt) {
    return true;
  }
  const lastSentMs = Date.parse(String(shop.lastReauthUrlSentAt));
  if (!Number.isFinite(lastSentMs)) {
    return true;
  }
  return nowMs - lastSentMs >= cooldownMs;
}

async function maybeTriggerLazadaReauth({
  runtimeShops,
  config,
  logger,
  createLazadaClientImpl = createLazadaClient,
  sendLazadaReauthEmailImpl = sendLazadaReauthEmail,
  createLazadaReauthStateImpl = createLazadaReauthState,
  nowMs = Date.now()
}) {
  const lazadaAuthConfig = config.lazadaAuth || {};
  const warningDays = Math.max(1, Number(lazadaAuthConfig.warningDays || 7));
  const warningSeconds = warningDays * 24 * 60 * 60;
  const emailCooldownMs = Math.max(1, Number(lazadaAuthConfig.emailCooldownHours || 24)) * 60 * 60 * 1000;
  const nowSec = Math.floor(nowMs / 1000);
  const nowIsoValue = new Date(nowMs).toISOString();
  const redirectUri = String(lazadaAuthConfig.redirectUri || "").trim();
  const stateSecret = String(lazadaAuthConfig.stateSecret || "").trim();
  const alerts = [];

  for (const shop of runtimeShops || []) {
    if (!shop || !shop.enabled || !isLazadaShop(shop)) {
      continue;
    }
    const refreshExpiryEpochSec = toFiniteEpochSeconds(shop.refreshExpiryEpochSec);
    if (!refreshExpiryEpochSec) {
      continue;
    }
    if (nowSec + warningSeconds < refreshExpiryEpochSec) {
      continue;
    }

    shop.reauthStatus = "pending";
    if (!shop.reauthRequestedAt) {
      shop.reauthRequestedAt = nowIsoValue;
    }

    if (!shouldSendReauthEmail(shop, nowMs, emailCooldownMs)) {
      continue;
    }
    if (!redirectUri || !stateSecret) {
      shop.lastReauthError = "Missing Lazada auth redirect URI or state secret";
      logger.warn("Skipping Lazada reauth email due to missing auth configuration", {
        shopId: shop.id
      });
      continue;
    }

    try {
      const client = createLazadaClientImpl(shop, logger);
      const state = createLazadaReauthStateImpl({
        shopId: shop.id,
        secret: stateSecret,
        issuedAtMs: nowMs
      });
      const reauthUrl = client.buildAuthorizeUrl({
        redirectUri,
        state,
        authorizeHost: lazadaAuthConfig.authHost
      });
      const emailResult = await sendLazadaReauthEmailImpl(config, logger, {
        shopId: shop.id,
        shopName: shop.shopName || shop.id,
        reauthUrl,
        refreshExpiryEpochSec,
        warningDays
      });
      if (!emailResult || emailResult.sent !== true) {
        shop.lastReauthError = `Reauth email skipped: ${String(
          emailResult && emailResult.reason ? emailResult.reason : "unknown"
        )}`;
        continue;
      }
      shop.lastReauthUrlSentAt = nowIsoValue;
      shop.lastReauthError = null;
      alerts.push({
        shopId: shop.id,
        refreshExpiryEpochSec,
        sentAt: nowIsoValue
      });
      logger.info("Triggered Lazada assisted reauth email", {
        shopId: shop.id,
        refreshExpiryEpochSec,
        warningDays
      });
    } catch (error) {
      const reason = String(error && error.message ? error.message : error);
      shop.lastReauthError = reason;
      logger.error("Failed to trigger Lazada reauth email", {
        shopId: shop.id,
        error: reason
      });
    }
  }
  return alerts;
}

function isTodayContinuationJob(job, enabledShopIds, todayStartIso) {
  if (!job || !enabledShopIds.has(job.shop_id)) {
    return false;
  }
  if (!job.updated_at || job.updated_at < todayStartIso) {
    return false;
  }
  return CONTINUABLE_JOB_STATES.has(job.state);
}

function updateJobPackageKey(db, jobKey, packageKey) {
  db.prepare(
    "UPDATE shipment_jobs SET package_key = ?, updated_at = ? WHERE job_key = ?"
  ).run(String(packageKey), new Date().toISOString(), jobKey);
}

// A terminal job showing up again in the READY_TO_SHIP shipment list means Shopee wants
// the shipment re-arranged (typically Instant Delivery pickup failed -> RETRY_SHIP).
// Discovery already fetched get_order_detail, so the status is confirmed without extra calls.
function buildShopeeRetryShipAlert(job, shipment) {
  if (!job || !SHOPEE_DUPLICATE_TERMINAL_STATES.has(job.state)) {
    return null;
  }
  const orderStatus = String(shipment?.rawOrder?.order_status || "").trim().toUpperCase() || null;
  const confirmed = orderStatus === "RETRY_SHIP" && job.state !== JOB_STATES.SKIPPED_MANUAL;
  // Order detail can be missing when get_order_detail failed; a DONE job still deserves a look.
  const unconfirmed = orderStatus === null && job.state === JOB_STATES.DONE;
  if (!confirmed && !unconfirmed) {
    return null;
  }
  return {
    shopId: job.shop_id,
    orderId: String(shipment.orderId),
    orderStatus,
    courier: job.courier || shipment.courier || null,
    trackingNumber: job.tracking_number || null,
    jobKey: job.job_key,
    jobState: job.state,
    jobUpdatedAt: job.updated_at || null
  };
}

function collectShopeeRetryShipAlert({ job, shipment, retryShipAlerts, logger }) {
  const alert = buildShopeeRetryShipAlert(job, shipment);
  if (!alert || !Array.isArray(retryShipAlerts)) {
    return;
  }
  // Split orders list several packages that all resolve to the same webhook job.
  if (retryShipAlerts.some((existing) => existing.jobKey === alert.jobKey)) {
    return;
  }
  retryShipAlerts.push(alert);
  logger.warn("Shopee order needs shipment re-arranged (RETRY_SHIP)", alert);
}

// Alert delivery must never break the cycle.
async function notifyShopeeRetryShipAlerts({
  config,
  logger,
  retryShipAlerts,
  sendShopeeRetryShipEmailImpl = sendShopeeRetryShipEmail
}) {
  if (!Array.isArray(retryShipAlerts) || retryShipAlerts.length === 0) {
    return null;
  }
  try {
    return await sendShopeeRetryShipEmailImpl(config, logger, {
      orders: retryShipAlerts,
      source: "discovery"
    });
  } catch (error) {
    logger.error("Failed to send Shopee RETRY_SHIP alert email", {
      orderIds: retryShipAlerts.map((alert) => alert.orderId),
      error: String(error.message || error)
    });
    return { sent: false, reason: "error" };
  }
}

// Lazada counterpart of the RETRY_SHIP alert: "repacked" orders need Pack & Print in Seller Center.
async function notifyLazadaRepackedAlerts({
  config,
  logger,
  repackedAlerts,
  sendLazadaRepackedEmailImpl = sendLazadaRepackedEmail
}) {
  if (!Array.isArray(repackedAlerts) || repackedAlerts.length === 0) {
    return null;
  }
  try {
    return await sendLazadaRepackedEmailImpl(config, logger, { orders: repackedAlerts });
  } catch (error) {
    logger.error("Failed to send Lazada repacked alert email", {
      orderIds: repackedAlerts.map((alert) => alert.orderId),
      error: String(error.message || error)
    });
    return { sent: false, reason: "error" };
  }
}

function handleShopeeDuplicateDiscovery({
  db,
  shipment,
  existingJobs,
  currentRunJobKeys,
  logger,
  retryShipAlerts = null
}) {
  if (!Array.isArray(existingJobs) || existingJobs.length === 0) {
    return false;
  }

  const discoveryJobKey = dbApi.buildJobKey(
    shipment.platform,
    shipment.shopId,
    shipment.packageKey
  );
  const exactMatch = existingJobs.find((existingJob) => existingJob.job_key === discoveryJobKey);

  if (exactMatch) {
    const job = dbApi.upsertDiscoveredJob(db, shipment);
    currentRunJobKeys.add(job.job_key);
    if (REDISCOVERABLE_FAILED_STATES.has(job.state)) {
      dbApi.resetJobForRetry(db, job.job_key);
    }
    // Use the pre-upsert row: the upsert keeps state but bumps updated_at.
    collectShopeeRetryShipAlert({ job: exactMatch, shipment, retryShipAlerts, logger });
    return true;
  }

  const webhookJob = existingJobs[0];

  if (SHOPEE_DUPLICATE_TERMINAL_STATES.has(webhookJob.state)) {
    logger.info("Skipping discovery duplicate - webhook job already completed", {
      existingJobKey: webhookJob.job_key,
      discoveryPackageKey: shipment.packageKey,
      orderId: shipment.orderId,
      state: webhookJob.state
    });
    currentRunJobKeys.add(webhookJob.job_key);
    collectShopeeRetryShipAlert({ job: webhookJob, shipment, retryShipAlerts, logger });
    return true;
  }

  if (webhookJob.state === JOB_STATES.SKIPPED_PENDING_PAYMENT) {
    logger.info("Recovering pending-payment webhook job with real package key from discovery", {
      existingJobKey: webhookJob.job_key,
      oldPackageKey: webhookJob.package_key,
      newPackageKey: shipment.packageKey,
      orderId: shipment.orderId,
      state: webhookJob.state
    });
    dbApi.recoverPendingPaymentJob(db, webhookJob.job_key, {
      packageKey: shipment.packageKey
    });
    currentRunJobKeys.add(webhookJob.job_key);
    return true;
  }

  if (SHOPEE_DUPLICATE_ACTIVE_STATES.has(webhookJob.state)) {
    logger.info("Updating webhook job package key from discovery", {
      existingJobKey: webhookJob.job_key,
      newPackageKey: shipment.packageKey,
      orderId: shipment.orderId,
      state: webhookJob.state
    });
    updateJobPackageKey(db, webhookJob.job_key, shipment.packageKey);
    currentRunJobKeys.add(webhookJob.job_key);
    return true;
  }

  if (REDISCOVERABLE_FAILED_STATES.has(webhookJob.state)) {
    logger.info("Resetting failed webhook job with real package key from discovery", {
      existingJobKey: webhookJob.job_key,
      newPackageKey: shipment.packageKey,
      orderId: shipment.orderId,
      state: webhookJob.state
    });
    updateJobPackageKey(db, webhookJob.job_key, shipment.packageKey);
    dbApi.resetJobForRetry(db, webhookJob.job_key);
    currentRunJobKeys.add(webhookJob.job_key);
    return true;
  }

  return false;
}

// One shop's marketplace/auth failure must not abort the cycle for every other shop
// (e.g. an expired Lazada token blocking all Shopee processing). Shopee READY_TO_SHIP
// jobs still arrive via webhook, so skipping a shop's discovery for one run is recoverable.
async function discoverShopIsolated({
  shop,
  config,
  logger,
  summary,
  discoverShipmentsForShopImpl = discoverShipmentsForShop
}) {
  const entry = {
    shopId: shop.id,
    platform: shop.platform,
    statusFilter: shop.statusFilter || null,
    discovered: 0
  };
  try {
    const discovered = await discoverShipmentsForShopImpl({ shop, config, logger });
    entry.discovered = discovered.length;
    summary.discoveryByShop.push(entry);
    summary.discovered += discovered.length;
    return discovered;
  } catch (error) {
    const message = String((error && error.message) || error);
    entry.error = message;
    summary.discoveryByShop.push(entry);
    summary.errors.push({
      phase: "discovery",
      shopId: shop.id,
      platform: shop.platform,
      error: message
    });
    logger.error("Shop discovery failed; continuing with other shops", {
      shopId: shop.id,
      platform: shop.platform,
      error: message
    });
    if (
      shop.platform === "shopee" &&
      isShopeePartnerKeyExpiredError(error) &&
      Array.isArray(summary.shopeePartnerKeyAlerts)
    ) {
      summary.shopeePartnerKeyAlerts.push({
        shopId: shop.id,
        shopName: shop.shopName || shop.id,
        partnerId: shop.partnerId ? String(shop.partnerId) : null,
        detectedAt: null,
        error: message
      });
    }
    return [];
  }
}

// Persists this cycle's partner key outcome per Shopee shop for the dashboard: an expired key
// records (or refreshes) the flag, a clean discovery clears it, and any other discovery error
// leaves the previous state alone. Also stamps each alert with its first-detected time.
function syncShopeePartnerKeyHealth({ db, summary, logger }) {
  const alerts = Array.isArray(summary.shopeePartnerKeyAlerts) ? summary.shopeePartnerKeyAlerts : [];
  const alertByShopId = new Map(alerts.map((alert) => [alert.shopId, alert]));
  for (const entry of summary.discoveryByShop || []) {
    if (entry.platform !== "shopee") {
      continue;
    }
    try {
      const alert = alertByShopId.get(entry.shopId);
      if (alert) {
        const recorded = dbApi.recordShopeePartnerKeyExpired(db, entry.shopId, { error: alert.error });
        alert.detectedAt = recorded.detectedAt;
        logger.error("Shopee Live API Partner Key expired; shop cannot process orders", {
          shopId: entry.shopId,
          partnerId: alert.partnerId,
          detectedAt: recorded.detectedAt
        });
      } else if (!entry.error && dbApi.clearShopeePartnerKeyExpired(db, entry.shopId)) {
        logger.info("Shopee partner key accepted again; cleared expired flag", {
          shopId: entry.shopId
        });
      }
    } catch (error) {
      logger.error("Failed to persist Shopee partner key health", {
        shopId: entry.shopId,
        error: String(error.message || error)
      });
    }
  }
}

// Alert delivery must never break the cycle.
async function notifyShopeePartnerKeyAlerts({
  config,
  logger,
  alerts,
  sendShopeePartnerKeyExpiredEmailImpl = sendShopeePartnerKeyExpiredEmail
}) {
  if (!Array.isArray(alerts) || alerts.length === 0) {
    return null;
  }
  try {
    return await sendShopeePartnerKeyExpiredEmailImpl(config, logger, { alerts });
  } catch (error) {
    logger.error("Failed to send Shopee partner key expired alert email", {
      shopIds: alerts.map((alert) => alert.shopId),
      error: String(error.message || error)
    });
    return { sent: false, reason: "error" };
  }
}

// Mirrors the Shopee seller export call site: an export failure is reported, not fatal.
async function uploadLazadaSellerExportsIsolated({
  summary,
  logger,
  uploadLazadaSellerExportsImpl = uploadLazadaSellerExports,
  ...args
}) {
  try {
    return await uploadLazadaSellerExportsImpl({ logger, ...args });
  } catch (error) {
    const message = String((error && error.message) || error);
    logger.warn("Lazada seller export generation failed", { error: message });
    summary.errors.push({
      phase: "lazada_seller_export",
      error: message
    });
    return [];
  }
}

async function discoverShipmentsForShop({ shop, config, logger }) {
  if (!shop.enabled) {
    return [];
  }
  if (shop.platform === "lazada") {
    const client = createLazadaClient(shop, logger);
    return discoverLazadaPackages({ shop, client, config, logger });
  }
  if (shop.platform === "shopee") {
    const client = createShopeeClient(shop, logger);
    return discoverShopeeShipments({ shop, client, config, logger });
  }
  logger.warn("Skipping unknown platform during discovery", {
    shopId: shop.id,
    platform: shop.platform
  });
  return [];
}

async function processSingleJob({
  job,
  shop,
  config,
  logger,
  db,
  oneDriveClient,
  repackedAlerts = null
}) {
  if (!shop) {
    throw new Error(`Shop not found for job ${job.job_key}`);
  }

  if (job.platform === "lazada") {
    const client = createLazadaClient(shop, logger);
    return processLazadaJob({
      job,
      shop,
      client,
      db,
      dbApi,
      config,
      logger,
      repackedAlerts
    });
  }

  if (job.platform === "shopee") {
    const client = createShopeeClient(shop, logger);
    return processShopeeJob({
      job,
      shop,
      client,
      db,
      dbApi,
      oneDriveClient,
      config,
      logger
    });
  }

  throw new Error(`Unsupported platform in job ${job.job_key}: ${job.platform}`);
}

function toRetryableBatchFinalizeError(error, { resumeState = JOB_STATES.DOC_READY } = {}) {
  if (error && typeof error.retryable === "boolean") {
    return error;
  }
  const wrapped = new Error(`BATCH_AWB_FINALIZE_FAILED: ${String((error && error.message) || error)}`);
  wrapped.retryable = true;
  wrapped.resumeState = resumeState;
  wrapped.resumePatch = {};
  return wrapped;
}

async function uploadDailyReport({
  config,
  db,
  oneDriveClient,
  logger,
  buildDailyReportImpl = buildDailyReport,
  listReportRowsByDateImpl = dbApi.listReportRowsByDate
}) {
  const dateId = toDateId();
  const rows = listReportRowsByDateImpl(db, dateId);
  if (!rows.length) {
    logger.info("No report rows yet for today; skipping xlsx generation", { dateId });
    return null;
  }

  const reportFile = buildDailyReportFileInfo(config.reportOutputDir, dateId);
  let report = null;
  try {
    report = await buildDailyReportImpl({
      rows,
      reportOutputDir: config.reportOutputDir
    });
  } catch (error) {
    if (!isLockedFileError(error)) {
      throw error;
    }
    logger.warn("Daily report file is open; skipping overwrite", {
      filePath: reportFile.filePath,
      error: String(error.message || error)
    });
    return {
      ...reportFile,
      rowCount: rows.length,
      reportDateId: dateId,
      writeSkipped: true,
      reason: "locked"
    };
  }

  const oneDrivePath = `${config.oneDrive.folderReports}/${report.fileName}`;
  try {
    await oneDriveClient.uploadFile({
      path: oneDrivePath,
      contentType:
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      content: report.content
    });
  } catch (error) {
    if (!isOneDriveUploadBusyError(error)) {
      throw error;
    }
    logger.warn("Daily report upload skipped because OneDrive still has an active upload session", {
      filePath: report.filePath,
      oneDrivePath,
      error: String(error.message || error)
    });
    return {
      ...report,
      rowCount: rows.length,
      reportDateId: dateId,
      oneDrivePath,
      writeSkipped: true,
      reason: "onedrive_busy"
    };
  }

  logger.info("Uploaded daily report to OneDrive", {
    rows: rows.length,
    fileName: report.fileName,
    oneDrivePath
  });

  return {
    ...report,
    rowCount: rows.length,
    reportDateId: dateId,
    oneDrivePath
  };
}

function buildSellerExportOneDrivePath(config, shopId, fileName) {
  return `${config.oneDrive.folderReports}/${shopId}/${fileName}`;
}

function groupLazadaDiscoveriesByShop(discoveries) {
  const grouped = new Map();
  for (const discovery of discoveries || []) {
    if (!discovery || typeof discovery !== "object") {
      continue;
    }
    if (discovery.platform && String(discovery.platform).toLowerCase() !== "lazada") {
      continue;
    }
    const shopId = String(discovery.shopId || "").trim();
    if (!shopId) {
      continue;
    }
    if (!grouped.has(shopId)) {
      grouped.set(shopId, []);
    }
    grouped.get(shopId).push(discovery);
  }
  return grouped;
}

function groupShopeeDiscoveriesByShop(discoveries) {
  const grouped = new Map();
  for (const discovery of discoveries || []) {
    if (!discovery || typeof discovery !== "object") {
      continue;
    }
    if (!discovery.platform || String(discovery.platform).toLowerCase() !== "shopee") {
      continue;
    }
    const shopId = String(discovery.shopId || "").trim();
    if (!shopId) {
      continue;
    }
    if (!grouped.has(shopId)) {
      grouped.set(shopId, []);
    }
    grouped.get(shopId).push(discovery);
  }
  return grouped;
}

function requireValidCycleStartedAt(cycleStartedAt, callerName) {
  const cycleStart =
    cycleStartedAt instanceof Date ? new Date(cycleStartedAt.getTime()) : new Date(cycleStartedAt);
  if (
    cycleStartedAt === undefined ||
    cycleStartedAt === null ||
    Number.isNaN(cycleStart.getTime())
  ) {
    throw new Error(`${callerName} requires a valid cycleStartedAt`);
  }
  return cycleStart;
}

async function uploadLazadaSellerExports({
  config,
  oneDriveClient,
  logger,
  discoveries,
  cycleStartedAt,
  writtenSellerExportPaths,
  buildLazadaSellerExportImpl = buildLazadaSellerExport,
  buildLazadaSellerExportFileInfoImpl = buildLazadaSellerExportFileInfo
}) {
  const cycleStart = requireValidCycleStartedAt(
    cycleStartedAt,
    "uploadLazadaSellerExports"
  );
  if (!(writtenSellerExportPaths instanceof Set)) {
    throw new Error("uploadLazadaSellerExports requires writtenSellerExportPaths to be a Set");
  }
  const grouped = groupLazadaDiscoveriesByShop(discoveries);
  if (!grouped.size) {
    return [];
  }
  const shouldUpload = config.marketplaceWriteEnabled !== false;
  if (shouldUpload && (!oneDriveClient || typeof oneDriveClient.uploadFile !== "function")) {
    throw new Error("OneDrive client is required for live seller export uploads");
  }

  const results = [];
  for (const [shopId, shopDiscoveries] of grouped.entries()) {
    const fileInfo = buildLazadaSellerExportFileInfoImpl({
      shopId,
      reportOutputDir: config.discoveryReportOutputDir,
      cycleStartedAt: cycleStart
    });
    if (writtenSellerExportPaths.has(fileInfo.filePath)) {
      throw new Error(`Duplicate Lazada seller export target path in run: ${fileInfo.filePath}`);
    }

    try {
      const report = await buildLazadaSellerExportImpl({
        shopId,
        discoveries: shopDiscoveries,
        reportOutputDir: config.discoveryReportOutputDir,
        cycleStartedAt: cycleStart
      });
      if (!report) {
        continue;
      }
      writtenSellerExportPaths.add(fileInfo.filePath);

      const result = {
        shopId,
        fileName: report.fileName,
        filePath: report.filePath,
        rowCount: report.rowCount,
        reportDateId: report.reportDateId,
        oneDrivePath: null,
        writeSkipped: false,
        reason: null
      };

      if (shouldUpload) {
        result.oneDrivePath = buildSellerExportOneDrivePath(config, shopId, report.fileName);
        try {
          await oneDriveClient.uploadFile({
            path: result.oneDrivePath,
            contentType:
              "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            content: report.content
          });
        } catch (error) {
          if (!isOneDriveUploadBusyError(error)) {
            throw error;
          }
          result.writeSkipped = true;
          result.reason = "onedrive_busy";
          logger.warn(
            "Seller export upload skipped because OneDrive still has an active upload session",
            {
              shopId,
              filePath: report.filePath,
              oneDrivePath: result.oneDrivePath,
              error: String(error.message || error)
            }
          );
        }
      }

      logger.info("Wrote Lazada seller export", {
        shopId,
        filePath: report.filePath,
        reportRows: report.rowCount,
        reportDateId: report.reportDateId,
        oneDrivePath: result.oneDrivePath || null,
        uploadSkippedReason: result.writeSkipped ? result.reason : null
      });
      results.push(result);
    } catch (error) {
      if (!isLockedFileError(error)) {
        throw error;
      }
      const result = {
        shopId,
        fileName: fileInfo.fileName,
        filePath: fileInfo.filePath,
        rowCount: 0,
        reportDateId: fileInfo.reportDateId,
        oneDrivePath: null,
        writeSkipped: true,
        reason: "locked"
      };
      logger.warn("Lazada seller export file is open; skipping overwrite", {
        shopId,
        filePath: fileInfo.filePath,
        error: String(error.message || error)
      });
      results.push(result);
    }
  }
  return results;
}

async function uploadShopeeSellerExports({
  config,
  oneDriveClient,
  logger,
  discoveries,
  cycleStartedAt,
  writtenSellerExportPaths,
  buildShopeeSellerExportImpl = buildShopeeSellerExport,
  buildShopeeSellerExportFileInfoImpl = buildShopeeSellerExportFileInfo
}) {
  const cycleStart = requireValidCycleStartedAt(
    cycleStartedAt,
    "uploadShopeeSellerExports"
  );
  if (!(writtenSellerExportPaths instanceof Set)) {
    throw new Error("uploadShopeeSellerExports requires writtenSellerExportPaths to be a Set");
  }
  const grouped = groupShopeeDiscoveriesByShop(discoveries);
  if (!grouped.size) {
    return [];
  }
  const shouldUpload = config.marketplaceWriteEnabled !== false;
  if (shouldUpload && (!oneDriveClient || typeof oneDriveClient.uploadFile !== "function")) {
    throw new Error("OneDrive client is required for live seller export uploads");
  }

  const results = [];
  for (const [shopId, shopDiscoveries] of grouped.entries()) {
    const fileInfo = buildShopeeSellerExportFileInfoImpl({
      shopId,
      reportOutputDir: config.discoveryReportOutputDir,
      cycleStartedAt: cycleStart
    });
    if (writtenSellerExportPaths.has(fileInfo.filePath)) {
      throw new Error(`Duplicate Shopee seller export target path in run: ${fileInfo.filePath}`);
    }

    try {
      const report = await buildShopeeSellerExportImpl({
        shopId,
        discoveries: shopDiscoveries,
        reportOutputDir: config.discoveryReportOutputDir,
        cycleStartedAt: cycleStart
      });
      if (!report) {
        continue;
      }
      writtenSellerExportPaths.add(fileInfo.filePath);

      const result = {
        shopId,
        fileName: report.fileName,
        filePath: report.filePath,
        rowCount: report.rowCount,
        reportDateId: report.reportDateId,
        oneDrivePath: null,
        writeSkipped: false,
        reason: null
      };

      if (shouldUpload) {
        result.oneDrivePath = buildSellerExportOneDrivePath(config, shopId, report.fileName);
        try {
          await oneDriveClient.uploadFile({
            path: result.oneDrivePath,
            contentType:
              "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            content: report.content
          });
        } catch (error) {
          if (!isOneDriveUploadBusyError(error)) {
            throw error;
          }
          result.writeSkipped = true;
          result.reason = "onedrive_busy";
          logger.warn(
            "Seller export upload skipped because OneDrive still has an active upload session",
            {
              shopId,
              filePath: report.filePath,
              oneDrivePath: result.oneDrivePath,
              error: String(error.message || error)
            }
          );
        }
      }

      results.push(result);
    } catch (error) {
      if (!isLockedFileError(error)) {
        throw error;
      }
      const result = {
        shopId,
        fileName: fileInfo.fileName,
        filePath: fileInfo.filePath,
        rowCount: 0,
        reportDateId: fileInfo.reportDateId,
        oneDrivePath: null,
        writeSkipped: true,
        reason: "locked"
      };
      logger.warn("Shopee seller export file is open; skipping overwrite", {
        shopId,
        filePath: fileInfo.filePath,
        error: String(error.message || error)
      });
      results.push(result);
    }
  }
  return results;
}

// Operator-only restriction for `run --once --only-shop <id>`: limits discovery and job
// processing to the named enabled shop(s). Jobs of other shops are left untouched (not
// skipped), so a supervised first run of one shop cannot ship another shop's queue.
function normalizeOnlyShopIds(onlyShopIds) {
  const ids = (Array.isArray(onlyShopIds) ? onlyShopIds : onlyShopIds ? [onlyShopIds] : [])
    .map((id) => String(id ?? "").trim())
    .filter(Boolean);
  return ids.length ? new Set(ids) : null;
}

function selectCycleShops(runtimeShops, onlyShopIdSet) {
  return (runtimeShops || []).filter(
    (shop) => shop.enabled && (!onlyShopIdSet || onlyShopIdSet.has(String(shop.id)))
  );
}

function selectCycleJobs(jobs, onlyShopIdSet) {
  if (!onlyShopIdSet) {
    return jobs;
  }
  return (jobs || []).filter((job) => onlyShopIdSet.has(String(job.shop_id)));
}

async function runCycle({ config, db, logger, oneDriveTokenStore, onlyShopIds = null }) {
  const cycleStartedAt = new Date();
  const onlyShopIdSet = normalizeOnlyShopIds(onlyShopIds);
  const runtimeShops = dbApi.mergeShopsWithPersistedAuth(db, config.shops);
  const reauthAlerts = await maybeTriggerLazadaReauth({
    runtimeShops,
    config,
    logger
  });
  dbApi.upsertShops(db, runtimeShops);
  const enabledShops = selectCycleShops(runtimeShops, onlyShopIdSet);
  if (onlyShopIdSet) {
    logger.warn("Cycle restricted to selected shops (operator run)", {
      onlyShopIds: Array.from(onlyShopIdSet),
      matchedEnabledShops: enabledShops.map((shop) => shop.id)
    });
  }
  const enabledShopIdList = enabledShops.map((shop) => String(shop.id));
  const enabledShopIds = new Set(enabledShopIdList);
  const shopMap = indexShops(runtimeShops);
  const runId = dbApi.createRun(db);

  const summary = {
    runId,
    startedAt: cycleStartedAt.toISOString(),
    shopsEnabled: enabledShops.length,
    marketplaceWriteEnabled: config.marketplaceWriteEnabled,
    discoveryByShop: [],
    discoveryReport: null,
    sellerExports: [],
    shopeeSellerExports: [],
    discovered: 0,
    processed: 0,
    done: 0,
    failedRetryable: 0,
    failedManual: 0,
    skipped: 0,
    report: null,
    errors: []
  };
  summary.reauthAlerts = reauthAlerts;
  summary.retryShipAlerts = [];
  summary.lazadaRepackedAlerts = [];
  summary.shopeePartnerKeyAlerts = [];
  summary.onlyShopIds = onlyShopIdSet ? Array.from(onlyShopIdSet) : null;
  const writtenMergedAwbPaths = new Set();
  const writtenSellerExportPaths = new Set();

  try {
    const oneDriveClient = createOneDriveClient(
      config.oneDrive,
      logger,
      oneDriveTokenStore
    );
    const discoveredShipments = [];
    const currentRunJobKeys = new Set();
    const lazadaPreparedByShop = new Map();
    const processedShopeeJobKeys = new Set();

    if (enabledShopIdList.length) {
      const recovered = dbApi.recoverSkippedJobsForEnabledShops(db, enabledShopIdList);
      if (recovered.count > 0) {
        logger.info("Recovered SKIPPED_SHOP_DISABLED jobs for re-enabled shops", {
          count: recovered.count,
          jobKeys: recovered.jobKeys
        });
      }
    }

    function handleJobFailure(job, error) {
      const classified = classifyError(error);
      if (classified.retryable) {
        const nextRetryCount = Number(job.retry_count || 0) + 1;
        const nextRetryAt = buildNextRetryAt(nextRetryCount);
        if (classified.resumeState) {
          dbApi.updateJobState(db, job.job_key, classified.resumeState, {
            ...(classified.resumePatch || {}),
            lastError: classified.reason,
            retryCount: nextRetryCount,
            nextRetryAt
          });
        } else {
          dbApi.markJobRetry(db, job.job_key, classified.reason, nextRetryAt);
        }
        summary.failedRetryable += 1;
      } else {
        dbApi.markJobManualFailure(db, job.job_key, classified.reason);
        summary.failedManual += 1;
      }
      summary.errors.push({
        jobKey: job.job_key,
        retryable: classified.retryable,
        error: classified.reason
      });
      logger.error("Job failed", {
        jobKey: job.job_key,
        retryable: classified.retryable,
        error: classified.reason
      });
    }

    for (const shop of enabledShops) {
      const discovered = await discoverShopIsolated({
        shop,
        config,
        logger,
        summary
      });
      discoveredShipments.push(...discovered);

      for (const shipment of discovered) {
        if (shipment.platform === "shopee") {
          const existingJobs = dbApi.findJobsByOrderId(
            db,
            shipment.platform,
            shipment.shopId,
            shipment.orderId
          );

          if (
            handleShopeeDuplicateDiscovery({
              db,
              shipment,
              existingJobs,
              currentRunJobKeys,
              logger,
              retryShipAlerts: summary.retryShipAlerts
            })
          ) {
            continue;
          }
        }

        const job = dbApi.upsertDiscoveredJob(db, shipment);
        currentRunJobKeys.add(job.job_key);
        if (REDISCOVERABLE_FAILED_STATES.has(job.state)) {
          dbApi.resetJobForRetry(db, job.job_key);
        }
      }
    }

    await notifyShopeeRetryShipAlerts({
      config,
      logger,
      retryShipAlerts: summary.retryShipAlerts
    });

    syncShopeePartnerKeyHealth({ db, summary, logger });
    await notifyShopeePartnerKeyAlerts({
      config,
      logger,
      alerts: summary.shopeePartnerKeyAlerts
    });
    summary.shopeePartnerKeyReminders = await checkShopeePartnerKeyExpiry({
      db,
      config,
      logger,
      shops: enabledShops
    });

    try {
      const discoveryReport = await buildDiscoveryReport({
        discoveries: discoveredShipments,
        reportOutputDir: config.discoveryReportOutputDir,
        summary,
        config
      });
      summary.discoveryReport = {
        fileName: discoveryReport.fileName,
        filePath: discoveryReport.filePath,
        rowCount: discoveryReport.rowCount,
        reportDateId: discoveryReport.reportDateId
      };
      logger.info("Wrote discovery report", {
        filePath: discoveryReport.filePath,
        discovered: discoveredShipments.length,
        reportRows: discoveryReport.rowCount,
        reportDateId: discoveryReport.reportDateId
      });
    } catch (error) {
      if (!isLockedFileError(error)) {
        throw error;
      }
      const fileInfo = buildDiscoveryReportFileInfo({
        reportOutputDir: config.discoveryReportOutputDir
      });
      summary.discoveryReport = {
        fileName: fileInfo.fileName,
        filePath: fileInfo.filePath,
        writeSkipped: true,
        reason: "locked"
      };
      logger.warn("Discovery report file is open; skipping overwrite", {
        filePath: fileInfo.filePath,
        error: String(error.message || error)
      });
    }

    summary.sellerExports = await uploadLazadaSellerExportsIsolated({
      config,
      oneDriveClient,
      logger,
      summary,
      discoveries: discoveredShipments,
      cycleStartedAt,
      writtenSellerExportPaths
    });

    if (summary.discovered === 0) {
      logger.info("No eligible shipments discovered in this cycle", {
        discoveryWindowHours: config.discoveryWindowHours,
        discoveryByShop: summary.discoveryByShop
      });
    }

    if (!config.marketplaceWriteEnabled) {
      logger.warn("Marketplace writes disabled; skipping job processing", {
        discovered: summary.discovered,
        shopsEnabled: summary.shopsEnabled
      });

      try {
        const shopeeSellerExports = await uploadShopeeSellerExports({
          config,
          oneDriveClient,
          logger,
          discoveries: discoveredShipments,
          cycleStartedAt,
          writtenSellerExportPaths
        });
        summary.shopeeSellerExports = shopeeSellerExports;
        for (const result of shopeeSellerExports) {
          logger.info("Wrote Shopee seller export (discovery-only)", {
            shopId: result.shopId,
            filePath: result.filePath,
            reportRows: result.rowCount,
            reportDateId: result.reportDateId,
            oneDrivePath: result.oneDrivePath || null,
            uploadSkippedReason: result.writeSkipped ? result.reason : null
          });
        }
      } catch (error) {
        logger.warn("Shopee seller export generation failed", {
          error: String(error.message || error)
        });
        summary.errors.push({
          phase: "shopee_seller_export",
          error: String(error.message || error)
        });
      }

      summary.finishedAt = new Date().toISOString();
      dbApi.completeRun(db, runId, summary);
      await sendRunSummary(config, logger, summary);
      return summary;
    }

    let jobs = selectCycleJobs(dbApi.listProcessableJobs(db, config.processLimitPerRun), onlyShopIdSet);
    if (config.discoveryTodayOnly) {
      const todayStartIso = startOfLocalDayIso();
      jobs = jobs.filter(
        (job) =>
          currentRunJobKeys.has(job.job_key) ||
          isTodayContinuationJob(job, enabledShopIds, todayStartIso)
      );
    }
    const lazadaJobs = [];
    const shopeeJobsByShop = new Map();

    for (const job of jobs) {
      const shop = shopMap.get(job.shop_id);
      if (!shop || !shop.enabled) {
        dbApi.markJobSkipped(
          db,
          job.job_key,
          "Shop disabled or missing",
          JOB_STATES.SKIPPED_SHOP_DISABLED
        );
        summary.skipped += 1;
        continue;
      }

      if (job.platform === "lazada") {
        lazadaJobs.push(job);
      } else if (job.platform === "shopee") {
        if (!shopeeJobsByShop.has(job.shop_id)) {
          shopeeJobsByShop.set(job.shop_id, []);
        }
        shopeeJobsByShop.get(job.shop_id).push(job);
      } else {
        dbApi.markJobSkipped(db, job.job_key, `Unsupported platform: ${job.platform}`);
        summary.skipped += 1;
      }
    }

    for (const job of lazadaJobs) {
      const shop = shopMap.get(job.shop_id);
      try {
        const result = await processSingleJob({
          job,
          shop,
          config,
          logger,
          db,
          oneDriveClient,
          repackedAlerts: summary.lazadaRepackedAlerts
        });
        if (!result) {
          // Skipped at pre-flight (canceled / already shipped / repacked); job state already handled.
          continue;
        }
        if (!lazadaPreparedByShop.has(job.shop_id)) {
          lazadaPreparedByShop.set(job.shop_id, []);
        }
        lazadaPreparedByShop.get(job.shop_id).push(result);
      } catch (error) {
        handleJobFailure(job, error);
      }
    }

    for (const [shopId, shopJobs] of shopeeJobsByShop.entries()) {
      const shop = shopMap.get(shopId);
      const client = createShopeeClient(shop, logger);

      try {
        await client.refreshAccessTokenIfNeeded();
      } catch (tokenError) {
        logger.error("Shopee token refresh failed for shop, skipping all jobs", {
          shopId,
          error: String(tokenError.message || tokenError)
        });
        for (const job of shopJobs) {
          handleJobFailure(job, tokenError);
        }
        continue;
      }

      logger.info("Preparing Shopee jobs in parallel", {
        shopId,
        jobCount: shopJobs.length,
        concurrency: config.shopeeJobConcurrency
      });

      const limit = pLimit(config.shopeeJobConcurrency);
      const preparedJobs = [];
      const tasks = shopJobs.map((job) =>
        limit(async () => {
          try {
            const prepared = await prepareShopeeJob({
              job,
              shop,
              client,
              db,
              dbApi,
              config,
              logger
            });
            return prepared;
          } catch (error) {
            handleJobFailure(job, error);
            return null;
          }
        })
      );

      const results = await Promise.allSettled(tasks);
      for (const result of results) {
        if (result.status === "fulfilled" && result.value) {
          preparedJobs.push(result.value);
        }
      }

      if (!preparedJobs.length) {
        logger.info("No Shopee jobs prepared for merging", { shopId });
        continue;
      }

      let mergedAwbsByGroup = null;
      try {
        mergedAwbsByGroup = await uploadMergedShopeeAwbs({
          shop,
          preparedJobs,
          oneDriveClient,
          config,
          logger,
          runId,
          cycleStartedAt,
          writtenMergedAwbPaths
        });
      } catch (error) {
        const retryableError = toRetryableBatchFinalizeError(error, {
          resumeState: JOB_STATES.DOC_DOWNLOADED
        });
        for (const prepared of preparedJobs) {
          handleJobFailure(prepared.job, retryableError);
        }
        continue;
      }

      for (const prepared of preparedJobs) {
        const mergedAwb = mergedAwbsByGroup.get(prepared.groupKey);
        if (!mergedAwb) {
          handleJobFailure(prepared.job, new Error(`No merged AWB for group ${prepared.groupKey}`));
          continue;
        }
        if (
          Array.isArray(mergedAwb.mergedJobKeys) &&
          !mergedAwb.mergedJobKeys.includes(prepared.job.job_key)
        ) {
          handleJobFailure(
            prepared.job,
            new Error(`Shopee AWB skipped from merged group ${prepared.groupKey}`)
          );
          continue;
        }

        try {
          await finalizeShopeeJobWithMergedAwb({
            prepared,
            mergedAwb,
            shop,
            client,
            db,
            dbApi,
            logger
          });
          summary.processed += 1;
          summary.done += 1;
          processedShopeeJobKeys.add(prepared.job.job_key);
        } catch (error) {
          handleJobFailure(prepared.job, error);
        }
      }

      logger.info("Shopee merged processing complete for shop", {
        shopId,
        jobCount: shopJobs.length
      });
    }

    for (const [shopId, preparedJobs] of lazadaPreparedByShop.entries()) {
      if (!preparedJobs.length) {
        continue;
      }
      const shop = shopMap.get(shopId);
      if (!shop || !shop.enabled) {
        for (const preparedJob of preparedJobs) {
          dbApi.markJobSkipped(
            db,
            preparedJob.job.job_key,
            "Shop disabled or missing",
            JOB_STATES.SKIPPED_SHOP_DISABLED
          );
          summary.skipped += 1;
        }
        continue;
      }

      const client = createLazadaClient(shop, logger);
      let mergedAwb = null;
      try {
        mergedAwb = await uploadMergedAwbForShop({
          shop,
          client,
          preparedJobs,
          oneDriveClient,
          config,
          logger,
          runId,
          cycleStartedAt,
          writtenMergedAwbPaths
        });
      } catch (error) {
        const retryableError = toRetryableBatchFinalizeError(error, {
          resumeState: JOB_STATES.DOC_READY
        });
        for (const preparedJob of preparedJobs) {
          handleJobFailure(preparedJob.job, retryableError);
        }
        continue;
      }

      for (const preparedJob of preparedJobs) {
        try {
          await finalizePreparedLazadaJob({
            preparedJob,
            mergedAwb,
            client,
            db,
            dbApi
          });
          summary.processed += 1;
          summary.done += 1;
        } catch (error) {
          handleJobFailure(preparedJob.job, error);
        }
      }
    }

    await notifyLazadaRepackedAlerts({
      config,
      logger,
      repackedAlerts: summary.lazadaRepackedAlerts
    });

    const discoveredShopeePackageKeys = new Set();
    for (const d of discoveredShipments) {
      if (!d || String(d.platform || "").toLowerCase() !== "shopee") {
        continue;
      }
      const sid = String(d.shopId ?? "").trim();
      const pkg = String(d.packageKey ?? "").trim();
      if (sid && pkg) {
        discoveredShopeePackageKeys.add(`${sid}:${pkg}`);
      }
    }

    if (processedShopeeJobKeys.size > 0) {
      const missingJobs = [];
      for (const jobKey of processedShopeeJobKeys) {
        const job = dbApi.getJobByKey(db, jobKey);
        if (!job || String(job.platform || "").toLowerCase() !== "shopee") {
          continue;
        }
        const coverKey = `${String(job.shop_id)}:${String(job.package_key)}`;
        if (!discoveredShopeePackageKeys.has(coverKey)) {
          missingJobs.push(job);
        }
      }

      if (missingJobs.length > 0) {
        logger.info("Building synthetic discoveries for carry-over Shopee jobs", {
          count: missingJobs.length,
          jobKeys: missingJobs.map((j) => j.job_key)
        });

        const missingByShop = new Map();
        for (const job of missingJobs) {
          if (!missingByShop.has(job.shop_id)) {
            missingByShop.set(job.shop_id, []);
          }
          missingByShop.get(job.shop_id).push(job);
        }

        const escrowEnabled =
          String(process.env.SHOPEE_ESCROW_ENRICHMENT || "true").toLowerCase() !== "false";

        for (const [shopId, jobs] of missingByShop.entries()) {
          const shop = shopMap.get(shopId);
          if (!shop) {
            continue;
          }

          let client;
          try {
            client = createShopeeClient(shop, logger);
            await client.refreshAccessTokenIfNeeded();
          } catch (err) {
            logger.warn("Shopee token refresh failed for synthetic discovery", {
              shopId,
              error: String(err.message || err)
            });
            continue;
          }

          for (const job of jobs) {
            try {
              let orderDetail = null;
              try {
                const detailPayload = await client.getOrderDetails({
                  orderSnList: [String(job.order_id)],
                  responseOptionalFields: [
                    "buyer_user_id",
                    "buyer_username",
                    "recipient_address",
                    "item_list",
                    "create_time",
                    "update_time",
                    "pay_time",
                    "order_status",
                    "logistics_status",
                    "shipping_carrier",
                    "total_weight",
                    "ship_by_date",
                    "note"
                  ]
                });
                const orderList = detailPayload?.response?.order_list || [];
                orderDetail =
                  orderList.find((o) => String(o.order_sn) === String(job.order_id)) || null;
              } catch (err) {
                logger.warn("Order detail fetch failed for synthetic discovery", {
                  orderId: job.order_id,
                  error: String(err.message || err)
                });
              }

              let escrowPayload = null;
              if (escrowEnabled && typeof client.getEscrowDetail === "function") {
                try {
                  escrowPayload = await client.getEscrowDetail({ orderSn: String(job.order_id) });
                } catch (err) {
                  logger.warn("Escrow fetch failed for synthetic discovery", {
                    orderId: job.order_id,
                    error: String(err.message || err)
                  });
                }
              }

              const synthetic = buildSyntheticDiscovery({
                job,
                shop,
                orderDetail,
                escrowPayload
              });
              discoveredShipments.push(synthetic);

              logger.info("Built synthetic discovery for carry-over job", {
                jobKey: job.job_key,
                orderId: job.order_id,
                trackingNumber: job.tracking_number || null
              });
            } catch (err) {
              logger.warn("Synthetic discovery build failed", {
                jobKey: job.job_key,
                error: String(err.message || err)
              });
            }
          }
        }
      }
    }

    const shopeeDiscoveries = discoveredShipments.filter(
      (discovery) => discovery && String(discovery.platform || "").toLowerCase() === "shopee"
    );
    for (const discovery of shopeeDiscoveries) {
      try {
        const jobByPackage = dbApi.getJobByKey(
          db,
          `shopee:${discovery.shopId}:${discovery.packageKey}`
        );
        const jobByOrder = !jobByPackage
          ? dbApi.getJobByKey(db, `shopee:${discovery.shopId}:${discovery.orderId}`)
          : null;
        const job = jobByPackage || jobByOrder;
        if (!job) {
          continue;
        }

        if (job.tracking_number) {
          discovery.trackingNumber = job.tracking_number;
        }
        if (job.courier) {
          discovery.courier = job.courier;
        }
        if (job.marketplace_status_after) {
          discovery.marketplaceStatusAfter = job.marketplace_status_after;
        }

        if (job.fulfillment_method === "dropoff") {
          discovery.shipmentMethod = "Drop-off";
        } else if (job.fulfillment_method === "pickup") {
          discovery.shipmentMethod = "Pickup";
        } else {
          const shop = shopMap.get(discovery.shopId);
          if (shop) {
            const methodPref = String(
              shop.shippingMethodPreference || shop.shopeeShippingMethodPreference || ""
            )
              .trim()
              .toLowerCase();
            if (methodPref === "dropoff" || methodPref === "drop-off") {
              discovery.shipmentMethod = "Drop-off";
            } else if (methodPref === "pickup" || methodPref === "pick-up") {
              discovery.shipmentMethod = "Pickup";
            }
          }
        }
      } catch (error) {
        logger.warn("Shopee discovery enrichment failed for export", {
          orderId: discovery.orderId,
          error: String(error.message || error)
        });
      }
    }

    try {
      const shopeeSellerExports = await uploadShopeeSellerExports({
        config,
        oneDriveClient,
        logger,
        discoveries: discoveredShipments,
        cycleStartedAt,
        writtenSellerExportPaths
      });
      summary.shopeeSellerExports = shopeeSellerExports;
      for (const result of shopeeSellerExports) {
        logger.info("Wrote Shopee seller export", {
          shopId: result.shopId,
          filePath: result.filePath,
          reportRows: result.rowCount,
          reportDateId: result.reportDateId,
          oneDrivePath: result.oneDrivePath || null,
          uploadSkippedReason: result.writeSkipped ? result.reason : null
        });
      }
    } catch (error) {
      logger.warn("Shopee seller export generation failed", {
        error: String(error.message || error)
      });
      summary.errors.push({
        phase: "shopee_seller_export",
        error: String(error.message || error)
      });
    }

    const report = await uploadDailyReport({
      config,
      db,
      oneDriveClient,
      logger
    });
    summary.report = report
      ? {
          fileName: report.fileName,
          filePath: report.filePath,
          oneDrivePath: report.oneDrivePath || null,
          rowCount: report.rowCount,
          reportDateId: report.reportDateId,
          writeSkipped: report.writeSkipped === true,
          reason: report.reason || null
        }
      : null;
    summary.finishedAt = new Date().toISOString();

    dbApi.completeRun(db, runId, summary);
    await sendRunSummary(config, logger, summary);
    return summary;
  } catch (error) {
    dbApi.failRun(db, runId, String(error.message || error));
    summary.finishedAt = new Date().toISOString();
    summary.fatalError = String(error.message || error);
    await sendRunSummary(config, logger, summary);
    throw error;
  } finally {
    try {
      // Persist potentially refreshed marketplace tokens for next scheduled run.
      dbApi.upsertShops(db, runtimeShops);
    } catch (persistError) {
      logger.error("Failed to persist shop auth state", {
        error: String(persistError.message || persistError)
      });
    }
  }
}

function retryJob({ db, jobKey }) {
  dbApi.resetJobForRetry(db, jobKey);
  return dbApi.getJobByKey(db, jobKey);
}

function skipJob({ db, jobKey, reason }) {
  dbApi.markJobSkipped(db, jobKey, reason || "Skipped manually", JOB_STATES.SKIPPED_MANUAL);
  return dbApi.getJobByKey(db, jobKey);
}

function listRecentRuns({ db, limit = 20 }) {
  return dbApi.listRunLogs(db, limit);
}

async function verifyShopeeSandbox({ config, db, logger, shopId }) {
  const targetShopId = String(shopId || "").trim();
  if (!targetShopId) {
    throw new Error("verifyShopeeSandbox requires shopId");
  }
  const debugStage = String(process.env.SHOPEE_DEBUG_STAGE || "").trim().toUpperCase();

  const runtimeShops = dbApi.mergeShopsWithPersistedAuth(db, config.shops);
  const shop = runtimeShops.find(
    (candidate) =>
      candidate &&
      String(candidate.id) === targetShopId &&
      String(candidate.platform || "").toLowerCase() === "shopee"
  );
  if (!shop) {
    throw new Error(`Shopee shop ${targetShopId} not found in shops config`);
  }

  const client = createShopeeClient(shop, logger);
  await client.refreshAccessTokenIfNeeded();

  const discoveryConfig = {
    ...config,
    processLimitPerRun: 1
  };
  const discoveries = await discoverShopeeShipments({
    shop,
    client,
    config: discoveryConfig,
    logger
  });
  if (!discoveries.length) {
    dbApi.upsertShops(db, runtimeShops);
    return {
      shopId: shop.id,
      discovered: 0,
      processed: 0,
      done: 0,
      message: `No ${shop.statusFilter || "READY_TO_SHIP"} shipment found in Shopee sandbox`
    };
  }

  const discovery = discoveries[0];
  if (debugStage === "DETECT_ORDER") {
    // Don't touch any logistics endpoints; just dump what we discovered from shipment list + order details.
    logger.info("Shopee debug DETECT_ORDER snapshot", {
      shopId: shop.id,
      discoveredCount: discoveries.length,
      discovery: discovery
    });
    dbApi.upsertShops(db, runtimeShops);
    return {
      shopId: shop.id,
      discovered: discoveries.length,
      processed: 0,
      done: 0,
      jobKey: discovery.job_key || null,
      awbLocalPath: null,
      awbLocalExists: false,
      reportRowCreated: false,
      oneDrivePath: null,
      message: "DEBUG_STAGE_DETECT_ORDER"
    };
  }
  const seededJob = dbApi.upsertDiscoveredJob(db, discovery);
  dbApi.resetJobForRetry(db, seededJob.job_key);
  const job = dbApi.getJobByKey(db, seededJob.job_key);
  const oneDriveStub = {
    async uploadFile({ path: uploadPath }) {
      return {
        id: "sandbox-verify-upload",
        path: uploadPath
      };
    }
  };
  let processResult = null;
  let caughtError = null;
  try {
    processResult = await processShopeeJob({
      job,
      shop,
      client,
      db,
      dbApi,
      oneDriveClient: oneDriveStub,
      config,
      logger
    });
  } catch (error) {
    // In the sandbox we want to avoid treating a retryable job state as a hard crash.
    // Production already handles retryables in `runCycle` via `handleJobFailure`.
    if (error && error.retryable) {
      caughtError = error;
      logger.warn("verifyShopeeSandbox caught retryable error; returning non-fatal result", {
        jobKey: job.job_key,
        code: error.code || null,
        error: String(error.message || error)
      });
    } else {
      throw error;
    }
  }

  if (processResult && processResult.debug) {
    logger.info("verifyShopeeSandbox debugStage result", {
      shopId: shop.id,
      debugStage,
      debug: processResult.debug,
      debugPreview: JSON.stringify(processResult.debug).slice(0, 5000)
    });
  }

  const finalJob = dbApi.getJobByKey(db, job.job_key);
  const document = db
    .prepare(
      "SELECT local_path, onedrive_path FROM shipment_documents WHERE job_key = ? ORDER BY updated_at DESC LIMIT 1"
    )
    .get(job.job_key);
  const reportRow = db.prepare("SELECT row_key FROM report_rows WHERE row_key = ?").get(`${job.job_key}:report`);
  dbApi.upsertShops(db, runtimeShops);

  const awbLocalPath = document?.local_path || processResult?.localAwbPath || null;
  return {
    shopId: shop.id,
    discovered: discoveries.length,
    processed: 1,
    done: finalJob && finalJob.state === JOB_STATES.DONE ? 1 : 0,
    jobKey: job.job_key,
    awbLocalPath,
    awbLocalExists: Boolean(awbLocalPath && fs.existsSync(awbLocalPath)),
    reportRowCreated: Boolean(reportRow),
    oneDrivePath: document?.onedrive_path || processResult?.oneDrivePath || null,
    message: caughtError ? String(caughtError.message || caughtError) : null
  };
}

// Read-only rehearsal of the new Lazada fulfillment flow: discovers pending orders, reads
// their item statuses, resolves the action and probes GetShipmentProvider. Never packs,
// never touches shipment_jobs. Mirrors SHOPEE_DEBUG_STAGE=DETECT_ORDER for Shopee.
async function verifyLazadaReadOnly({ config, db, logger, shopId, limit = 20 }) {
  const targetShopId = String(shopId || "").trim();
  if (!targetShopId) {
    throw new Error("verifyLazadaReadOnly requires shopId");
  }
  const runtimeShops = dbApi.mergeShopsWithPersistedAuth(db, config.shops);
  const shop = runtimeShops.find(
    (candidate) => String(candidate.id) === targetShopId && isLazadaShop(candidate)
  );
  if (!shop) {
    throw new Error(`Lazada shop ${targetShopId} not found in shops config`);
  }

  const client = createLazadaClient(shop, logger);
  const discoveries = await discoverLazadaPackages({
    shop,
    client,
    config: { ...config, processLimitPerRun: Math.max(1, limit) },
    logger
  });

  const orders = [];
  for (const discovery of discoveries) {
    const items = Array.isArray(discovery.rawPackageItems) ? discovery.rawPackageItems : [];
    const statuses = Array.from(
      new Set(items.map((item) => String(item?.status || "").trim().toLowerCase()).filter(Boolean))
    );
    const decision = lazadaFlowInternal.resolveLazadaOrderAction(statuses);
    const entry = {
      orderId: discovery.orderId,
      orderCreatedAt: discovery.orderCreatedAt,
      itemCount: items.length,
      statuses,
      action: decision.action,
      skipReason: decision.reason || null
    };
    if (decision.action === "pack") {
      try {
        const providers = await client.getShipmentProviders({
          orderId: discovery.orderId,
          orderItemIds: items.map((item) => item.order_item_id).filter(Boolean)
        });
        entry.platformDefault = providers.platform_default;
        entry.shippingAllocateType = providers.shipping_allocate_type || null;
        entry.shipmentProviders = providers.shipment_providers || [];
        entry.packable = String(providers.platform_default) === "1";
      } catch (error) {
        entry.packable = false;
        entry.providerError = String(error.message || error);
      }
    }
    orders.push(entry);
    logger.info("Lazada read-only rehearsal: order", entry);
  }

  // Persist a refreshed access token, exactly as verifyShopeeSandbox does.
  dbApi.upsertShops(db, runtimeShops);

  return {
    shopId: shop.id,
    enabled: Boolean(shop.enabled),
    discovered: discoveries.length,
    wouldPack: orders.filter((entry) => entry.packable).length,
    orders
  };
}

module.exports = {
  runCycle,
  retryJob,
  skipJob,
  listRecentRuns,
  verifyShopeeSandbox,
  verifyLazadaReadOnly,
  __internal: {
    buildDailyReportFileInfo,
    buildDiscoveryReportFileInfo,
    isLockedFileError,
    isOneDriveUploadBusyError,
    uploadDailyReport,
    buildSellerExportOneDrivePath,
    groupLazadaDiscoveriesByShop,
    uploadLazadaSellerExports,
    groupShopeeDiscoveriesByShop,
    uploadShopeeSellerExports,
    maybeTriggerLazadaReauth,
    shouldSendReauthEmail,
    handleShopeeDuplicateDiscovery,
    notifyShopeeRetryShipAlerts,
    notifyLazadaRepackedAlerts,
    discoverShopIsolated,
    syncShopeePartnerKeyHealth,
    notifyShopeePartnerKeyAlerts,
    uploadLazadaSellerExportsIsolated,
    normalizeOnlyShopIds,
    selectCycleShops,
    selectCycleJobs
  }
};
