const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const {
  createShopeeClient,
  isShopeePartnerKeyExpiredError
} = require("../src/platforms/shopeeClient");

function createNoopLogger() {
  return {
    info() {},
    warn() {},
    error() {}
  };
}

test("buildAuthorizeUrl appends signed state via redirect parameter", () => {
  const client = createShopeeClient(
    {
      id: "sp_shop_01",
      partnerId: "1000001",
      partnerKey: "test-key",
      apiHost: "https://openplatform.sandbox.test-stable.shopee.sg"
    },
    createNoopLogger()
  );

  const authorizeUrl = client.buildAuthorizeUrl({
    redirectUri: "https://fulfillment.example.com/shopee/auth/callback",
    state: "signed-state-token"
  });
  const parsed = new URL(authorizeUrl);
  const redirect = new URL(parsed.searchParams.get("redirect"));

  assert.equal(parsed.pathname, "/api/v2/shop/auth_partner");
  assert.equal(parsed.searchParams.get("partner_id"), "1000001");
  assert.ok(parsed.searchParams.get("sign"));
  assert.equal(redirect.pathname, "/shopee/auth/callback");
  assert.equal(redirect.searchParams.get("state"), "signed-state-token");
});

test("buildAuthorizeUrl signs auth_partner with the raw partner key string", () => {
  const originalDateNow = Date.now;
  Date.now = () => 1774419406000;
  try {
    const rawPartnerKey = "shpk0123456789abcdef0123456789abcdef0123456789abcdef0123456789ab";
    const baseString = "1000001/api/v2/shop/auth_partner1774419406";
    const client = createShopeeClient(
      {
        id: "sp_shop_01",
        partnerId: "1000001",
        partnerKey: rawPartnerKey,
        apiHost: "https://openplatform.sandbox.test-stable.shopee.sg"
      },
      createNoopLogger()
    );

    const authorizeUrl = client.buildAuthorizeUrl({
      redirectUri: "https://fulfillment.example.com/shopee/auth/callback",
      state: "signed-state-token"
    });
    const parsed = new URL(authorizeUrl);
    const expectedSign = crypto.createHmac("sha256", rawPartnerKey).update(baseString).digest("hex");
    const decodedKeySign = crypto
      .createHmac("sha256", Buffer.from(rawPartnerKey.slice(4), "hex"))
      .update(baseString)
      .digest("hex");

    assert.equal(parsed.searchParams.get("timestamp"), "1774419406");
    assert.equal(parsed.searchParams.get("sign"), expectedSign);
    assert.notEqual(parsed.searchParams.get("sign"), decodedKeySign);
  } finally {
    Date.now = originalDateNow;
  }
});

test("exchangeCodeForToken updates Shopee tokens and shop id", async () => {
  const originalFetch = global.fetch;
  const calls = [];
  const shop = {
    id: "sp_shop_01",
    partnerId: "1000001",
    partnerKey: "test-key",
    apiHost: "https://openplatform.sandbox.test-stable.shopee.sg"
  };

  global.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    return {
      ok: true,
      status: 200,
      statusText: "OK",
      async text() {
        return JSON.stringify({
          error: 0,
          message: "success",
          response: {
            shop_id: 667788,
            access_token: "new-access-token",
            refresh_token: "new-refresh-token",
            expire_in: 3600,
            refresh_token_expire_in: 86400
          }
        });
      }
    };
  };

  try {
    const client = createShopeeClient(shop, createNoopLogger());
    await client.exchangeCodeForToken({
      code: "AUTH-CODE-1",
      shopId: "667788"
    });

    assert.equal(calls.length, 1);
    const requestUrl = new URL(calls[0].url);
    assert.equal(requestUrl.pathname, "/api/v2/auth/token/get");
    assert.equal(requestUrl.searchParams.get("partner_id"), "1000001");
    assert.equal(requestUrl.searchParams.get("sign") ? true : false, true);

    const body = JSON.parse(calls[0].options.body);
    assert.equal(body.code, "AUTH-CODE-1");
    assert.equal(body.shop_id, 667788);
    assert.equal(body.partner_id, 1000001);

    assert.equal(shop.shopId, "667788");
    assert.equal(shop.accessToken, "new-access-token");
    assert.equal(shop.refreshToken, "new-refresh-token");
    assert.ok(Number(shop.tokenExpiryEpochSec) > 0);
    assert.ok(Number(shop.refreshExpiryEpochSec) > Number(shop.tokenExpiryEpochSec));
  } finally {
    global.fetch = originalFetch;
  }
});

