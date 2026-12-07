const test = require("node:test");
const assert = require("node:assert/strict");
const nodemailer = require("nodemailer");

const {
  buildShopeeRetryShipEmail,
  sendShopeeRetryShipEmail,
  sendRunSummary
} = require("../src/notifications");

const silentLogger = {
  info() {},
  warn() {},
  error() {}
};

const retryShipOrder = {
  shopId: "sp_demo_e",
  orderId: "260915DEMO0009",
  orderStatus: "RETRY_SHIP",
  courier: "Instant Delivery (Arrange in 90 mins)",
  trackingNumber: "1000000000000000001",
  jobKey: "shopee:sp_demo_e:260915DEMO0009",
  jobState: "DONE",
  jobUpdatedAt: "2026-09-16T01:01:55.020Z"
};

async function withStubbedTransport(fn) {
  const originalCreateTransport = nodemailer.createTransport;
  const sentMessages = [];
  nodemailer.createTransport = () => ({
    async sendMail(message) {
      sentMessages.push(message);
      return { messageId: "stub-message-id" };
    }
  });
  try {
    await fn(sentMessages);
  } finally {
    nodemailer.createTransport = originalCreateTransport;
  }
}

test("buildShopeeRetryShipEmail lists every order and escapes HTML", () => {
  const email = buildShopeeRetryShipEmail({
    orders: [
      retryShipOrder,
      {
        shopId: "sp_<demo_a>",
        orderId: "260916DEMO0012",
        orderStatus: null,
        courier: null,
        trackingNumber: null,
        jobKey: null,
        jobState: null,
        jobUpdatedAt: null
      }
    ],
    source: "discovery",
    subjectPrefix: "[Shipping Worker]"
  });

  assert.equal(
    email.subject,
    "[Shipping Worker] Shopee RETRY_SHIP: 2 order(s) need shipment re-arranged"
  );
  assert.match(email.text, /Order SN: 260915DEMO0009/);
  assert.match(email.text, /Courier: Instant Delivery \(Arrange in 90 mins\)/);
  assert.match(email.text, /Order SN: 260916DEMO0012 \| Shopee status: UNCONFIRMED \| Courier: -/);
  assert.match(email.text, /repeats every processing window/);
  assert.match(email.html, /sp_&lt;demo_a&gt;/);
  assert.doesNotMatch(email.html, /sp_<demo_a>/);

  const webhookEmail = buildShopeeRetryShipEmail({ orders: [retryShipOrder], source: "webhook" });
  assert.match(webhookEmail.text, /Sent immediately when Shopee pushed the RETRY_SHIP status/);
});

test("sendShopeeRetryShipEmail skips when there are no orders or SMTP is incomplete", async () => {
  await withStubbedTransport(async (sentMessages) => {
    assert.deepEqual(
      await sendShopeeRetryShipEmail(
        { smtp: { host: "smtp.example.com", from: "worker@example.com", reauthRecipients: ["ops@example.com"] } },
        silentLogger,
        { orders: [], source: "discovery" }
      ),
      { sent: false, reason: "no_orders" }
    );
    assert.deepEqual(
      await sendShopeeRetryShipEmail(
        { smtp: { host: "smtp.example.com", from: "worker@example.com", reauthRecipients: [] } },
        silentLogger,
        { orders: [retryShipOrder], source: "discovery" }
      ),
      { sent: false, reason: "not_configured" }
    );
    assert.deepEqual(sentMessages, []);
  });
});

test("sendShopeeRetryShipEmail prefers SMTP_RETRY_SHIP_TO and falls back to SMTP_REAUTH_TO", async () => {
  await withStubbedTransport(async (sentMessages) => {
    const baseSmtp = {
      host: "smtp.example.com",
      from: "worker@example.com",
      reauthRecipients: ["it@example.com"],
      reauthSubjectPrefix: "[SW]"
    };

    const fallback = await sendShopeeRetryShipEmail({ smtp: baseSmtp }, silentLogger, {
      orders: [retryShipOrder],
      source: "webhook"
    });
    const dedicated = await sendShopeeRetryShipEmail(
      { smtp: { ...baseSmtp, retryShipRecipients: ["marketing@example.com", "ops@example.com"] } },
      silentLogger,
      { orders: [retryShipOrder], source: "discovery" }
    );

    assert.deepEqual(fallback, { sent: true, messageId: "stub-message-id" });
    assert.deepEqual(dedicated, { sent: true, messageId: "stub-message-id" });
    assert.equal(sentMessages.length, 2);
    assert.equal(sentMessages[0].to, "it@example.com");
    assert.equal(sentMessages[1].to, "marketing@example.com, ops@example.com");
    assert.equal(sentMessages[0].from, "worker@example.com");
    assert.equal(
      sentMessages[0].subject,
      "[SW] Shopee RETRY_SHIP: 1 order(s) need shipment re-arranged"
    );
  });
});

