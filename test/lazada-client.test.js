const test = require("node:test");
const assert = require("node:assert/strict");

const {
  createLazadaClient,
  isTransientLazadaCode,
  readFulfillmentResult,
  assertFulfillmentEntriesOk
} = require("../src/platforms/lazadaClient");

function createNoopLogger() {
  return {
    info() {},
    warn() {},
    error() {}
  };
}

function createTestClient() {
  return createLazadaClient(
    {
      id: "lz_shop_01",
      appKey: "100001",
      appSecret: "secret",
      accessToken: "token",
      apiHost: "https://api.lazada.com.my"
    },
    createNoopLogger()
  );
}

// Replaces global fetch for one test; `responder` may be a payload or a function of the URL.
async function withStubbedFetch(responder, fn) {
  const originalFetch = global.fetch;
  const calls = [];
  global.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    const payload = typeof responder === "function" ? responder(String(url)) : responder;
    return {
      ok: true,
      status: 200,
      statusText: "OK",
      async text() {
        return JSON.stringify(payload);
      }
    };
  };
  try {
    await fn(calls);
  } finally {
    global.fetch = originalFetch;
  }
}

test("fulfillPack posts packReq to /order/fulfill/pack and returns result.data", async () => {
  const packData = {
    pack_order_list: [
      {
        order_id: "510000000000001",
        order_item_list: [{ order_item_id: "101", item_err_code: "0", package_id: "FP1", tracking_number: "T1" }]
      }
    ]
  };
  await withStubbedFetch({ code: "0", result: { success: "true", data: packData } }, async (calls) => {
    const data = await createTestClient().fulfillPack({
      orderId: 510000000000001,
      orderItemIds: [101, 102],
      shippingAllocateType: "TFS"
    });

    assert.deepEqual(data, packData);
    assert.equal(calls.length, 1);
    const requestUrl = new URL(calls[0].url);
    const expectedPackReq = {
      pack_order_list: [{ order_id: "510000000000001", order_item_list: ["101", "102"] }],
      delivery_type: "dropship",
      shipping_allocate_type: "TFS"
    };
    assert.equal(requestUrl.pathname, "/rest/order/fulfill/pack");
    assert.equal(calls[0].options.method, "POST");

    // Official LazopClient shape: system params + sign in the URL, business params
    // form-encoded in the body (a JSON body makes the gateway reject the signature with IncompleteSignature).
    assert.equal(calls[0].options.headers["Content-Type"], "application/x-www-form-urlencoded");
    assert.equal(requestUrl.searchParams.get("packReq"), null);
    assert.equal(requestUrl.searchParams.get("access_token"), "token");
    assert.equal(requestUrl.searchParams.get("app_key"), "100001");
    const bodyParams = new URLSearchParams(calls[0].options.body);
    assert.equal(bodyParams.get("packReq"), JSON.stringify(expectedPackReq));
    assert.deepEqual(Array.from(bodyParams.keys()), ["packReq"]);

    // The signature must cover URL and body params together.
    const signed = {
      app_key: "100001",
      sign_method: "sha256",
      timestamp: requestUrl.searchParams.get("timestamp"),
      access_token: "token",
      packReq: JSON.stringify(expectedPackReq)
    };
    const concat = Object.keys(signed)
      .sort()
      .reduce((acc, key) => acc + key + signed[key], "/order/fulfill/pack");
    const expectedSign = require("node:crypto")
      .createHmac("sha256", "secret")
      .update(concat)
      .digest("hex")
      .toUpperCase();
    assert.equal(requestUrl.searchParams.get("sign"), expectedSign);
  });
});

