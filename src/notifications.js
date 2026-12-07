const nodemailer = require("nodemailer");

const { httpJson } = require("./utils/http");

// The webhook URL can carry a secret path or query token, so logs only get its hostname.
function describeWebhookTarget(url) {
  try {
    return new URL(url).hostname || "n8n-webhook";
  } catch {
    return "n8n-webhook";
  }
}

function redactUrl(text, url) {
  let result = String(text).split(url).join("[webhook-url]");
  try {
    const parsed = new URL(url);
    for (const part of [parsed.href, `${parsed.pathname}${parsed.search}`]) {
      if (part.length > 1) {
        result = result.split(part).join("[webhook-url]");
      }
    }
  } catch {
    // Not a parseable URL; the literal replacement above is all we can do.
  }
  return result;
}

async function sendRunSummary(config, logger, summary) {
  const url = config.n8n.notifyWebhookUrl;
  if (!url) {
    return;
  }

  const headers = {};
  if (config.n8n.notifyWebhookToken) {
    headers.Authorization = `Bearer ${config.n8n.notifyWebhookToken}`;
  }

  try {
    await httpJson(url, {
      method: "POST",
      headers,
      body: JSON.stringify(summary)
    });
    logger.info("Sent n8n summary notification", { host: describeWebhookTarget(url) });
  } catch (error) {
    logger.error("Failed to send n8n summary notification", {
      host: describeWebhookTarget(url),
      error: redactUrl(error.message || error, url)
    });
  }
}

function buildSmtpTransportConfig(smtp) {
  const transport = {
    host: smtp.host,
    port: Number(smtp.port || 587),
    secure: Boolean(smtp.secure)
  };
  if (smtp.user || smtp.pass) {
    transport.auth = {
      user: smtp.user || "",
      pass: smtp.pass || ""
    };
  }
  return transport;
}

function isReauthEmailConfigured(config) {
  const smtp = config.smtp || {};
  return Boolean(
    smtp.host &&
      smtp.from &&
      Array.isArray(smtp.reauthRecipients) &&
      smtp.reauthRecipients.length
  );
}

function toIsoFromEpochSeconds(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return "unknown";
  }
  return new Date(parsed * 1000).toISOString();
}

