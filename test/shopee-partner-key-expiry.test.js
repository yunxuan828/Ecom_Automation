const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const express = require("express");
const nodemailer = require("nodemailer");

const apiRoutes = require("../src/dashboard/routes/api");
const {
  openDatabase,
  upsertShops,
  getShopeePartnerKeyExpiry,
  saveShopeePartnerKeyExpiry
} = require("../src/db");
const {
  estimateShopeePartnerKeyExpiry,
  parseConsoleExpiryDate,
  fingerprintPartnerKey,
  calendarDaysUntil,
  describeShopeePartnerKeyExpiry,
  observeShopeePartnerKey,
  confirmShopeePartnerKeyExpiry,
  checkShopeePartnerKeyExpiry
} = require("../src/platforms/shopeePartnerKey");
const {
  buildShopeePartnerKeyExpiryReminderEmail,
  sendShopeePartnerKeyExpiryReminderEmail
} = require("../src/notifications");

const DAY_MS = 24 * 60 * 60 * 1000;
const CURRENT_KEY_EXPIRY = "2027-03-24T15:59:00.000Z"; // 2027-03-24 23:59 UTC+08:00

function createRecordingLogger() {
  const entries = [];
  const record = (level) => (message, meta) => entries.push({ level, message, meta });
  return { entries, info: record("info"), warn: record("warn"), error: record("error") };
}