test("getOrderDetails serializes order_sn_list and optional fields", async () => {
  const originalFetch = global.fetch;
  const calls = [];

  global.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    return {
      ok: true,
      status: 200,
      statusText: "OK",
      async text() {
        return JSON.stringify({
          error: 0,
          message: "success",
          response: {
            order_list: []
          }
        });
      }
    };
  };

  try {
    const client = createShopeeClient(
      {
        id: "sp_shop_01",
        partnerId: "1000001",
        partnerKey: "test-key",
        shopId: "667788",
        accessToken: "access",
        apiHost: "https://openplatform.sandbox.test-stable.shopee.sg"
      },
      createNoopLogger()
    );
    await client.getOrderDetails({
      orderSnList: ["ORDER_A", "ORDER_B"],
      responseOptionalFields: ["item_list", "recipient_address"]
    });

    assert.equal(calls.length, 1);
    const requestUrl = new URL(calls[0].url);
    assert.equal(requestUrl.pathname, "/api/v2/order/get_order_detail");
    assert.equal(requestUrl.searchParams.get("order_sn_list"), "ORDER_A,ORDER_B");
    assert.equal(
      requestUrl.searchParams.get("response_optional_fields"),
      "item_list,recipient_address"
    );
  } finally {
    global.fetch = originalFetch;
  }
});

test("getShippingParameter sends GET with order_sn query", async () => {
  const originalFetch = global.fetch;
  const calls = [];

  global.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    return {
      ok: true,
      status: 200,
      statusText: "OK",
      async text() {
        return JSON.stringify({
          error: 0,
          message: "success",
          response: {}
        });
      }
    };
  };

  try {
    const client = createShopeeClient(
      {
        id: "sp_shop_01",
        partnerId: "1000001",
        partnerKey: "test-key",
        shopId: "667788",
        accessToken: "access",
        apiHost: "https://openplatform.sandbox.test-stable.shopee.sg"
      },
      createNoopLogger()
    );
    await client.getShippingParameter({ orderSn: "ORDER_A" });

    assert.equal(calls.length, 1);
    const requestUrl = new URL(calls[0].url);
    assert.equal(requestUrl.pathname, "/api/v2/logistics/get_shipping_parameter");
    assert.equal(calls[0].options.method, "GET");
    assert.equal(requestUrl.searchParams.get("order_sn"), "ORDER_A");
  } finally {
    global.fetch = originalFetch;
  }
});

test("getShippingParameter includes package_number when provided", async () => {
  const originalFetch = global.fetch;
  const calls = [];

  global.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    return {
      ok: true,
      status: 200,
      statusText: "OK",
      async text() {
        return JSON.stringify({
          error: 0,
          message: "success",
          response: {}
        });
      }
    };
  };

  try {
    const client = createShopeeClient(
      {
        id: "sp_shop_01",
        partnerId: "1000001",
        partnerKey: "test-key",
        shopId: "667788",
        accessToken: "access",
        apiHost: "https://openplatform.sandbox.test-stable.shopee.sg"
      },
      createNoopLogger()
    );
    await client.getShippingParameter({
      orderSn: "ORDER_A",
      packageNumber: "PKG_1"
    });

    assert.equal(calls.length, 1);
    const requestUrl = new URL(calls[0].url);
    assert.equal(requestUrl.searchParams.get("order_sn"), "ORDER_A");
    assert.equal(requestUrl.searchParams.get("package_number"), "PKG_1");
  } finally {
    global.fetch = originalFetch;
  }
});

