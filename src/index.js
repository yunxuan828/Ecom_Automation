#!/usr/bin/env node
require("./dns-patch");
const fs = require("node:fs");
const { loadConfig } = require("./config");
const { createLogger } = require("./logger");
const {
  openDatabase,
  seedScheduleSettingsIfEmpty,
  getScheduleSettings,
  createOneDriveTokenStore
} = require("./db");
const { withProcessLock } = require("./lock");
const {
  runCycle,
  retryJob,
  skipJob,
  listRecentRuns,
  verifyShopeeSandbox,
  verifyLazadaReadOnly
} = require("./runner");
const { startLazadaLocalCallbackServer } = require("./auth/lazadaLocalCallback");
const { startShopeeCallbackServer } = require("./auth/shopeeCallbackServer");
const {
  getTriggeredScheduleEntry,
  formatScheduleEntry,
  findScheduleFilenameCollisions
} = require("./utils/schedule");
const { sleep } = require("./utils/time");
const { sendCycleFailureEmail } = require("./notifications");

function parseArgs(argv) {
  const [command = "run", ...rest] = argv;
  return {
    command,
    rest,
    hasFlag(flag) {
      return rest.includes(flag);
    }
  };
}

function getOptionValue(rest, optionName) {
  const option = String(optionName || "").trim();
  if (!option) {
    return undefined;
  }
  const prefixed = `${option}=`;
  for (let index = 0; index < rest.length; index += 1) {
    const value = String(rest[index]);
    if (value === option) {
      return rest[index + 1];
    }
    if (value.startsWith(prefixed)) {
      return value.slice(prefixed.length);
    }
  }
  return undefined;
}