test("GET requests keep every signed parameter in the query string", async () => {
  await withStubbedFetch({ code: "0", data: { orders: [] } }, async (calls) => {
    await createTestClient().getOrders({ status: "pending", createdAfter: "2026-09-20T00:00:00.000Z" });
    const requestUrl = new URL(calls[0].url);
    assert.equal(calls[0].options.method, "GET");
    assert.equal(calls[0].options.body, undefined);
    assert.equal(requestUrl.searchParams.get("status"), "pending");
    assert.equal(requestUrl.searchParams.get("created_after"), "2026-09-20T00:00:00.000Z");
    assert.equal(requestUrl.searchParams.get("access_token"), "token");
    assert.ok(requestUrl.searchParams.get("sign"));
  });
});

test("fulfillPack marks documented transient result errors as retryable", async () => {
  await withStubbedFetch(
    { code: "0", result: { success: "false", error_code: "700024", error_msg: "failed get lock,pls try later" } },
    async () => {
      await assert.rejects(createTestClient().fulfillPack({ orderId: "1", orderItemIds: ["2"] }), (error) => {
        assert.equal(error.code, "700024");
        assert.equal(error.retryable, true);
        assert.match(error.message, /700024 on \/order\/fulfill\/pack: failed get lock,pls try later/);
        return true;
      });
    }
  );

  await withStubbedFetch(
    { code: "0", result: { success: false, error_code: "700000", error_msg: "current package status not allow to operation" } },
    async () => {
      await assert.rejects(createTestClient().fulfillPack({ orderId: "1", orderItemIds: ["2"] }), (error) => {
        assert.equal(error.code, "700000");
        assert.notEqual(error.retryable, true);
        return true;
      });
    }
  );
});

test("packageReadyToShip posts readyToShipReq with package ids to /order/package/rts", async () => {
  const rtsData = { packages: [{ package_id: "FP1", item_err_code: "0" }] };
  await withStubbedFetch({ code: "0", result: { success: true, data: rtsData } }, async (calls) => {
    const data = await createTestClient().packageReadyToShip({ packageIds: ["FP1", "FP2"] });

    assert.deepEqual(data, rtsData);
    const requestUrl = new URL(calls[0].url);
    assert.equal(requestUrl.pathname, "/rest/order/package/rts");
    assert.equal(calls[0].options.method, "POST");
    assert.equal(requestUrl.searchParams.get("readyToShipReq"), null);
    assert.equal(
      new URLSearchParams(calls[0].options.body).get("readyToShipReq"),
      JSON.stringify({ packages: [{ package_id: "FP1" }, { package_id: "FP2" }] })
    );
  });
});

test("getShipmentProviders sends getShipmentProvidersReq as a GET and returns result.data", async () => {
  const providerData = { platform_default: 1, shipment_providers: [], shipping_allocate_type: "TFS" };
  await withStubbedFetch({ code: "0", result: { success: true, data: providerData } }, async (calls) => {
    const data = await createTestClient().getShipmentProviders({ orderId: 55, orderItemIds: [7, 8] });

    assert.deepEqual(data, providerData);
    const requestUrl = new URL(calls[0].url);
    assert.equal(requestUrl.pathname, "/rest/order/shipment/providers/get");
    assert.equal(calls[0].options.method, "GET");
    assert.equal(
      requestUrl.searchParams.get("getShipmentProvidersReq"),
      JSON.stringify({ orders: [{ order_id: "55", order_item_ids: ["7", "8"] }] })
    );
  });
});

test("readFulfillmentResult rejects payloads without a result object", () => {
  assert.throws(() => readFulfillmentResult({ code: "0", data: {} }, "/order/package/rts"), /returned no result object/);
  assert.deepEqual(readFulfillmentResult({ code: "0", result: { success: "true" } }, "/x"), {});
});