test("getTrackingNumber sends GET query params", async () => {
  const originalFetch = global.fetch;
  const calls = [];

  global.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    return {
      ok: true,
      status: 200,
      statusText: "OK",
      async text() {
        return JSON.stringify({
          error: 0,
          message: "success",
          response: {
            tracking_number: "TRACK_1"
          }
        });
      }
    };
  };

  try {
    const client = createShopeeClient(
      {
        id: "sp_shop_01",
        partnerId: "1000001",
        partnerKey: "test-key",
        shopId: "667788",
        accessToken: "access",
        apiHost: "https://openplatform.sandbox.test-stable.shopee.sg"
      },
      createNoopLogger()
    );
    const result = await client.getTrackingNumber({
      orderSn: "ORDER_A",
      packageNumber: "PKG_1",
      responseOptionalFields: ["first_mile_tracking_number"]
    });

    assert.equal(calls.length, 1);
    const requestUrl = new URL(calls[0].url);
    assert.equal(requestUrl.pathname, "/api/v2/logistics/get_tracking_number");
    assert.equal(calls[0].options.method, "GET");
    assert.equal(requestUrl.searchParams.get("order_sn"), "ORDER_A");
    assert.equal(requestUrl.searchParams.get("package_number"), "PKG_1");
    assert.equal(requestUrl.searchParams.get("response_optional_fields"), "first_mile_tracking_number");
    assert.equal(result.response.tracking_number, "TRACK_1");
  } finally {
    global.fetch = originalFetch;
  }
});

test("downloadShippingDocument posts official payload and returns binary", async () => {
  const originalFetch = global.fetch;
  const calls = [];

  global.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    return {
      ok: true,
      status: 200,
      statusText: "OK",
      headers: {
        get(name) {
          return String(name || "").toLowerCase() === "content-type" ? "application/pdf" : null;
        }
      },
      async arrayBuffer() {
        return Uint8Array.from(Buffer.from("%PDF-1.4 test content", "utf8")).buffer;
      }
    };
  };

  try {
    const client = createShopeeClient(
      {
        id: "sp_shop_01",
        partnerId: "1000001",
        partnerKey: "test-key",
        shopId: "667788",
        accessToken: "access",
        apiHost: "https://openplatform.sandbox.test-stable.shopee.sg"
      },
      createNoopLogger()
    );
    const result = await client.downloadShippingDocument({
      shipping_document_type: "NORMAL_AIR_WAYBILL",
      order_list: [
        {
          order_sn: "ORDER_A"
        }
      ]
    });

    assert.equal(calls.length, 1);
    const requestUrl = new URL(calls[0].url);
    assert.equal(requestUrl.pathname, "/api/v2/logistics/download_shipping_document");
    assert.equal(calls[0].options.method, "POST");
    assert.deepEqual(JSON.parse(calls[0].options.body), {
      shipping_document_type: "NORMAL_AIR_WAYBILL",
      order_list: [
        {
          order_sn: "ORDER_A"
        }
      ]
    });
    assert.ok(Buffer.isBuffer(result));
    assert.match(result.toString("utf8"), /%PDF-1\.4/);
  } finally {
    global.fetch = originalFetch;
  }
});

test("shipOrder treats batch_api_all_failed without per-order failures as success", async () => {
  const originalFetch = global.fetch;
  const payload = {
    error: "common.batch_api_all_failed",
    message: "All failed, please check result_list for detail",
    response: {
      result_list: [
        {
          order_sn: "ORDER_A"
        }
      ]
    }
  };

  global.fetch = async () => {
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
    const client = createShopeeClient(
      {
        id: "sp_shop_01",
        partnerId: "1000001",
        partnerKey: "test-key",
        shopId: "667788",
        accessToken: "access",
        apiHost: "https://openplatform.sandbox.test-stable.shopee.sg"
      },
      createNoopLogger()
    );

    const result = await client.shipOrder({ order_sn: "ORDER_A" });
    assert.deepEqual(result, payload);
  } finally {
    global.fetch = originalFetch;
  }
});