function printHumanRunSummary(summary, config) {
  const lines = [];
  lines.push("");
  lines.push("=== Shipping Worker Summary ===");
  lines.push(`Run ID: ${summary.runId}`);
  lines.push(`Shops enabled: ${summary.shopsEnabled}`);
  lines.push(
    `Discovered: ${summary.discovered} | Processed: ${summary.processed} | Done: ${summary.done}`
  );
  lines.push(
    `Marketplace writes: ${summary.marketplaceWriteEnabled === false ? "disabled (discovery only)" : "enabled"}`
  );
  lines.push(
    `Retryable failed: ${summary.failedRetryable} | Manual failed: ${summary.failedManual} | Skipped: ${summary.skipped}`
  );

  if (Array.isArray(summary.discoveryByShop) && summary.discoveryByShop.length) {
    lines.push("Per-shop discovery:");
    for (const row of summary.discoveryByShop) {
      const filterText = row.statusFilter ? ` filter=${row.statusFilter}` : " filter=ALL";
      lines.push(
        `- ${row.shopId} (${row.platform}) discovered=${row.discovered}${filterText}`
      );
    }
  }

  if (summary.discoveryReport && summary.discoveryReport.filePath) {
    if (summary.discoveryReport.writeSkipped) {
      lines.push(
        `Discovery report: locked/open, not overwritten (${summary.discoveryReport.filePath})`
      );
    } else {
      const rowInfo =
        summary.discoveryReport.rowCount !== undefined
          ? ` (${summary.discoveryReport.rowCount} rows for ${summary.discoveryReport.reportDateId || "today"})`
          : "";
      lines.push(`Discovery report: ${summary.discoveryReport.filePath}${rowInfo}`);
    }
  } else {
    lines.push("Discovery report: no");
  }

  if (Array.isArray(summary.sellerExports) && summary.sellerExports.length) {
    lines.push("Per-shop seller exports:");
    for (const exportRow of summary.sellerExports) {
      const rowInfo =
        exportRow.rowCount !== undefined
          ? ` (${exportRow.rowCount} rows for ${exportRow.reportDateId || "today"})`
          : "";
      if (exportRow.writeSkipped && exportRow.reason === "locked") {
        lines.push(
          `- ${exportRow.shopId}: locked/open, not overwritten (${exportRow.filePath})`
        );
        continue;
      }
      if (exportRow.writeSkipped && exportRow.reason === "onedrive_busy") {
        lines.push(
          `- ${exportRow.shopId}: local ready${rowInfo}; OneDrive busy (${exportRow.oneDrivePath})`
        );
        continue;
      }
      const oneDriveInfo = exportRow.oneDrivePath
        ? ` | oneDrive=${exportRow.oneDrivePath}`
        : " | oneDrive=not_uploaded";
      lines.push(`- ${exportRow.shopId}: ${exportRow.filePath}${rowInfo}${oneDriveInfo}`);
    }
  } else {
    lines.push("Seller export: no");
  }

  if (Array.isArray(summary.shopeeSellerExports) && summary.shopeeSellerExports.length) {
    lines.push("Per-shop Shopee seller exports:");
    for (const exportRow of summary.shopeeSellerExports) {
      const rowInfo =
        exportRow.rowCount !== undefined
          ? ` (${exportRow.rowCount} rows for ${exportRow.reportDateId || "today"})`
          : "";
      if (exportRow.writeSkipped && exportRow.reason === "locked") {
        lines.push(
          `- ${exportRow.shopId}: locked/open, not overwritten (${exportRow.filePath})`
        );
        continue;
      }
      if (exportRow.writeSkipped && exportRow.reason === "onedrive_busy") {
        lines.push(
          `- ${exportRow.shopId}: local ready${rowInfo}; OneDrive busy (${exportRow.oneDrivePath})`
        );
        continue;
      }
      const oneDriveInfo = exportRow.oneDrivePath
        ? ` | oneDrive=${exportRow.oneDrivePath}`
        : " | oneDrive=not_uploaded";
      lines.push(`- ${exportRow.shopId}: ${exportRow.filePath}${rowInfo}${oneDriveInfo}`);
    }
  } else {
    lines.push("Shopee seller export: no");
  }

  if (summary.report && summary.report.writeSkipped) {
    if (summary.report.reason === "locked") {
      lines.push(`Report uploaded: locked/open, skipped this run (${summary.report.filePath})`);
    } else if (summary.report.reason === "onedrive_busy") {
      lines.push(`Report uploaded: OneDrive busy, skipped this run (${summary.report.oneDrivePath})`);
    } else {
      lines.push(`Report uploaded: skipped this run (${summary.report.filePath || summary.report.oneDrivePath})`);
    }
  } else if (summary.report) {
    lines.push(`Report uploaded: ${summary.report.oneDrivePath}`);
  } else if (summary.marketplaceWriteEnabled === false) {
    lines.push("Report uploaded: no (discovery only mode)");
  } else {
    lines.push("Report uploaded: no (no report rows this cycle)");
  }

  if (summary.discovered === 0) {
    lines.push("Hint: No eligible orders matched this run.");
    lines.push(
      `- Check order status filter and discovery window (current: ${config.discoveryWindowHours}h).`
    );
    lines.push("- Confirm there are To Ship orders in the same seller account.");
  }

  if (Array.isArray(summary.errors) && summary.errors.length) {
    lines.push(`Errors captured: ${summary.errors.length}`);
    for (const err of summary.errors.slice(0, 5)) {
      lines.push(`- ${err.jobKey}: ${err.error}`);
    }
    if (summary.errors.length > 5) {
      lines.push(`- ...and ${summary.errors.length - 5} more`);
    }
  } else {
    lines.push("Errors captured: 0");
  }

  lines.push("==============================");
  console.log(lines.join("\n"));
}

function consumeWebhookTrigger(triggerPath) {
  try {
    if (fs.existsSync(triggerPath)) {
      fs.unlinkSync(triggerPath);
      return true;
    }
  } catch {
    // Race condition: file was deleted between existsSync and unlinkSync.
    // This is fine; another check or the worker itself deleted it.
  }

  return false;
}

async function interruptibleSleep(totalMs, checkIntervalMs, triggerPath, logger) {
  const intervalMs = Math.max(1, Number(checkIntervalMs) || 0);
  let sleptMs = 0;

  while (sleptMs < totalMs) {
    const nextSleepMs = Math.min(intervalMs, totalMs - sleptMs);
    await sleep(nextSleepMs);
    sleptMs += nextSleepMs;

    if (consumeWebhookTrigger(triggerPath)) {
      logger.info("Webhook trigger detected, waking up early", {
        triggerPath,
        sleptMs
      });
      return true;
    }
  }

  return false;
}