test("assertFulfillmentEntriesOk classifies per-item failures", () => {
  assert.doesNotThrow(() =>
    assertFulfillmentEntriesOk([{ package_id: "FP1", item_err_code: "0" }], { apiPath: "/order/package/rts", idField: "package_id" })
  );
  assert.doesNotThrow(() => assertFulfillmentEntriesOk([], { apiPath: "/x", idField: "package_id" }));

  assert.throws(
    () =>
      assertFulfillmentEntriesOk(
        [{ order_item_id: "9", item_err_code: "700026", msg: "item current status not allow to pack", retry: "false" }],
        { apiPath: "/order/fulfill/pack", idField: "order_item_id" }
      ),
    (error) => {
      assert.equal(error.message, "Lazada /order/fulfill/pack item failure: 9: 700026 item current status not allow to pack");
      assert.equal(error.code, "700026");
      assert.notEqual(error.retryable, true);
      return true;
    }
  );

  assert.throws(
    () =>
      assertFulfillmentEntriesOk(
        [
          { package_id: "FP1", item_err_code: "0" },
          { package_id: "FP2", item_err_code: "40011", msg: "system is busy now ,pls try later", retry: "true" }
        ],
        { apiPath: "/order/package/rts", idField: "package_id" }
      ),
    (error) => {
      assert.equal(error.retryable, true);
      assert.match(error.message, /FP2: 40011/);
      return true;
    }
  );

  assert.equal(isTransientLazadaCode(6), true);
  assert.equal(isTransientLazadaCode("700024"), true);
  assert.equal(isTransientLazadaCode("700000"), false);
});

test("buildAuthorizeUrl builds Lazada OAuth URL with state and redirect URI", () => {
  const client = createLazadaClient(
    {
      id: "lz_shop_01",
      appKey: "100001",
      appSecret: "secret",
      accessToken: "token"
    },
    createNoopLogger()
  );
  const authorizeUrl = client.buildAuthorizeUrl({
    redirectUri: "http://127.0.0.1:17888/lazada/auth/callback",
    state: "signed-state"
  });
  const parsed = new URL(authorizeUrl);

  assert.equal(parsed.origin, "https://auth.lazada.com");
  assert.equal(parsed.pathname, "/oauth/authorize");
  assert.equal(parsed.searchParams.get("response_type"), "code");
  assert.equal(parsed.searchParams.get("force_auth"), "true");
  assert.equal(parsed.searchParams.get("redirect_uri"), "http://127.0.0.1:17888/lazada/auth/callback");
  assert.equal(parsed.searchParams.get("client_id"), "100001");
  assert.equal(parsed.searchParams.get("state"), "signed-state");
});

test("exchangeCodeForToken updates access and refresh expiry fields", async () => {
  const originalFetch = global.fetch;
  const calls = [];
  const shop = {
    id: "lz_shop_01",
    appKey: "100001",
    appSecret: "secret",
    accessToken: "old-access",
    refreshToken: "old-refresh",
    apiHost: "https://api.lazada.com.my"
  };

  global.fetch = async (url) => {
    calls.push(String(url));
    return {
      ok: true,
      status: 200,
      statusText: "OK",
      async text() {
        return JSON.stringify({
          code: "0",
          access_token: "new-access",
          refresh_token: "new-refresh",
          expires_in: 3600,
          refresh_expires_in: 86400
        });
      }
    };
  };

  try {
    const client = createLazadaClient(shop, createNoopLogger());
    await client.exchangeCodeForToken({ code: "AUTH-CODE-1" });

    assert.equal(calls.length, 1);
    const requestUrl = new URL(calls[0]);
    assert.equal(requestUrl.pathname, "/rest/auth/token/create");
    assert.equal(requestUrl.searchParams.get("code"), "AUTH-CODE-1");
    assert.equal(requestUrl.searchParams.get("access_token"), null);
    assert.equal(shop.accessToken, "new-access");
    assert.equal(shop.refreshToken, "new-refresh");
    assert.ok(Number(shop.tokenExpiryEpochSec) > 0);
    assert.ok(Number(shop.refreshExpiryEpochSec) > Number(shop.tokenExpiryEpochSec));
  } finally {
    global.fetch = originalFetch;
  }
});