test("shipOrder includes per-order batch failures in the thrown error", async () => {
  const originalFetch = global.fetch;
  const payload = {
    error: "common.batch_api_all_failed",
    message: "All failed, please check result_list for detail",
    response: {
      response: {
        result_list: [
          {
            order_sn: "ORDER_A",
            fail_error: "logistics.ship_order_invalid",
            fail_message: "Order cannot be shipped in current state"
          }
        ]
      }
    }
  };

  global.fetch = async () => {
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
    const client = createShopeeClient(
      {
        id: "sp_shop_01",
        partnerId: "1000001",
        partnerKey: "test-key",
        shopId: "667788",
        accessToken: "access",
        apiHost: "https://openplatform.sandbox.test-stable.shopee.sg"
      },
      createNoopLogger()
    );

    await assert.rejects(
      async () => client.shipOrder({ order_sn: "ORDER_A" }),
      (error) => {
        assert.match(error.message, /common\.batch_api_all_failed/);
        assert.match(error.message, /ORDER_A: logistics\.ship_order_invalid/);
        assert.match(error.message, /Order cannot be shipped in current state/);
        assert.deepEqual(error.payload, payload);
        return true;
      }
    );
  } finally {
    global.fetch = originalFetch;
  }
});

test("shipOrder treats package_can_not_print batch entries as success", async () => {
  const originalFetch = global.fetch;
  const payload = {
    error: "common.batch_api_all_failed",
    message: "All failed, please check result_list for detail",
    response: {
      result_list: [
        {
          order_sn: "ORDER_A",
          fail_error: "logistics.package_can_not_print",
          fail_message: "document is not yet ready for printing"
        }
      ]
    }
  };

  global.fetch = async () => {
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
    const client = createShopeeClient(
      {
        id: "sp_shop_01",
        partnerId: "1000001",
        partnerKey: "test-key",
        shopId: "667788",
        accessToken: "access",
        apiHost: "https://openplatform.sandbox.test-stable.shopee.sg"
      },
      createNoopLogger()
    );

    const result = await client.shipOrder({ order_sn: "ORDER_A" });
    assert.deepEqual(result, payload);
  } finally {
    global.fetch = originalFetch;
  }
});

test("shipOrder treats should_print_first batch entries as success", async () => {
  const originalFetch = global.fetch;
  const payload = {
    error: "common.batch_api_all_failed",
    message: "All failed, please check result_list for detail",
    response: {
      result_list: [
        {
          order_sn: "ORDER_A",
          fail_error: "logistics.shipping_document_should_print_first",
          fail_message: "shipping_document_should_print_first"
        }
      ]
    }
  };

  global.fetch = async () => {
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
    const client = createShopeeClient(
      {
        id: "sp_shop_01",
        partnerId: "1000001",
        partnerKey: "test-key",
        shopId: "667788",
        accessToken: "access",
        apiHost: "https://openplatform.sandbox.test-stable.shopee.sg"
      },
      createNoopLogger()
    );

    const result = await client.shipOrder({ order_sn: "ORDER_A" });
    assert.deepEqual(result, payload);
  } finally {
    global.fetch = originalFetch;
  }
});