async function runCommand(config, logger, db, args, oneDriveTokenStore) {
  const loop = args.hasFlag("--loop");
  const once = args.hasFlag("--once") || !loop;

  if (once) {
    // `--only-shop <id>` restricts a one-off cycle to one enabled shop (supervised first runs).
    const onlyShop = getOptionValue(args.rest, "--only-shop");
    const summary = await runCycle({
      config,
      db,
      logger,
      oneDriveTokenStore,
      onlyShopIds: onlyShop ? [onlyShop] : null
    });
    logger.info("Worker cycle completed", summary);
    printHumanRunSummary(summary, config);
    return;
  }

  async function runCycleWithRetriesAndAlert(scheduleSlotLabel) {
    const maxAttempts = 1 + Math.max(0, config.cycleRetryMax || 0);
    const retryDelayMs = Math.max(0, config.cycleRetryDelayMs || 180000);
    let cycleSuccess = false;
    let lastErrorMessage;
    let lastCause;
    let lastCode;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const summary = await runCycle({ config, db, logger, oneDriveTokenStore });
        logger.info("Worker cycle completed", summary);
        printHumanRunSummary(summary, config);
        cycleSuccess = true;
        break;
      } catch (error) {
        lastErrorMessage = String(error.message || error);
        lastCause = error.cause ? String(error.cause.message || error.cause) : undefined;
        lastCode = error.cause?.code || error.code || undefined;
        logger.error("Worker cycle fatal error", {
          error: lastErrorMessage,
          cause: lastCause,
          code: lastCode,
          stack: error.stack,
          attempt,
          maxAttempts
        });
        if (attempt < maxAttempts) {
          logger.info("Retrying worker cycle after delay", {
            attempt,
            maxAttempts,
            delayMs: retryDelayMs
          });
          await sleep(retryDelayMs);
        }
      }
    }

    if (!cycleSuccess) {
      try {
        await sendCycleFailureEmail(config, logger, {
          scheduleSlot: scheduleSlotLabel,
          timezone: config.processingTimezone,
          attempts: maxAttempts,
          error: lastErrorMessage || "Unknown error",
          cause: lastCause,
          code: lastCode,
          failedAt: new Date().toISOString()
        });
      } catch (emailErr) {
        logger.error("Failed to send cycle failure email", {
          error: String(emailErr.message || emailErr)
        });
      }
    }
  }

  const schedulePollIntervalMs = Math.max(1, Number(config.webhookCheckIntervalMs) || 0);
  let lastScheduleSettingsErrorLoggedAt = 0;
  let lastScheduleCollisionCheckKey = null;

  function fallbackScheduleSettings() {
    return {
      scheduleStr: process.env.PROCESSING_SCHEDULE || "",
      parsedSchedule: Array.isArray(config.processingSchedule) ? config.processingSchedule : [],
      paused: false,
      updatedAt: null,
      updatedBy: null
    };
  }

  function readCurrentScheduleSettings() {
    try {
      return getScheduleSettings(db);
    } catch (error) {
      const nowMs = Date.now();
      if (nowMs - lastScheduleSettingsErrorLoggedAt > 60000) {
        lastScheduleSettingsErrorLoggedAt = nowMs;
        logger.warn("Failed to read schedule settings from DB; falling back to env schedule", {
          error: String(error.message || error)
        });
      }
      return fallbackScheduleSettings();
    }
  }

  function warnAboutScheduleFilenameCollisions(scheduleSettings) {
    const scheduleStr = String(scheduleSettings.scheduleStr || "");
    if (scheduleStr === lastScheduleCollisionCheckKey) {
      return;
    }
    lastScheduleCollisionCheckKey = scheduleStr;

    const collisions = findScheduleFilenameCollisions(scheduleSettings.parsedSchedule);
    if (collisions.length) {
      logger.warn("Processing schedule has generated output filename collisions", {
        schedule: scheduleStr,
        timezone: config.processingTimezone,
        affectedArtifacts: [
          "Shopee merged AWB PDFs",
          "Shopee seller exports",
          "Lazada seller exports"
        ],
        collisions
      });
    }
  }

  const initialScheduleSettings = readCurrentScheduleSettings();
  warnAboutScheduleFilenameCollisions(initialScheduleSettings);
  if (
    Array.isArray(initialScheduleSettings.parsedSchedule) &&
    initialScheduleSettings.parsedSchedule.length > 0
  ) {
    logger.info("Processing schedule active", {
      schedule: initialScheduleSettings.parsedSchedule.map(formatScheduleEntry),
      timezone: config.processingTimezone
    });
  }

  let lastProcessedAt = null;

  while (true) {
    const scheduleSettings = readCurrentScheduleSettings();
    warnAboutScheduleFilenameCollisions(scheduleSettings);
    const activeSchedule = Array.isArray(scheduleSettings.parsedSchedule)
      ? scheduleSettings.parsedSchedule
      : [];
    const hasSchedule = activeSchedule.length > 0;

    if (scheduleSettings.paused) {
      const webhookTriggered = consumeWebhookTrigger(config.webhookTriggerPath);

      if (hasSchedule) {
        const entry = getTriggeredScheduleEntry(
          activeSchedule,
          config.processingTimezone,
          lastProcessedAt
        );

        if (entry) {
          logger.info("Scheduled processing window skipped because worker is paused", {
            slot: formatScheduleEntry(entry),
            timezone: config.processingTimezone
          });
          lastProcessedAt = new Date().toISOString();
        }
      }

      if (webhookTriggered) {
        logger.info("Webhook trigger consumed while worker is paused", {
          triggerPath: config.webhookTriggerPath
        });
      }

      await sleep(schedulePollIntervalMs);
      continue;
    }

    if (hasSchedule) {
      const webhookTriggered = consumeWebhookTrigger(config.webhookTriggerPath);
      const entry = getTriggeredScheduleEntry(
        activeSchedule,
        config.processingTimezone,
        lastProcessedAt
      );

      if (entry) {
        logger.info("Scheduled processing window reached", {
          slot: formatScheduleEntry(entry),
          timezone: config.processingTimezone
        });

        await runCycleWithRetriesAndAlert(formatScheduleEntry(entry));

        lastProcessedAt = new Date().toISOString();
        await sleep(schedulePollIntervalMs);
        continue;
      }

      if (webhookTriggered) {
        logger.info("Webhook trigger detected outside processing schedule, job queued for next window", {
          triggerPath: config.webhookTriggerPath
        });
      }

      await sleep(schedulePollIntervalMs);
      continue;
    }

    await runCycleWithRetriesAndAlert("continuous loop (no PROCESSING_SCHEDULE)");
    logger.info("Sleeping before next loop", {
      ms: config.sleepBetweenLoopsMs,
      webhookCheckIntervalMs: config.webhookCheckIntervalMs,
      triggerPath: config.webhookTriggerPath
    });
    const triggeredEarly = await interruptibleSleep(
      config.sleepBetweenLoopsMs,
      config.webhookCheckIntervalMs,
      config.webhookTriggerPath,
      logger
    );
    if (triggeredEarly) {
      logger.info("Running early cycle due to webhook trigger");
    }
  }
}

