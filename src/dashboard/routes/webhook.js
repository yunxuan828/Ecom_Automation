const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { Router } = require("express");

const { JOB_STATES } = require("../../constants");
const { loadSmtpConfig } = require("../../config");
const dbApi = require("../../db");
const { sendShopeeRetryShipEmail } = require("../../notifications");
const { nowIso } = require("../../utils/time");

const router = Router();

const PUSH_CODE_ORDER_STATUS = 3;
const PUSH_CODE_ORDER_TRACKING = 4;
const PUSH_CODE_SHIPPING_DOCUMENT_STATUS = 15;
const ORDER_STATUS_SKIP_STATUSES = new Set(["CANCELLED", "IN_CANCEL", "UNPAID", "INVOICE_PENDING"]);
const ORDER_STATUS_RETRY_SHIP = "RETRY_SHIP";
const SKIPPABLE_JOB_STATES = new Set([JOB_STATES.DISCOVERED, JOB_STATES.FAILED_RETRYABLE]);

const webhookLogger = {
  info: (message, meta) => console.log(`[webhook] ${message}`, meta),
  warn: (message, meta) => console.warn(`[webhook] ${message}`, meta),
  error: (message, meta) => console.error(`[webhook] ${message}`, meta)
};

function sendRetryShipAlertEmail(orders) {
  return sendShopeeRetryShipEmail({ smtp: loadSmtpConfig() }, webhookLogger, {
    orders,
    source: "webhook"
  });
}

function normalizeStatus(status) {
  return String(status || "").trim().toUpperCase();
}

function mapShopeeStatusToSkipState(status) {
  if (status === "CANCELLED" || status === "IN_CANCEL") {
    return JOB_STATES.SKIPPED_CANCELLED;
  }
  if (status === "UNPAID" || status === "INVOICE_PENDING") {
    return JOB_STATES.SKIPPED_PENDING_PAYMENT;
  }
  return JOB_STATES.SKIPPED;
}

function writeTriggerFile() {
  const triggerPath = path.resolve(
    process.cwd(),
    process.env.WEBHOOK_TRIGGER_PATH || "./data/webhook-trigger"
  );
  try {
    fs.writeFileSync(triggerPath, String(Date.now()), { flag: "w" });
    console.log("[webhook] Wrote trigger file for worker", { triggerPath });
  } catch (triggerError) {
    console.warn("[webhook] Failed to write trigger file", {
      triggerPath,
      error: String(triggerError.message || triggerError)
    });
  }
}

function verifySignature(callbackUrl, rawBody, authHeader, partnerKey) {
  const received = String(authHeader || "").trim().toLowerCase();
  if (!received || !partnerKey || !callbackUrl) {
    return false;
  }

  const computed = crypto
    .createHmac("sha256", partnerKey)
    .update(`${callbackUrl}|${rawBody}`)
    .digest("hex")
    .toLowerCase();

  if (computed.length !== received.length) {
    return false;
  }

  return crypto.timingSafeEqual(
    Buffer.from(computed, "utf8"),
    Buffer.from(received, "utf8")
  );
}

function resolveShopConfigId(db, shopeeShopId) {
  if (!db || shopeeShopId === undefined || shopeeShopId === null) {
    return null;
  }

  try {
    const rows = db.prepare(
      "SELECT id, config_json FROM shops WHERE platform = 'shopee'"
    ).all();

    for (const row of rows) {
      try {
        const config = JSON.parse(row.config_json);
        if (String(config.shopId) === String(shopeeShopId)) {
          return row.id;
        }
      } catch {
        // Skip malformed persisted config rows.
      }
    }
  } catch {
    // Ignore lookup failures; caller will log and return 200.
  }

  return null;
}