test("shipOrder treats already_shipped batch entries as success", async () => {
  const originalFetch = global.fetch;
  const payload = {
    error: "common.batch_api_all_failed",
    message: "All failed, please check result_list for detail",
    response: {
      result_list: [
        {
          order_sn: "ORDER_A",
          fail_error: "logistics.package_already_shipped",
          fail_message: "already been shipped"
        }
      ]
    }
  };

  global.fetch = async () => {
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
    const client = createShopeeClient(
      {
        id: "sp_shop_01",
        partnerId: "1000001",
        partnerKey: "test-key",
        shopId: "667788",
        accessToken: "access",
        apiHost: "https://openplatform.sandbox.test-stable.shopee.sg"
      },
      createNoopLogger()
    );

    const result = await client.shipOrder({ order_sn: "ORDER_A" });
    assert.deepEqual(result, payload);
  } finally {
    global.fetch = originalFetch;
  }
});

[
  {
    name: "shipOrder treats top-level should_print_first as success",
    payload: {
      error: "logistics.shipping_document_should_print_first",
      message: "shipping_document_should_print_first",
      response: {}
    }
  },
  {
    name: "shipOrder treats top-level package_can_not_print as success",
    payload: {
      error: "logistics.package_can_not_print",
      message: "document is not yet ready for printing",
      response: {}
    }
  },
  {
    name: "shipOrder treats top-level already_shipped as success",
    payload: {
      error: "logistics.package_already_shipped",
      message: "already been shipped",
      response: {}
    }
  }
].forEach(({ name, payload }) => {
  test(name, async () => {
    const originalFetch = global.fetch;

    global.fetch = async () => {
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
      const client = createShopeeClient(
        {
          id: "sp_shop_01",
          partnerId: "1000001",
          partnerKey: "test-key",
          shopId: "667788",
          accessToken: "access",
          apiHost: "https://openplatform.sandbox.test-stable.shopee.sg"
        },
        createNoopLogger()
      );

      const result = await client.shipOrder({ order_sn: "ORDER_A" });
      assert.deepEqual(result, payload);
    } finally {
      global.fetch = originalFetch;
    }
  });
});

test("refresh rejected with HTTP 403 error_partner_key_expired is detected as an expired partner key", async () => {
  const originalFetch = global.fetch;
  const shop = {
    id: "sp_demo_e",
    partnerId: "2000001",
    partnerKey: "expired-key",
    shopId: "200000001",
    accessToken: "old-access-token",
    refreshToken: "old-refresh-token",
    tokenExpiryEpochSec: 1
  };
  global.fetch = async () => ({
    ok: false,
    status: 403,
    statusText: "Forbidden",
    async text() {
      return JSON.stringify({
        error: "error_partner_key_expired",
        message:
          "Your API partner key has expired, please reset the Live API Partner Key in Console to get a new valid partner key to call open api.",
        request_id: "00000000000000000000000000000001"
      });
    }
  });

  try {
    const client = createShopeeClient(shop, createNoopLogger());
    await assert.rejects(client.refreshAccessTokenIfNeeded(), (error) => {
      assert.equal(error.status, 403);
      assert.equal(isShopeePartnerKeyExpiredError(error), true);
      return true;
    });
    assert.equal(shop.accessToken, "old-access-token");
  } finally {
    global.fetch = originalFetch;
  }
});

test("isShopeePartnerKeyExpiredError matches the code, body or message and nothing else", () => {
  const coded = new Error("Shopee API error error_partner_key_expired: expired");
  coded.code = "error_partner_key_expired";
  assert.equal(isShopeePartnerKeyExpiredError(coded), true);
  assert.equal(
    isShopeePartnerKeyExpiredError(new Error('HTTP 403 Forbidden: {"error":"error_partner_key_expired"}')),
    true
  );

  const authError = new Error('HTTP 403 Forbidden: {"error":"error_auth","message":"Invalid access_token."}');
  authError.status = 403;
  authError.body = { error: "error_auth" };
  assert.equal(isShopeePartnerKeyExpiredError(authError), false);
  assert.equal(isShopeePartnerKeyExpiredError(new Error("fetch failed")), false);
  assert.equal(isShopeePartnerKeyExpiredError(null), false);
});