test("Lazada repacked alert reuses the RETRY_SHIP recipients and asks for a re-pack", async () => {
  const { buildLazadaRepackedEmail, sendLazadaRepackedEmail } = require("../src/notifications");
  const repackedOrder = {
    shopId: "DemoShopA",
    orderId: "510000000000001",
    orderStatus: "repacked",
    jobKey: "lazada:DemoShopA:510000000000001",
    jobState: "DISCOVERED",
    jobUpdatedAt: "2026-09-22T01:00:00.000Z"
  };

  const email = buildLazadaRepackedEmail({ orders: [repackedOrder], subjectPrefix: "[SW]" });
  assert.equal(email.subject, "[SW] Lazada REPACKED: 1 order(s) need re-packing in Seller Center");
  assert.match(email.text, /Order ID: 510000000000001 \| Lazada status: repacked \| Worker job state: DISCOVERED/);
  assert.match(email.text, /repeats every processing window until each order is re-packed/);
  assert.match(email.html, /Pack &amp; Print/);
  assert.doesNotMatch(email.html, /Shopee/);

  await withStubbedTransport(async (sentMessages) => {
    const result = await sendLazadaRepackedEmail(
      {
        smtp: {
          host: "smtp.example.com",
          from: "worker@example.com",
          reauthRecipients: ["it@example.com"],
          retryShipRecipients: ["marketing@example.com"]
        }
      },
      silentLogger,
      { orders: [repackedOrder] }
    );
    assert.deepEqual(result, { sent: true, messageId: "stub-message-id" });
    assert.equal(sentMessages.length, 1);
    assert.equal(sentMessages[0].to, "marketing@example.com");
    assert.match(sentMessages[0].subject, /Lazada REPACKED/);

    assert.deepEqual(
      await sendLazadaRepackedEmail({ smtp: { host: "", from: "", reauthRecipients: [] } }, silentLogger, {
        orders: [repackedOrder]
      }),
      { sent: false, reason: "not_configured" }
    );
    assert.equal(sentMessages.length, 1);
  });
});

test("Shopee partner key expired alert explains the Console reset and goes to SMTP_REAUTH_TO", async () => {
  const {
    buildShopeePartnerKeyExpiredEmail,
    sendShopeePartnerKeyExpiredEmail
  } = require("../src/notifications");
  const alerts = [
    {
      shopId: "sp_demo_e",
      shopName: "DemoShopE",
      partnerId: "2000001",
      detectedAt: "2026-09-25T01:00:06.960Z",
      error: `HTTP 403 Forbidden: {"error":"error_partner_key_expired"}${"x".repeat(500)}`
    },
    {
      shopId: "sp_<demo_a>",
      shopName: null,
      partnerId: null,
      detectedAt: null,
      error: "HTTP 403 Forbidden"
    }
  ];

  const email = buildShopeePartnerKeyExpiredEmail({ alerts, subjectPrefix: "[SW]" });
  assert.equal(
    email.subject,
    "[SW] Shopee Live API Partner Key expired: 2 shop(s) not processing orders"
  );
  assert.match(email.text, /Reset next to "Live API Partner Key"/);
  assert.match(email.text, /Shop: sp_demo_e \| Shop name: DemoShopE \| Partner ID: 2000001 \| Detected at \(UTC\): 2026-09-25T01:00:06.960Z/);
  assert.match(email.text, /Shop name: - \| Partner ID: - \| Detected at \(UTC\): -/);
  assert.match(email.text, /repeats every processing window until the key is replaced/);
  assert.doesNotMatch(email.text, /x{301}/);
  assert.match(email.html, /sp_&lt;demo_a&gt;/);
  assert.doesNotMatch(email.html, /sp_<demo_a>/);

  await withStubbedTransport(async (sentMessages) => {
    const smtp = {
      host: "smtp.example.com",
      from: "worker@example.com",
      reauthRecipients: ["it@example.com", "ops@example.com"],
      retryShipRecipients: ["marketing@example.com"]
    };
    assert.deepEqual(
      await sendShopeePartnerKeyExpiredEmail({ smtp }, silentLogger, { alerts: [] }),
      { sent: false, reason: "no_alerts" }
    );
    assert.deepEqual(
      await sendShopeePartnerKeyExpiredEmail(
        { smtp: { ...smtp, reauthRecipients: [] } },
        silentLogger,
        { alerts }
      ),
      { sent: false, reason: "not_configured" }
    );
    assert.equal(sentMessages.length, 0);

    const result = await sendShopeePartnerKeyExpiredEmail({ smtp }, silentLogger, { alerts });
    assert.deepEqual(result, { sent: true, messageId: "stub-message-id" });
    assert.equal(sentMessages.length, 1);
    assert.equal(sentMessages[0].to, "it@example.com, ops@example.com");
    assert.equal(sentMessages[0].from, "worker@example.com");
    assert.match(sentMessages[0].subject, /^\[Shipping Worker\] Shopee Live API Partner Key expired/);
  });
});