async function main() {
  const config = loadConfig();
  const logger = createLogger(config.logLevel);
  const db = openDatabase(config.databasePath, logger);
  seedScheduleSettingsIfEmpty(db, { scheduleStr: process.env.PROCESSING_SCHEDULE || "" });
  const args = parseArgs(process.argv.slice(2));
  let oneDriveTokenStore = null;
  if (args.command === "run") {
    oneDriveTokenStore = createOneDriveTokenStore(db);
    const tokenBootstrap = oneDriveTokenStore.seedRefreshTokenIfEmpty(
      config.oneDrive.refreshToken
    );
    const logMethod = tokenBootstrap.source === "none" ? "warn" : "info";
    logger[logMethod]("OneDrive refresh token source selected", {
      source: tokenBootstrap.source
    });
  }

  try {
    if (args.command === "run") {
      const skipLockFlag = args.hasFlag("--skip-lock") || args.hasFlag("--no-lock");
      const skipLockEnv = String(process.env.SKIP_PROCESS_LOCK || "")
        .trim()
        .toLowerCase();
      const skipLock =
        skipLockFlag ||
        skipLockEnv === "1" ||
        skipLockEnv === "true" ||
        skipLockEnv === "yes" ||
        skipLockEnv === "on";

      if (skipLock) {
        logger.warn("Skipping process lock (debug). Multiple workers may run concurrently", {
          lockFilePath: config.lockFilePath
        });
        await runCommand(config, logger, db, args, oneDriveTokenStore);
        return;
      }

      await withProcessLock(config.lockFilePath, config.lockStaleMs, logger, async () => {
        await runCommand(config, logger, db, args, oneDriveTokenStore);
      });
      return;
    }

    if (args.command === "retry-job") {
      const jobKey = args.rest[0];
      if (!jobKey) {
        throw new Error("Usage: npm run retry-job -- <jobKey>");
      }
      const job = retryJob({ db, jobKey });
      logger.info("Job moved back to DISCOVERED", {
        jobKey: job.job_key,
        state: job.state
      });
      return;
    }

    if (args.command === "skip-job") {
      const jobKey = args.rest[0];
      const reason = args.rest.slice(1).join(" ");
      if (!jobKey) {
        throw new Error("Usage: npm run skip-job -- <jobKey> [reason]");
      }
      const job = skipJob({ db, jobKey, reason });
      logger.info("Job marked as SKIPPED", {
        jobKey: job.job_key,
        state: job.state
      });
      return;
    }

    if (args.command === "list-runs") {
      const runs = listRecentRuns({ db, limit: 20 });
      for (const run of runs) {
        logger.info("Run log", run);
      }
      return;
    }

    if (args.command === "auth:lazada-local") {
      const timeoutRaw = getOptionValue(args.rest, "--timeout-ms");
      const timeoutMs = timeoutRaw
        ? Number.parseInt(String(timeoutRaw), 10)
        : Number(config.lazadaAuth && config.lazadaAuth.stateMaxAgeMs);
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        throw new Error("Usage: node src/index.js auth:lazada-local [--timeout-ms <positive-int>]");
      }
      const result = await startLazadaLocalCallbackServer({
        config,
        db,
        logger,
        timeoutMs
      });
      logger.info("Lazada local auth callback completed", result);
      return;
    }

    if (args.command === "auth:shopee-callback") {
      const shopId = getOptionValue(args.rest, "--shop-id") || args.rest[0];
      if (!shopId) {
        throw new Error(
          "Usage: node src/index.js auth:shopee-callback --shop-id <shop-config-id> [--timeout-ms <positive-int>]"
        );
      }
      const timeoutRaw = getOptionValue(args.rest, "--timeout-ms");
      const timeoutMs = timeoutRaw
        ? Number.parseInt(String(timeoutRaw), 10)
        : Number(config.shopeeAuth && config.shopeeAuth.stateMaxAgeMs);
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        throw new Error(
          "Usage: node src/index.js auth:shopee-callback --shop-id <shop-config-id> [--timeout-ms <positive-int>]"
        );
      }
      const result = await startShopeeCallbackServer({
        config,
        db,
        logger,
        shopId,
        timeoutMs
      });
      logger.info("Shopee auth callback completed", result);
      return;
    }

    if (args.command === "verify:shopee-sandbox") {
      const shopId = getOptionValue(args.rest, "--shop-id") || args.rest[0];
      if (!shopId) {
        throw new Error("Usage: node src/index.js verify:shopee-sandbox --shop-id <shop-config-id>");
      }
      const result = await verifyShopeeSandbox({
        config,
        db,
        logger,
        shopId
      });
      logger.info("Shopee sandbox verification completed", result);
      return;
    }

    if (args.command === "verify:lazada-readonly") {
      const shopId = getOptionValue(args.rest, "--shop-id") || args.rest[0];
      if (!shopId) {
        throw new Error("Usage: node src/index.js verify:lazada-readonly --shop-id <shop-config-id>");
      }
      const result = await verifyLazadaReadOnly({
        config,
        db,
        logger,
        shopId
      });
      logger.info("Lazada read-only rehearsal completed", result);
      return;
    }

    throw new Error(`Unknown command: ${args.command}`);
  } finally {
    db.close();
  }
}

main().catch((error) => {
  console.error(
    JSON.stringify({
      ts: new Date().toISOString(),
      level: "error",
      msg: "Worker crashed",
      error: String(error.message || error),
      cause: error.cause ? String(error.cause.message || error.cause) : undefined,
      code: error.cause?.code || error.code || undefined,
      stack: error.stack
    })
  );
  process.exitCode = 1;
});
