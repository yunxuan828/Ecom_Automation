const crypto = require("node:crypto");

const dbApi = require("../db");
const { sendShopeePartnerKeyExpiryReminderEmail } = require("../notifications");
const { nowIso } = require("../utils/time");

// Shopee Live API Partner Key lifetime (Open Platform announcements 871 and 1180): a key is
// valid for 180 natural days from its effective (reset) time and expires at 23:59 UTC+08:00.
// Once expired Shopee blocks every call and never issues a replacement on its own.
const PARTNER_KEY_VALIDITY_DAYS = 180;
const PARTNER_KEY_REMINDER_DAYS = 7;
const PARTNER_KEY_DASHBOARD_WARN_DAYS = 30;
const EXPIRY_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

function toUtc8DateParts(date) {
  const shifted = new Date(new Date(date).getTime() + EXPIRY_OFFSET_MS);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth(),
    day: shifted.getUTCDate()
  };
}

function toUtc8DateId(date) {
  const { year, month, day } = toUtc8DateParts(date);
  return `${year}-${String(month + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function utc8EndOfDayIso(year, month, day) {
  return new Date(Date.UTC(year, month, day, 23, 59) - EXPIRY_OFFSET_MS).toISOString();
}

function formatUtc8DateTime(iso) {
  const shifted = new Date(new Date(iso).getTime() + EXPIRY_OFFSET_MS);
  const hh = String(shifted.getUTCHours()).padStart(2, "0");
  const mm = String(shifted.getUTCMinutes()).padStart(2, "0");
  return `${toUtc8DateId(iso)} ${hh}:${mm} (UTC+08:00)`;
}

function estimateShopeePartnerKeyExpiry(effectiveAt) {
  const { year, month, day } = toUtc8DateParts(effectiveAt);
  return utc8EndOfDayIso(year, month, day + PARTNER_KEY_VALIDITY_DAYS);
}

// Console shows "Live API Partner Key Expire Time" as a date at 23:59 UTC+08:00; operators enter the date.
function parseConsoleExpiryDate(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || "").trim());
  if (!match) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]) - 1;
  const day = Number(match[3]);
  const check = new Date(Date.UTC(year, month, day));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month || check.getUTCDate() !== day) {
    return null;
  }
  return utc8EndOfDayIso(year, month, day);
}

// Identifies which key an expiry belongs to without storing the key twice.
function fingerprintPartnerKey(partnerKey) {
  const normalized = String(partnerKey || "").trim();
  if (!normalized || normalized.startsWith("__")) {
    return null;
  }
  return crypto.createHash("sha256").update(normalized).digest("hex").slice(0, 16);
}

function calendarDaysUntil(expiresAt, now = new Date()) {
  const target = toUtc8DateParts(expiresAt);
  const today = toUtc8DateParts(now);
  return Math.round(
    (Date.UTC(target.year, target.month, target.day) - Date.UTC(today.year, today.month, today.day)) / DAY_MS
  );
}

function describeShopeePartnerKeyExpiry(record, now = new Date()) {
  if (!record || !record.expiresAt) {
    return {
      status: "unknown",
      expiresAt: null,
      expiresAtDisplay: null,
      daysLeft: null,
      source: null,
      recordedAt: null
    };
  }
  const msLeft = new Date(record.expiresAt).getTime() - new Date(now).getTime();
  const daysLeft = calendarDaysUntil(record.expiresAt, now);
  let status = "ok";
  if (msLeft <= 0) {
    status = "expired";
  } else if (daysLeft <= PARTNER_KEY_REMINDER_DAYS) {
    status = "critical";
  } else if (daysLeft <= PARTNER_KEY_DASHBOARD_WARN_DAYS) {
    status = "warning";
  }
  return {
    status,
    expiresAt: record.expiresAt,
    expiresAtDisplay: formatUtc8DateTime(record.expiresAt),
    daysLeft,
    source: record.source || "estimated",
    recordedAt: record.recordedAt || null
  };
}

// Records an estimated expiry the first time a partner key is seen (dashboard save or worker
// cycle). Re-saving the same key leaves the date alone, so updating another shop later with
// the same key never pushes the expiry out.
function observeShopeePartnerKey(db, { partnerId, partnerKey, observedAt = new Date() }) {
  const normalizedPartnerId = String(partnerId || "").trim();
  const keyFingerprint = fingerprintPartnerKey(partnerKey);
  if (!normalizedPartnerId || !keyFingerprint) {
    return { changed: false, record: null };
  }
  const existing = dbApi.getShopeePartnerKeyExpiry(db, normalizedPartnerId);
  if (existing && existing.keyFingerprint === keyFingerprint) {
    return { changed: false, record: existing };
  }
  const record = {
    keyFingerprint,
    expiresAt: estimateShopeePartnerKeyExpiry(observedAt),
    source: "estimated",
    recordedAt: nowIso(),
    lastReminderOn: null
  };
  dbApi.saveShopeePartnerKeyExpiry(db, normalizedPartnerId, record);
  return { changed: true, record, previous: existing };
}

function confirmShopeePartnerKeyExpiry(db, { partnerId, expiresOn, partnerKey }) {
  const normalizedPartnerId = String(partnerId || "").trim();
  const expiresAt = parseConsoleExpiryDate(expiresOn);
  if (!normalizedPartnerId) {
    throw new Error("partnerId is required");
  }
  if (!expiresAt) {
    throw new Error("expiresOn must be a real date in YYYY-MM-DD format");
  }
  const existing = dbApi.getShopeePartnerKeyExpiry(db, normalizedPartnerId);
  const record = {
    keyFingerprint: fingerprintPartnerKey(partnerKey) || (existing && existing.keyFingerprint) || null,
    expiresAt,
    source: "console",
    recordedAt: nowIso(),
    lastReminderOn: existing && existing.expiresAt === expiresAt ? existing.lastReminderOn || null : null
  };
  dbApi.saveShopeePartnerKeyExpiry(db, normalizedPartnerId, record);
  return record;
}

function groupEnabledShopeeShopsByPartnerId(shops) {
  const groups = new Map();
  for (const shop of shops || []) {
    if (!shop || shop.platform !== "shopee" || !shop.enabled) {
      continue;
    }
    const partnerId = String(shop.partnerId || "").trim();
    if (!partnerId) {
      continue;
    }
    if (!groups.has(partnerId)) {
      groups.set(partnerId, []);
    }
    groups.get(partnerId).push(shop);
  }
  return groups;
}

// Runs once per cycle: keeps the expiry record in step with the configured key and mails a
// reminder once per UTC+08:00 day from PARTNER_KEY_REMINDER_DAYS before expiry. Never throws.
async function checkShopeePartnerKeyExpiry({
  db,
  config,
  logger,
  shops,
  now = new Date(),
  sendReminderImpl = sendShopeePartnerKeyExpiryReminderEmail
}) {
  const reminders = [];
  for (const [partnerId, groupShops] of groupEnabledShopeeShopsByPartnerId(shops)) {
    const shopIds = groupShops.map((shop) => String(shop.id));
    try {
      const fingerprints = new Set(groupShops.map((shop) => fingerprintPartnerKey(shop.partnerKey)).filter(Boolean));
      if (fingerprints.size !== 1) {
        logger.warn("Enabled Shopee shops sharing a partner_id do not share one partner key; skipping expiry check", {
          partnerId,
          shopIds
        });
        continue;
      }
      const { changed, record } = observeShopeePartnerKey(db, {
        partnerId,
        partnerKey: groupShops[0].partnerKey,
        observedAt: now
      });
      if (changed) {
        logger.warn("Recorded estimated Shopee partner key expiry; confirm it against Open Platform Console", {
          partnerId,
          expiresAt: record.expiresAt
        });
      }

      const status = describeShopeePartnerKeyExpiry(record, now);
      if (status.status !== "critical") {
        continue;
      }
      const today = toUtc8DateId(now);
      if (record.lastReminderOn === today) {
        continue;
      }

      const reminder = {
        partnerId,
        shopIds,
        expiresAt: status.expiresAt,
        expiresAtDisplay: status.expiresAtDisplay,
        daysLeft: status.daysLeft,
        source: status.source
      };
      const result = await sendReminderImpl(config, logger, { reminder });
      if (result && result.sent) {
        dbApi.saveShopeePartnerKeyExpiry(db, partnerId, { ...record, lastReminderOn: today });
      }
      reminders.push({ ...reminder, sent: Boolean(result && result.sent) });
    } catch (error) {
      logger.error("Shopee partner key expiry check failed", {
        partnerId,
        shopIds,
        error: String(error.message || error)
      });
    }
  }
  return reminders;
}

module.exports = {
  PARTNER_KEY_VALIDITY_DAYS,
  PARTNER_KEY_REMINDER_DAYS,
  PARTNER_KEY_DASHBOARD_WARN_DAYS,
  estimateShopeePartnerKeyExpiry,
  parseConsoleExpiryDate,
  fingerprintPartnerKey,
  calendarDaysUntil,
  formatUtc8DateTime,
  toUtc8DateId,
  describeShopeePartnerKeyExpiry,
  observeShopeePartnerKey,
  confirmShopeePartnerKeyExpiry,
  checkShopeePartnerKeyExpiry
};