// Dummy webhook URL used only by this test file; the path and query stand in for a secret.
const TEST_N8N_URL = "https://n8n.example.test/webhook/dummy-secret-path?token=dummy-query-token";

async function runSummaryWithFetch(fetchImpl, n8n = { notifyWebhookUrl: TEST_N8N_URL }) {
  const originalFetch = global.fetch;
  const logged = [];
  const logger = {
    info: (message, meta) => logged.push({ level: "info", message, meta }),
    warn: (message, meta) => logged.push({ level: "warn", message, meta }),
    error: (message, meta) => logged.push({ level: "error", message, meta })
  };
  const calls = [];
  global.fetch = async (url, options) => {
    calls.push({ url, options });
    return fetchImpl(url, options);
  };
  try {
    await sendRunSummary({ n8n }, logger, { runId: "run-1" });
  } finally {
    global.fetch = originalFetch;
  }
  return { logged, calls };
}

function assertNoUrlSecrets(logged) {
  const serialized = JSON.stringify(logged);
  assert.doesNotMatch(serialized, /dummy-secret-path/);
  assert.doesNotMatch(serialized, /dummy-query-token/);
  assert.doesNotMatch(serialized, /dummy-bearer-token/);
}

test("sendRunSummary is skipped when no n8n webhook URL is configured", async () => {
  const { logged, calls } = await runSummaryWithFetch(
    async () => new Response("{}", { status: 200 }),
    { notifyWebhookUrl: "", notifyWebhookToken: "" }
  );
  assert.equal(calls.length, 0);
  assert.equal(logged.length, 0);
});

test("sendRunSummary sends the bearer token and logs only the webhook hostname", async () => {
  const { logged, calls } = await runSummaryWithFetch(
    async () => new Response("{}", { status: 200 }),
    { notifyWebhookUrl: TEST_N8N_URL, notifyWebhookToken: "dummy-bearer-token" }
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, TEST_N8N_URL);
  assert.equal(calls[0].options.headers.Authorization, "Bearer dummy-bearer-token");
  assert.equal(logged.length, 1);
  assert.deepEqual(logged[0].meta, { host: "n8n.example.test" });
  assertNoUrlSecrets(logged);
});

test("sendRunSummary failure logs keep the webhook URL out of the error details", async () => {
  const thrown = await runSummaryWithFetch(async () => {
    throw new Error(`request to ${TEST_N8N_URL} failed`);
  });
  assert.equal(thrown.logged.length, 1);
  assert.equal(thrown.logged[0].level, "error");
  assert.equal(thrown.logged[0].meta.host, "n8n.example.test");
  assert.match(thrown.logged[0].meta.error, /\[webhook-url\]/);
  assertNoUrlSecrets(thrown.logged);

  const rejected = await runSummaryWithFetch(
    async () =>
      new Response("POST /webhook/dummy-secret-path?token=dummy-query-token not registered", { status: 404 })
  );
  assert.equal(rejected.logged[0].level, "error");
  assert.match(rejected.logged[0].meta.error, /HTTP 404/);
  assertNoUrlSecrets(rejected.logged);
});