async function sendLazadaReauthEmail(
  config,
  logger,
  { shopId, shopName, reauthUrl, refreshExpiryEpochSec, warningDays }
) {
  if (!isReauthEmailConfigured(config)) {
    logger.warn("SMTP reauth email is not fully configured; skipping Lazada reauth alert", {
      shopId
    });
    return {
      sent: false,
      reason: "not_configured"
    };
  }
  if (!reauthUrl) {
    throw new Error(`Missing reauth URL for shop ${shopId}`);
  }

  const smtp = config.smtp;
  const expiresAtIso = toIsoFromEpochSeconds(refreshExpiryEpochSec);
  const subjectPrefix = smtp.reauthSubjectPrefix || "[Shipping Worker]";
  const subject = `${subjectPrefix} Lazada reauth required (${shopId})`;
  const text = [
    `Shop: ${shopName || shopId}`,
    `Shop ID: ${shopId}`,
    "",
    `Lazada refresh token is within ${warningDays} day(s) of expiry.`,
    `Current refresh expiry (UTC): ${expiresAtIso}`,
    "",
    "Action required:",
    "- Open the URL below on the same laptop where the local auth helper is running.",
    "- Login to Lazada and approve access once.",
    "",
    reauthUrl
  ].join("\n");
  const html = [
    `<p><strong>Shop:</strong> ${shopName || shopId}</p>`,
    `<p><strong>Shop ID:</strong> ${shopId}</p>`,
    `<p>Lazada refresh token is within <strong>${warningDays}</strong> day(s) of expiry.</p>`,
    `<p><strong>Current refresh expiry (UTC):</strong> ${expiresAtIso}</p>`,
    "<p>Action required:</p>",
    "<ul>",
    "<li>Open the URL below on the same laptop where the local auth helper is running.</li>",
    "<li>Login to Lazada and approve access once.</li>",
    "</ul>",
    `<p><a href="${reauthUrl}">${reauthUrl}</a></p>`
  ].join("");

  const transporter = nodemailer.createTransport(buildSmtpTransportConfig(smtp));
  const info = await transporter.sendMail({
    from: smtp.from,
    to: smtp.reauthRecipients.join(", "),
    subject,
    text,
    html
  });
  logger.info("Sent Lazada reauth email", {
    shopId,
    recipients: smtp.reauthRecipients,
    messageId: info && info.messageId ? info.messageId : null
  });
  return {
    sent: true,
    messageId: info && info.messageId ? info.messageId : null
  };
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

async function sendCycleFailureEmail(
  config,
  logger,
  { scheduleSlot, timezone, attempts, error, cause, code, failedAt }
) {
  if (!isReauthEmailConfigured(config)) {
    logger.warn("SMTP reauth email is not fully configured; skipping worker cycle failure alert");
    return {
      sent: false,
      reason: "not_configured"
    };
  }

  const smtp = config.smtp;
  const subjectPrefix = smtp.reauthSubjectPrefix || "[Shipping Worker]";
  const subject = `${subjectPrefix} Worker cycle failed after ${attempts} attempt(s)`;
  const causeText = cause !== undefined && cause !== "" ? String(cause) : "(none)";
  const codeText = code !== undefined && code !== "" ? String(code) : "(none)";

  const text = [
    `Schedule slot: ${scheduleSlot}`,
    `Timezone: ${timezone}`,
    `Attempts: ${attempts}`,
    "",
    `Error: ${error}`,
    `Cause: ${causeText}`,
    `Code: ${codeText}`,
    "",
    `Failed at (UTC): ${failedAt}`,
    "",
    "Manual intervention may be needed. Run a single cycle by hand:",
    "  node src/index.js run --once",
    "",
    "See PM2 logs for full stack traces."
  ].join("\n");

  const html = [
    `<p><strong>Schedule slot:</strong> ${escapeHtml(scheduleSlot)}</p>`,
    `<p><strong>Timezone:</strong> ${escapeHtml(timezone)}</p>`,
    `<p><strong>Attempts:</strong> ${escapeHtml(attempts)}</p>`,
    `<p><strong>Error:</strong> ${escapeHtml(error)}</p>`,
    `<p><strong>Cause:</strong> ${escapeHtml(causeText)}</p>`,
    `<p><strong>Code:</strong> ${escapeHtml(codeText)}</p>`,
    `<p><strong>Failed at (UTC):</strong> ${escapeHtml(failedAt)}</p>`,
    "<p>Manual intervention may be needed. Run a single cycle by hand:</p>",
    "<pre>node src/index.js run --once</pre>",
    "<p>See PM2 logs for full stack traces.</p>"
  ].join("");

  const transporter = nodemailer.createTransport(buildSmtpTransportConfig(smtp));
  const info = await transporter.sendMail({
    from: smtp.from,
    to: smtp.reauthRecipients.join(", "),
    subject,
    text,
    html
  });
  logger.info("Sent worker cycle failure email", {
    recipients: smtp.reauthRecipients,
    messageId: info && info.messageId ? info.messageId : null
  });
  return {
    sent: true,
    messageId: info && info.messageId ? info.messageId : null
  };
}

function resolveRetryShipRecipients(smtp) {
  if (Array.isArray(smtp.retryShipRecipients) && smtp.retryShipRecipients.length) {
    return smtp.retryShipRecipients;
  }
  return Array.isArray(smtp.reauthRecipients) ? smtp.reauthRecipients : [];
}

// Shared "operator must act on these orders" table used by the marketplace alerts below.
function buildOrderActionEmail({ subject, intro, columns, orders, footer }) {
  const cell = (value) => (value === undefined || value === null || value === "" ? "-" : String(value));

  const text = [
    ...intro,
    "",
    ...orders.map((order) => `- ${columns.map(([label, read]) => `${label}: ${cell(read(order))}`).join(" | ")}`),
    "",
    footer
  ].join("\n");

  const html = [
    ...intro.map((line) => `<p>${escapeHtml(line)}</p>`),
    '<table border="1" cellpadding="4" cellspacing="0">',
    `<tr>${columns.map(([label]) => `<th>${escapeHtml(label)}</th>`).join("")}</tr>`,
    ...orders.map(
      (order) =>
        `<tr>${columns.map(([, read]) => `<td>${escapeHtml(cell(read(order)))}</td>`).join("")}</tr>`
    ),
    "</table>",
    `<p>${escapeHtml(footer)}</p>`
  ].join("");

  return { subject, text, html };
}

function buildShopeeRetryShipEmail({ orders, source, subjectPrefix = "[Shipping Worker]" }) {
  return buildOrderActionEmail({
    subject: `${subjectPrefix} Shopee RETRY_SHIP: ${orders.length} order(s) need shipment re-arranged`,
    intro: [
      "Shopee reports that the courier pickup failed for the order(s) below (status RETRY_SHIP).",
      "Please re-arrange shipment for each order in Shopee Seller Centre.",
      "The worker does NOT re-arrange these automatically."
    ],
    columns: [
      ["Shop", (order) => order.shopId],
      ["Order SN", (order) => order.orderId],
      ["Shopee status", (order) => order.orderStatus || "UNCONFIRMED"],
      ["Courier", (order) => order.courier],
      ["Tracking no.", (order) => order.trackingNumber],
      ["Worker job state", (order) => order.jobState],
      ["Job last updated (UTC)", (order) => order.jobUpdatedAt]
    ],
    orders,
    footer:
      source === "discovery"
        ? "This reminder repeats every processing window until each order is re-arranged."
        : "Sent immediately when Shopee pushed the RETRY_SHIP status."
  });
}

function buildLazadaRepackedEmail({ orders, subjectPrefix = "[Shipping Worker]" }) {
  return buildOrderActionEmail({
    subject: `${subjectPrefix} Lazada REPACKED: ${orders.length} order(s) need re-packing in Seller Center`,
    intro: [
      "Lazada reports that the order(s) below were set to 'repacked' in Seller Center.",
      "Please re-pack each order (Pack & Print) in Lazada Seller Center; the worker will print the AWB and set Ready To Ship in the next processing window.",
      "The worker does NOT re-pack these automatically."
    ],
    columns: [
      ["Shop", (order) => order.shopId],
      ["Order ID", (order) => order.orderId],
      ["Lazada status", (order) => order.orderStatus],
      ["Worker job state", (order) => order.jobState],
      ["Job last updated (UTC)", (order) => order.jobUpdatedAt]
    ],
    orders,
    footer: "This reminder repeats every processing window until each order is re-packed."
  });
}

// Sends to SMTP_RETRY_SHIP_TO (falling back to SMTP_REAUTH_TO); never throws on config gaps.
async function sendOrderActionEmail(config, logger, { orders, buildEmail, alertName, logMeta = {} }) {
  const smtp = config.smtp || {};
  const recipients = resolveRetryShipRecipients(smtp);
  if (!Array.isArray(orders) || orders.length === 0) {
    return { sent: false, reason: "no_orders" };
  }
  if (!smtp.host || !smtp.from || recipients.length === 0) {
    logger.warn(`SMTP is not fully configured; skipping ${alertName} alert`, {
      orderIds: orders.map((order) => order.orderId)
    });
    return { sent: false, reason: "not_configured" };
  }

  const { subject, text, html } = buildEmail({
    orders,
    subjectPrefix: smtp.reauthSubjectPrefix || "[Shipping Worker]"
  });
  const transporter = nodemailer.createTransport(buildSmtpTransportConfig(smtp));
  const info = await transporter.sendMail({
    from: smtp.from,
    to: recipients.join(", "),
    subject,
    text,
    html
  });
  logger.info(`Sent ${alertName} alert email`, {
    ...logMeta,
    recipients,
    orderIds: orders.map((order) => order.orderId),
    messageId: info && info.messageId ? info.messageId : null
  });
  return {
    sent: true,
    messageId: info && info.messageId ? info.messageId : null
  };
}

const PARTNER_KEY_ALERT_ERROR_MAX_LENGTH = 300;
const SHOPEE_PARTNER_KEY_ROTATION_STEPS = [
  '1. Console > App List > select the app > Edit > Reset next to "Live API Partner Key" > choose the old-key grace period > Submit.',
  "2. Fulfillment Hub > Shops: replace partnerKey on every Shopee shop. Save outside processing windows, because each save restarts the worker."
];

function buildShopeePartnerKeyExpiredEmail({ alerts, subjectPrefix = "[Shipping Worker]" }) {
  return buildOrderActionEmail({
    subject: `${subjectPrefix} Shopee Live API Partner Key expired: ${alerts.length} shop(s) not processing orders`,
    intro: [
      "Shopee rejects every API call from the worker with error_partner_key_expired.",
      "Until the key is replaced, the Shopee shop(s) below get no discovery, no ship_order and no AWBs.",
      "Action required (needs Shopee Open Platform Console access):",
      ...SHOPEE_PARTNER_KEY_ROTATION_STEPS,
      "3. Orders that failed during the outage are picked up again by the next processing window."
    ],
    columns: [
      ["Shop", (alert) => alert.shopId],
      ["Shop name", (alert) => alert.shopName],
      ["Partner ID", (alert) => alert.partnerId],
      ["Detected at (UTC)", (alert) => alert.detectedAt],
      ["Error", (alert) => String(alert.error || "").slice(0, PARTNER_KEY_ALERT_ERROR_MAX_LENGTH)]
    ],
    orders: alerts,
    footer: "This alert repeats every processing window until the key is replaced."
  });
}

// Goes to SMTP_REAUTH_TO, the same operator list as the worker cycle failure alert.
async function sendShopeePartnerKeyExpiredEmail(config, logger, { alerts }) {
  if (!Array.isArray(alerts) || alerts.length === 0) {
    return { sent: false, reason: "no_alerts" };
  }
  const shopIds = alerts.map((alert) => alert.shopId);
  if (!isReauthEmailConfigured(config)) {
    logger.warn("SMTP reauth email is not fully configured; skipping Shopee partner key expired alert", {
      shopIds
    });
    return { sent: false, reason: "not_configured" };
  }

  const smtp = config.smtp;
  const { subject, text, html } = buildShopeePartnerKeyExpiredEmail({
    alerts,
    subjectPrefix: smtp.reauthSubjectPrefix || "[Shipping Worker]"
  });
  const transporter = nodemailer.createTransport(buildSmtpTransportConfig(smtp));
  const info = await transporter.sendMail({
    from: smtp.from,
    to: smtp.reauthRecipients.join(", "),
    subject,
    text,
    html
  });
  logger.info("Sent Shopee partner key expired alert email", {
    shopIds,
    recipients: smtp.reauthRecipients,
    messageId: info && info.messageId ? info.messageId : null
  });
  return {
    sent: true,
    messageId: info && info.messageId ? info.messageId : null
  };
}

function buildShopeePartnerKeyExpiryReminderEmail({ reminder, subjectPrefix = "[Shipping Worker]" }) {
  const when = reminder.daysLeft <= 0 ? "today" : `in ${reminder.daysLeft} day(s)`;
  const sourceText =
    reminder.source === "console"
      ? "confirmed from Open Platform Console"
      : "estimated as the key change date + 180 days; confirm it under Fulfillment Hub > Shops";
  const lines = [
    `Shopee Live API Partner Key for partner ID ${reminder.partnerId} expires ${when}.`,
    `Expires at: ${reminder.expiresAtDisplay}`,
    `Expiry date source: ${sourceText}`,
    `Shops using this key: ${(reminder.shopIds || []).join(", ")}`,
    "",
    "Once it expires, Shopee blocks every API call: no discovery, no ship_order and no AWBs until the key is replaced.",
    "Rotate it before the expiry (needs Shopee Open Platform Console access):",
    ...SHOPEE_PARTNER_KEY_ROTATION_STEPS,
    "",
    "This reminder repeats once a day during processing windows until the key is rotated."
  ];
  return {
    subject: `${subjectPrefix} Shopee Live API Partner Key expires ${when} (${reminder.expiresAtDisplay})`,
    text: lines.join("\n"),
    html: lines.filter(Boolean).map((line) => `<p>${escapeHtml(line)}</p>`).join("")
  };
}

// Goes to SMTP_REAUTH_TO, like the expired alert: rotating the key needs Console access.
async function sendShopeePartnerKeyExpiryReminderEmail(config, logger, { reminder }) {
  if (!reminder) {
    return { sent: false, reason: "no_reminder" };
  }
  if (!isReauthEmailConfigured(config)) {
    logger.warn("SMTP reauth email is not fully configured; skipping Shopee partner key expiry reminder", {
      partnerId: reminder.partnerId
    });
    return { sent: false, reason: "not_configured" };
  }

  const smtp = config.smtp;
  const { subject, text, html } = buildShopeePartnerKeyExpiryReminderEmail({
    reminder,
    subjectPrefix: smtp.reauthSubjectPrefix || "[Shipping Worker]"
  });
  const transporter = nodemailer.createTransport(buildSmtpTransportConfig(smtp));
  const info = await transporter.sendMail({
    from: smtp.from,
    to: smtp.reauthRecipients.join(", "),
    subject,
    text,
    html
  });
  logger.info("Sent Shopee partner key expiry reminder email", {
    partnerId: reminder.partnerId,
    daysLeft: reminder.daysLeft,
    recipients: smtp.reauthRecipients,
    messageId: info && info.messageId ? info.messageId : null
  });
  return {
    sent: true,
    messageId: info && info.messageId ? info.messageId : null
  };
}

async function sendShopeeRetryShipEmail(config, logger, { orders, source }) {
  return sendOrderActionEmail(config, logger, {
    orders,
    alertName: "Shopee RETRY_SHIP",
    logMeta: { source },
    buildEmail: ({ orders: rows, subjectPrefix }) =>
      buildShopeeRetryShipEmail({ orders: rows, source, subjectPrefix })
  });
}

async function sendLazadaRepackedEmail(config, logger, { orders }) {
  return sendOrderActionEmail(config, logger, {
    orders,
    alertName: "Lazada repacked",
    buildEmail: buildLazadaRepackedEmail
  });
}

module.exports = {
  sendRunSummary,
  sendLazadaReauthEmail,
  sendCycleFailureEmail,
  buildShopeeRetryShipEmail,
  sendShopeeRetryShipEmail,
  buildLazadaRepackedEmail,
  sendLazadaRepackedEmail,
  buildShopeePartnerKeyExpiredEmail,
  sendShopeePartnerKeyExpiredEmail,
  buildShopeePartnerKeyExpiryReminderEmail,
  sendShopeePartnerKeyExpiryReminderEmail
};