function withTempDb(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shipping-worker-partner-key-expiry-"));
  const db = openDatabase(path.join(dir, "test.db"), createRecordingLogger());
  return Promise.resolve()
    .then(() => fn(db))
    .finally(() => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

function shopeeShop(id, { partnerKey = "current-key", enabled = true, partnerId = "2000001" } = {}) {
  return { id, platform: "shopee", shopName: id, enabled, partnerId, partnerKey };
}

test("expiry follows Shopee's 180-day rule and ends at 23:59 UTC+08:00", () => {
  // Example from Shopee announcement 871: effective 12/03/24 18:15 (UTC+08:00) -> 08/09/24 23:59.
  assert.equal(estimateShopeePartnerKeyExpiry("2024-03-12T10:15:00.000Z"), "2024-09-08T15:59:00.000Z");
  // Key reset on 2026-09-25 09:23 MYT.
  assert.equal(estimateShopeePartnerKeyExpiry("2026-09-25T01:23:00.000Z"), CURRENT_KEY_EXPIRY);
  // 00:30 MYT is already the next calendar day in UTC+08:00.
  assert.equal(estimateShopeePartnerKeyExpiry("2026-09-24T16:30:00.000Z"), CURRENT_KEY_EXPIRY);
  // The expired key (2026-09-24 23:59) was effective on 2026-03-28.
  assert.equal(estimateShopeePartnerKeyExpiry("2026-03-28T02:00:00.000Z"), "2026-09-24T15:59:00.000Z");
});

test("Console dates parse to 23:59 UTC+08:00 and bad input is rejected", () => {
  assert.equal(parseConsoleExpiryDate("2027-03-24"), CURRENT_KEY_EXPIRY);
  assert.equal(parseConsoleExpiryDate(" 2027-03-24 "), CURRENT_KEY_EXPIRY);
  assert.equal(parseConsoleExpiryDate("2027-02-30"), null);
  assert.equal(parseConsoleExpiryDate("24/03/27"), null);
  assert.equal(parseConsoleExpiryDate(""), null);
  assert.equal(parseConsoleExpiryDate(null), null);
});

test("fingerprints identify a key without exposing it", () => {
  const fingerprint = fingerprintPartnerKey("shpk-secret");
  assert.equal(fingerprint.length, 16);
  assert.equal(fingerprintPartnerKey(" shpk-secret "), fingerprint);
  assert.notEqual(fingerprintPartnerKey("shpk-other"), fingerprint);
  assert.equal(fingerprint.includes("shpk"), false);
  assert.equal(fingerprintPartnerKey(""), null);
  assert.equal(fingerprintPartnerKey("__PLACEHOLDER__"), null);
});

test("status counts UTC+08:00 calendar days: warning from 30, critical from 7, then expired", () => {
  const record = { expiresAt: CURRENT_KEY_EXPIRY, source: "estimated" };
  const at = (iso) => describeShopeePartnerKeyExpiry(record, new Date(iso));

  assert.equal(at("2027-02-21T02:00:00.000Z").status, "ok");
  assert.deepEqual(
    [at("2027-02-22T02:00:00.000Z").status, at("2027-02-22T02:00:00.000Z").daysLeft],
    ["warning", 30]
  );
  assert.equal(at("2027-03-16T15:58:00.000Z").daysLeft, 8); // 23:58 MYT on 16 Mar
  assert.equal(at("2027-03-16T15:58:00.000Z").status, "warning");
  assert.deepEqual(
    [at("2027-03-16T16:01:00.000Z").status, at("2027-03-16T16:01:00.000Z").daysLeft],
    ["critical", 7]
  );
  assert.deepEqual(
    [at("2027-03-24T15:00:00.000Z").status, at("2027-03-24T15:00:00.000Z").daysLeft],
    ["critical", 0]
  );
  assert.equal(at("2027-03-24T16:00:00.000Z").status, "expired");
  assert.equal(at("2027-03-24T16:00:00.000Z").expiresAtDisplay, "2027-03-24 23:59 (UTC+08:00)");
  assert.equal(describeShopeePartnerKeyExpiry(null).status, "unknown");
  assert.equal(calendarDaysUntil(CURRENT_KEY_EXPIRY, new Date("2027-03-17T02:00:00.000Z")), 7);
});

test("observing a key records an estimate once and re-estimates only for a different key", () =>
  withTempDb((db) => {
    const first = observeShopeePartnerKey(db, {
      partnerId: "2000001",
      partnerKey: "current-key",
      observedAt: new Date("2026-09-25T01:23:00.000Z")
    });
    assert.equal(first.changed, true);
    assert.equal(first.record.expiresAt, CURRENT_KEY_EXPIRY);
    assert.equal(first.record.source, "estimated");

    const same = observeShopeePartnerKey(db, {
      partnerId: "2000001",
      partnerKey: "current-key",
      observedAt: new Date("2026-10-09T01:00:00.000Z")
    });
    assert.equal(same.changed, false);
    assert.equal(getShopeePartnerKeyExpiry(db, "2000001").expiresAt, CURRENT_KEY_EXPIRY);

    const rotated = observeShopeePartnerKey(db, {
      partnerId: "2000001",
      partnerKey: "next-key",
      observedAt: new Date("2027-03-20T02:00:00.000Z")
    });
    assert.equal(rotated.changed, true);
    assert.equal(rotated.record.expiresAt, "2027-09-16T15:59:00.000Z");
    assert.equal(rotated.previous.expiresAt, CURRENT_KEY_EXPIRY);

    assert.deepEqual(observeShopeePartnerKey(db, { partnerId: "", partnerKey: "k" }), {
      changed: false,
      record: null
    });
    assert.deepEqual(observeShopeePartnerKey(db, { partnerId: "1", partnerKey: "" }), {
      changed: false,
      record: null
    });
  }));

test("confirming the Console date overrides the estimate and keeps same-day reminder state", () =>
  withTempDb((db) => {
    saveShopeePartnerKeyExpiry(db, "2000001", {
      keyFingerprint: fingerprintPartnerKey("current-key"),
      expiresAt: CURRENT_KEY_EXPIRY,
      source: "estimated",
      lastReminderOn: "2027-03-17"
    });

    const same = confirmShopeePartnerKeyExpiry(db, {
      partnerId: "2000001",
      expiresOn: "2027-03-24",
      partnerKey: "current-key"
    });
    assert.equal(same.source, "console");
    assert.equal(same.lastReminderOn, "2027-03-17");
    assert.equal(same.keyFingerprint, fingerprintPartnerKey("current-key"));

    const moved = confirmShopeePartnerKeyExpiry(db, {
      partnerId: "2000001",
      expiresOn: "2027-03-23",
      partnerKey: "current-key"
    });
    assert.equal(moved.expiresAt, "2027-03-23T15:59:00.000Z");
    assert.equal(moved.lastReminderOn, null);

    assert.throws(
      () => confirmShopeePartnerKeyExpiry(db, { partnerId: "2000001", expiresOn: "2027-13-01" }),
      /YYYY-MM-DD/
    );
  }));

test("worker check records the estimate, then reminds once per day in the last 7 days", () =>
  withTempDb(async (db) => {
    const logger = createRecordingLogger();
    const shops = [
      shopeeShop("sp_demo_a"),
      shopeeShop("sp_demo_e"),
      shopeeShop("sp_demo_c", { partnerKey: "old-key", enabled: false }),
      { id: "DemoShopA", platform: "lazada", enabled: true }
    ];
    const sent = [];
    let replies = [];
    const sendReminderImpl = async (config, _logger, payload) => {
      sent.push(payload.reminder);
      return replies.shift() || { sent: true };
    };
    const check = (iso) =>
      checkShopeePartnerKeyExpiry({ db, config: {}, logger, shops, now: new Date(iso), sendReminderImpl });

    assert.deepEqual(await check("2026-09-25T06:00:00.000Z"), []);
    assert.equal(getShopeePartnerKeyExpiry(db, "2000001").expiresAt, CURRENT_KEY_EXPIRY);
    assert.equal(
      logger.entries.filter((entry) => entry.message.startsWith("Recorded estimated Shopee partner key expiry")).length,
      1
    );

    await check("2027-03-16T06:00:00.000Z"); // 8 days left: too early
    assert.equal(sent.length, 0);

    const reminders = await check("2027-03-17T01:00:00.000Z");
    assert.deepEqual(sent, [
      {
        partnerId: "2000001",
        shopIds: ["sp_demo_a", "sp_demo_e"],
        expiresAt: CURRENT_KEY_EXPIRY,
        expiresAtDisplay: "2027-03-24 23:59 (UTC+08:00)",
        daysLeft: 7,
        source: "estimated"
      }
    ]);
    assert.equal(reminders[0].sent, true);
    assert.equal(getShopeePartnerKeyExpiry(db, "2000001").lastReminderOn, "2027-03-17");

    await check("2027-03-17T06:00:00.000Z"); // same UTC+08:00 day
    assert.equal(sent.length, 1);

    replies = [{ sent: false, reason: "not_configured" }];
    await check("2027-03-18T01:00:00.000Z");
    assert.equal(sent.length, 2);
    assert.equal(getShopeePartnerKeyExpiry(db, "2000001").lastReminderOn, "2027-03-17");
    await check("2027-03-18T06:00:00.000Z"); // not marked, so it retries
    assert.equal(sent.length, 3);
    assert.equal(sent[2].daysLeft, 6);

    await check("2027-03-24T16:00:00.000Z"); // expired: the error alert takes over
    assert.equal(sent.length, 3);
  }));

test("worker check skips mismatched keys and never throws when sending fails", () =>
  withTempDb(async (db) => {
    const logger = createRecordingLogger();
    await checkShopeePartnerKeyExpiry({
      db,
      config: {},
      logger,
      shops: [shopeeShop("sp_demo_a"), shopeeShop("sp_demo_e", { partnerKey: "other-key" })],
      now: new Date("2027-03-17T01:00:00.000Z"),
      sendReminderImpl: async () => assert.fail("must not send")
    });
    assert.equal(getShopeePartnerKeyExpiry(db, "2000001"), null);
    assert.equal(logger.entries[0].level, "warn");
    assert.match(logger.entries[0].message, /do not share one partner key/);

    saveShopeePartnerKeyExpiry(db, "2000001", {
      keyFingerprint: fingerprintPartnerKey("current-key"),
      expiresAt: CURRENT_KEY_EXPIRY,
      source: "console",
      lastReminderOn: null
    });
    const reminders = await checkShopeePartnerKeyExpiry({
      db,
      config: {},
      logger,
      shops: [shopeeShop("sp_demo_a")],
      now: new Date("2027-03-17T01:00:00.000Z"),
      sendReminderImpl: async () => {
        throw new Error("SMTP down");
      }
    });
    assert.deepEqual(reminders, []);
    assert.equal(getShopeePartnerKeyExpiry(db, "2000001").lastReminderOn, null);
    const errorEntry = logger.entries.find((entry) => entry.level === "error");
    assert.equal(errorEntry.message, "Shopee partner key expiry check failed");
    assert.equal(errorEntry.meta.error, "SMTP down");
  }));

test("reminder email names the date, source and rotation steps and goes to SMTP_REAUTH_TO", async () => {
  const reminder = {
    partnerId: "2000001",
    shopIds: ["sp_demo_a", "sp_<demoshope>"],
    expiresAt: CURRENT_KEY_EXPIRY,
    expiresAtDisplay: "2027-03-24 23:59 (UTC+08:00)",
    daysLeft: 7,
    source: "estimated"
  };
  const email = buildShopeePartnerKeyExpiryReminderEmail({ reminder, subjectPrefix: "[SW]" });
  assert.equal(
    email.subject,
    "[SW] Shopee Live API Partner Key expires in 7 day(s) (2027-03-24 23:59 (UTC+08:00))"
  );
  assert.match(email.text, /estimated as the key change date \+ 180 days/);
  assert.match(email.text, /Reset next to "Live API Partner Key"/);
  assert.match(email.text, /Shops using this key: sp_demo_a, sp_<demoshope>/);
  assert.match(email.html, /sp_&lt;demoshope&gt;/);
  assert.doesNotMatch(email.html, /sp_<demoshope>/);

  const today = buildShopeePartnerKeyExpiryReminderEmail({
    reminder: { ...reminder, daysLeft: 0, source: "console" }
  });
  assert.match(today.subject, /^\[Shipping Worker\] Shopee Live API Partner Key expires today/);
  assert.match(today.text, /confirmed from Open Platform Console/);

  const originalCreateTransport = nodemailer.createTransport;
  const sentMessages = [];
  nodemailer.createTransport = () => ({
    async sendMail(message) {
      sentMessages.push(message);
      return { messageId: "stub-message-id" };
    }
  });
  try {
    const silent = { info() {}, warn() {}, error() {} };
    const smtp = {
      host: "smtp.example.com",
      from: "worker@example.com",
      reauthRecipients: ["it@example.com"],
      retryShipRecipients: ["marketing@example.com"]
    };
    assert.deepEqual(await sendShopeePartnerKeyExpiryReminderEmail({ smtp }, silent, { reminder }), {
      sent: true,
      messageId: "stub-message-id"
    });
    assert.equal(sentMessages[0].to, "it@example.com");
    assert.deepEqual(
      await sendShopeePartnerKeyExpiryReminderEmail({ smtp: { ...smtp, host: "" } }, silent, { reminder }),
      { sent: false, reason: "not_configured" }
    );
    assert.equal(sentMessages.length, 1);
  } finally {
    nodemailer.createTransport = originalCreateTransport;
  }
});

function createDashboardApp(db) {
  const app = express();
  app.use(express.json());
  app.locals.db = db;
  app.locals.webhookDb = db;
  app.use("/", apiRoutes);
  return app;
}

async function requestJson(app, urlPath, { method = "GET", body } = {}) {
  const server = await new Promise((resolve) => {
    const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
  });
  try {
    const address = server.address();
    const response = await fetch(`http://127.0.0.1:${address.port}${urlPath}`, {
      method,
      headers: { connection: "close", "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { status: response.status, data: await response.json() };
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
}

test("dashboard lists partner key expiry and lets the operator confirm the Console date", () =>
  withTempDb(async (db) => {
    upsertShops(db, [
      shopeeShop("sp_demo_a", { partnerKey: "secret-partner-key" }),
      shopeeShop("sp_demo_e", { partnerKey: "secret-partner-key" }),
      shopeeShop("sp_other_app", { partnerKey: "other-secret", partnerId: "999", enabled: false })
    ]);
    const expiresAt = new Date(Date.now() + 5 * DAY_MS).toISOString();
    saveShopeePartnerKeyExpiry(db, "2000001", {
      keyFingerprint: fingerprintPartnerKey("secret-partner-key"),
      expiresAt,
      source: "estimated",
      lastReminderOn: null
    });
    const app = createDashboardApp(db);

    let response = await requestJson(app, "/dashboard");
    assert.equal(response.status, 200);
    assert.equal(response.data.shopeePartnerKeyExpiry.length, 1);
    const [entry] = response.data.shopeePartnerKeyExpiry;
    assert.equal(entry.partnerId, "2000001");
    assert.deepEqual(entry.enabledShopIds, ["sp_demo_a", "sp_demo_e"]);
    assert.equal(entry.status, "critical");
    assert.equal(entry.daysLeft, 5);
    assert.equal(entry.source, "estimated");

    response = await requestJson(app, "/shops");
    const byPartner = new Map(response.data.shopeePartnerKeys.map((item) => [item.partnerId, item]));
    assert.equal(byPartner.get("999").status, "unknown");
    assert.deepEqual(byPartner.get("999").enabledShopIds, []);
    assert.equal(JSON.stringify(response.data).includes("secret-partner-key"), false);

    response = await requestJson(app, "/shopee/partner-key-expiry/2000001", {
      method: "PUT",
      body: { expiresOn: "2027-02-30" }
    });
    assert.equal(response.status, 400);
    response = await requestJson(app, "/shopee/partner-key-expiry/123", {
      method: "PUT",
      body: { expiresOn: "2027-03-24" }
    });
    assert.equal(response.status, 404);

    response = await requestJson(app, "/shopee/partner-key-expiry/2000001", {
      method: "PUT",
      body: { expiresOn: "2027-03-24" }
    });
    assert.equal(response.status, 200);
    assert.equal(response.data.source, "console");
    assert.equal(response.data.expiresAt, CURRENT_KEY_EXPIRY);
    const stored = getShopeePartnerKeyExpiry(db, "2000001");
    assert.equal(stored.source, "console");
    assert.equal(stored.keyFingerprint, fingerprintPartnerKey("secret-partner-key"));
  }));