router.post("/", (req, res) => {
  const respond = () => {
    if (!res.headersSent) {
      res.status(200).send("");
    }
  };

  try {
    const partnerKey = process.env.SHOPEE_WEBHOOK_PARTNER_KEY || "";
    const callbackUrl = String(process.env.SHOPEE_WEBHOOK_CALLBACK_URL || "").trim();
    const rawBody = typeof req.rawBody === "string" ? req.rawBody : "";
    const authHeader = req.headers.authorization || "";

    // Fail closed: without both verification settings we cannot authenticate the
    // sender, so the push is rejected instead of being processed unsigned.
    if (!partnerKey || !callbackUrl) {
      console.error(
        "[webhook] Rejected push: SHOPEE_WEBHOOK_PARTNER_KEY and SHOPEE_WEBHOOK_CALLBACK_URL must both be set to verify signatures"
      );
      res.status(503).send("");
      return;
    }

    // Checked after the config guard so a misconfigured webhook always answers 503,
    // even before the worker has created the database.
    const db = req.app.locals.webhookDb;
    if (!db) {
      console.error("[webhook] No database connection available");
      respond();
      return;
    }

    {
      const valid = verifySignature(callbackUrl, rawBody, authHeader, partnerKey);
      if (!valid) {
        console.warn("[webhook] Invalid Shopee signature", {
          authHeaderPreview: authHeader
            ? `${String(authHeader).slice(0, 16)}...`
            : null,
          bodyLength: rawBody.length
        });
        respond();
        return;
      }
    }

    const body = req.body;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      console.warn("[webhook] Empty or invalid body");
      respond();
      return;
    }

    const pushCode = Number(body.code);
    const shopeeShopId = body.shop_id;
    const data =
      body.data && typeof body.data === "object" && !Array.isArray(body.data)
        ? body.data
        : {};

    console.log("[webhook] Received Shopee push", {
      code: pushCode,
      shopId: shopeeShopId,
      ordersn: data.ordersn || data.order_sn || null,
      status: data.status || null
    });

    if (pushCode === PUSH_CODE_ORDER_STATUS) {
      const orderSn = data.ordersn || data.order_sn;
      const status = normalizeStatus(data.status);

      if (!orderSn) {
        console.warn("[webhook] order_status_push missing ordersn");
        respond();
        return;
      }

      if (status === "READY_TO_SHIP") {
        const shopConfigId = resolveShopConfigId(db, shopeeShopId);
        if (!shopConfigId) {
          console.warn(
            "[webhook] Could not resolve shop config ID for Shopee shop",
            { shopeeShopId }
          );
          respond();
          return;
        }

        const packageKey = data.package_number || orderSn;
        const jobs = dbApi.findJobsByOrderId(db, "shopee", shopConfigId, orderSn);
        for (const job of jobs) {
          if (job.state !== JOB_STATES.SKIPPED_PENDING_PAYMENT) {
            continue;
          }
          if (dbApi.recoverPendingPaymentJob(db, job.job_key)) {
            console.log("[webhook] Recovered SKIPPED_PENDING_PAYMENT job from webhook", {
              jobKey: job.job_key,
              orderSn
            });
          }
        }

        dbApi.upsertDiscoveredJob(db, {
          platform: "shopee",
          shopId: shopConfigId,
          orderId: orderSn,
          packageKey,
          marketplaceStatusBefore: status,
          buyerName: null,
          courier: null,
          trackingNumber: null
        });

        console.log("[webhook] Upserted job from order_status_push", {
          shopConfigId,
          orderSn,
          packageKey
        });

        writeTriggerFile();

        respond();
        return;
      }

      if (ORDER_STATUS_SKIP_STATUSES.has(status)) {
        const shopConfigId = resolveShopConfigId(db, shopeeShopId);
        if (!shopConfigId) {
          console.warn(
            "[webhook] Could not resolve shop config ID for Shopee shop",
            { shopeeShopId }
          );
          respond();
          return;
        }

        const jobs = dbApi.findJobsByOrderId(db, "shopee", shopConfigId, orderSn);
        const skipState = mapShopeeStatusToSkipState(status);
        let skippedJobs = 0;
        let ignoredJobs = 0;
        for (const job of jobs) {
          if (!SKIPPABLE_JOB_STATES.has(job.state)) {
            ignoredJobs += 1;
            continue;
          }
          dbApi.markJobSkipped(
            db,
            job.job_key,
            `Shopee status changed to ${status} before processing`,
            skipState
          );
          skippedJobs += 1;
        }

        console.log("[webhook] Processed terminal order_status_push", {
          shopConfigId,
          orderSn,
          status,
          matchedJobs: jobs.length,
          skippedJobs,
          ignoredJobs
        });

        respond();
        return;
      }

      // Courier pickup failed after ship_order (common for Instant Delivery). The worker
      // already considers the job finished, so a human must re-arrange it in Seller Centre.
      if (status === ORDER_STATUS_RETRY_SHIP) {
        const shopConfigId = resolveShopConfigId(db, shopeeShopId);
        if (!shopConfigId) {
          console.warn(
            "[webhook] Could not resolve shop config ID for Shopee shop",
            { shopeeShopId }
          );
          respond();
          return;
        }

        const job = dbApi.findJobsByOrderId(db, "shopee", shopConfigId, orderSn)[0] || null;
        const alert = {
          shopId: shopConfigId,
          orderId: String(orderSn),
          orderStatus: status,
          courier: job?.courier || null,
          trackingNumber: job?.tracking_number || null,
          jobKey: job?.job_key || null,
          jobState: job?.state || null,
          jobUpdatedAt: job?.updated_at || null
        };
        console.warn("[webhook] Shopee order needs shipment re-arranged (RETRY_SHIP)", alert);
        respond();

        const notify = req.app.locals.retryShipNotifier || sendRetryShipAlertEmail;
        Promise.resolve()
          .then(() => notify([alert]))
          .catch((notifyError) => {
            console.error("[webhook] Failed to send RETRY_SHIP alert", {
              orderSn,
              error: String(notifyError.message || notifyError)
            });
          });
        return;
      }

      console.log("[webhook] Ignoring order_status_push with status", {
        status,
        orderSn
      });
      respond();
      return;
    }

    if (pushCode === PUSH_CODE_ORDER_TRACKING) {
      const orderSn = data.ordersn || data.order_sn;
      const trackingNo = data.tracking_no || data.tracking_number;

      if (!orderSn || !trackingNo) {
        console.log("[webhook] order_trackingno_push missing ordersn or tracking_no", {
          orderSn: orderSn || null,
          trackingNo: trackingNo || null
        });
        respond();
        return;
      }

      const shopConfigId = resolveShopConfigId(db, shopeeShopId);
      if (!shopConfigId) {
        console.warn("[webhook] Could not resolve shop config ID for tracking push", {
          shopeeShopId
        });
        respond();
        return;
      }

      const possibleJobKeys = [];
      if (data.package_number) {
        possibleJobKeys.push(`shopee:${shopConfigId}:${data.package_number}`);
      }
      possibleJobKeys.push(`shopee:${shopConfigId}:${orderSn}`);

      let updated = false;
      for (const jobKey of possibleJobKeys) {
        try {
          const job = db
            .prepare(
              "SELECT job_key, state, tracking_number FROM shipment_jobs WHERE job_key = ?"
            )
            .get(jobKey);
          if (!job) {
            continue;
          }

          const ts = nowIso();
          db.prepare(
            "UPDATE shipment_jobs SET tracking_number = ?, updated_at = ? WHERE job_key = ?"
          ).run(trackingNo, ts, jobKey);
          console.log("[webhook] Updated tracking number from order_trackingno_push", {
            jobKey,
            trackingNo,
            previousTrackingNumber: job.tracking_number || null
          });
          updated = true;
          break;
        } catch (dbError) {
          console.warn("[webhook] Failed to update tracking number", {
            jobKey,
            error: String(dbError.message || dbError)
          });
        }
      }

      if (!updated) {
        console.log("[webhook] No matching job found for tracking push, storing for later discovery", {
          shopConfigId,
          orderSn,
          trackingNo
        });
      }

      writeTriggerFile();

      respond();
      return;
    }

    if (pushCode === PUSH_CODE_SHIPPING_DOCUMENT_STATUS) {
      const orderSn = data.ordersn || data.order_sn || null;
      const packageNumber = data.package_number || null;
      const status = normalizeStatus(data.status);

      if (!orderSn && !packageNumber) {
        console.log("[webhook] shipping_document_status_push missing order_sn and package_number", {
          status
        });
        respond();
        return;
      }

      const shopConfigId = resolveShopConfigId(db, shopeeShopId);
      if (!shopConfigId) {
        console.warn("[webhook] Could not resolve shop config ID for shipping document push", {
          shopeeShopId
        });
        respond();
        return;
      }

      const possibleJobKeys = [];
      if (packageNumber) {
        possibleJobKeys.push(`shopee:${shopConfigId}:${packageNumber}`);
      }
      if (orderSn) {
        possibleJobKeys.push(`shopee:${shopConfigId}:${orderSn}`);
      }

      let matchedJob = null;
      for (const jobKey of possibleJobKeys) {
        matchedJob = db
          .prepare(
            "SELECT job_key, state, shipping_document_ready_at FROM shipment_jobs WHERE job_key = ?"
          )
          .get(jobKey);
        if (matchedJob) {
          break;
        }
      }

      if (!matchedJob) {
        console.log("[webhook] No matching job found for shipping_document_status_push", {
          shopConfigId,
          orderSn,
          packageNumber,
          status
        });
        respond();
        return;
      }

      if (status === "READY") {
        const ts = nowIso();
        db.prepare(
          "UPDATE shipment_jobs SET shipping_document_ready_at = ?, updated_at = ? WHERE job_key = ?"
        ).run(ts, ts, matchedJob.job_key);
        console.log("[webhook] Marked shipping document ready from push", {
          jobKey: matchedJob.job_key,
          orderSn,
          packageNumber,
          status
        });
        writeTriggerFile();
        respond();
        return;
      }

      if (status === "FAILED") {
        console.log(
          "[webhook] shipping_document_status_push reported FAILED; leaving job for normal poll failure handling",
          {
            jobKey: matchedJob.job_key,
            orderSn,
            packageNumber,
            status
          }
        );
        respond();
        return;
      }

      console.log("[webhook] Ignoring shipping_document_status_push with status", {
        jobKey: matchedJob.job_key,
        orderSn,
        packageNumber,
        status
      });
      respond();
      return;
    }

    console.log("[webhook] Ignoring push code", { code: pushCode });
  } catch (error) {
    console.error("[webhook] Error processing push", {
      error: String((error && error.message) || error)
    });
  }

  respond();
});

module.exports = router;
