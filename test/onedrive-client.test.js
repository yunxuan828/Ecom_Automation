const test = require("node:test");
const assert = require("node:assert/strict");

const { createOneDriveClient } = require("../src/onedriveClient");

function createConfig(overrides = {}) {
  return {
    accessToken: "",
    clientId: "test-client-id",
    clientSecret: "test-client-secret",
    tenantId: "test-tenant-id",
    refreshToken: "environment-refresh-token",
    driveId: "",
    conflictBehavior: "replace",
    ...overrides
  };
}

function createLogger() {
  const errors = [];
  return {
    errors,
    info() {},
    warn() {},
    error(message, meta) {
      errors.push({ message, meta });
    }
  };
}

function createMemoryTokenStore(initialToken, overrides = {}) {
  let refreshToken = initialToken;
  const saveCalls = [];
  const recordedErrors = [];
  let successCount = 0;
  return {
    get token() {
      return refreshToken;
    },
    saveCalls,
    recordedErrors,
    get successCount() {
      return successCount;
    },
    getRefreshToken() {
      return refreshToken;
    },
    saveRefreshToken(token) {
      saveCalls.push(token);
      refreshToken = token;
    },
    recordRefreshSuccess() {
      successCount += 1;
    },
    recordRefreshError(details) {
      recordedErrors.push(details);
    },
    ...overrides
  };
}

function createResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status >= 200 && status < 300 ? "OK" : "Error",
    async json() {
      return body;
    },
    async text() {
      return JSON.stringify(body);
    }
  };
}

function installOneDriveFetch(tokenHandler) {
  const originalFetch = global.fetch;
  const tokenRequests = [];
  const graphRequests = [];
  const uploadRequests = [];
  let uploadSessionCount = 0;

  global.fetch = async (url, options = {}) => {
    const requestUrl = String(url);
    if (requestUrl.includes("/oauth2/v2.0/token")) {
      const params = new URLSearchParams(options.body);
      tokenRequests.push(params);
      const result = await tokenHandler(params, tokenRequests.length);
      return createResponse(result.body, result.status);
    }
    if (requestUrl.includes("graph.microsoft.com/v1.0")) {
      graphRequests.push({ url: requestUrl, options });
      uploadSessionCount += 1;
      return createResponse({
        uploadUrl: `https://upload.test/session-${uploadSessionCount}`
      });
    }
    if (requestUrl.startsWith("https://upload.test/")) {
      uploadRequests.push({ url: requestUrl, options });
      return createResponse({ id: `uploaded-${uploadRequests.length}` }, 201);
    }
    throw new Error(`Unexpected fetch URL: ${requestUrl}`);
  };

  return {
    tokenRequests,
    graphRequests,
    uploadRequests,
    restore() {
      global.fetch = originalFetch;
    }
  };
}

async function upload(client, path = "/Orders/test.pdf") {
  return client.uploadFile({
    path,
    contentType: "application/pdf",
    content: Buffer.from("pdf")
  });
}

test("persists a rotated refresh_token after successful refresh", async () => {
  const store = createMemoryTokenStore("database-refresh-token");
  const fetchMock = installOneDriveFetch(async () => ({
    status: 200,
    body: {
      access_token: "access-token",
      refresh_token: "rotated-refresh-token",
      expires_in: 3600
    }
  }));
  try {
    await upload(createOneDriveClient(createConfig(), createLogger(), store));

    assert.deepEqual(store.saveCalls, ["rotated-refresh-token"]);
    assert.equal(store.token, "rotated-refresh-token");
    assert.equal(store.successCount, 1);
  } finally {
    fetchMock.restore();
  }
});

test("does not save a refresh token when the response omits refresh_token", async () => {
  const store = createMemoryTokenStore("database-refresh-token");
  const fetchMock = installOneDriveFetch(async () => ({
    status: 200,
    body: {
      access_token: "access-token",
      expires_in: 3600
    }
  }));
  try {
    await upload(createOneDriveClient(createConfig(), createLogger(), store));

    assert.deepEqual(store.saveCalls, []);
    assert.equal(store.successCount, 1);
  } finally {
    fetchMock.restore();
  }
});

test("uses the stored refresh token instead of a different environment token", async () => {
  const store = createMemoryTokenStore("database-refresh-token");
  const fetchMock = installOneDriveFetch(async () => ({
    status: 200,
    body: {
      access_token: "access-token",
      expires_in: 3600
    }
  }));
  try {
    await upload(
      createOneDriveClient(
        createConfig({ refreshToken: "different-environment-token" }),
        createLogger(),
        store
      )
    );

    assert.equal(fetchMock.tokenRequests.length, 1);
    assert.equal(
      fetchMock.tokenRequests[0].get("refresh_token"),
      "database-refresh-token"
    );
  } finally {
    fetchMock.restore();
  }
});

test("self-heals invalid stored token with env token and persists rotation", async () => {
  const store = createMemoryTokenStore("expired-database-token");
  const fetchMock = installOneDriveFetch(async (params) => {
    if (params.get("refresh_token") === "expired-database-token") {
      return {
        status: 400,
        body: {
          error: "invalid_grant",
          error_description: "Stored token expired"
        }
      };
    }
    return {
      status: 200,
      body: {
        access_token: "self-healed-access-token",
        refresh_token: "rotated-after-self-heal",
        expires_in: 3600
      }
    };
  });
  try {
    await upload(
      createOneDriveClient(
        createConfig({ refreshToken: "fresh-environment-token" }),
        createLogger(),
        store
      )
    );

    assert.deepEqual(
      fetchMock.tokenRequests.map((params) => params.get("refresh_token")),
      ["expired-database-token", "fresh-environment-token"]
    );
    assert.deepEqual(store.saveCalls, [
      "fresh-environment-token",
      "rotated-after-self-heal"
    ]);
    assert.equal(store.token, "rotated-after-self-heal");
    assert.equal(store.successCount, 1);
    assert.deepEqual(store.recordedErrors, []);
  } finally {
    fetchMock.restore();
  }
});

test("both stored and env token failures reference the reauth playbook", async () => {
  const store = createMemoryTokenStore("expired-database-token");
  const fetchMock = installOneDriveFetch(async (params) => ({
    status: 400,
    body: {
      error: "invalid_grant",
      error_description: `${params.get("refresh_token")} is invalid`
    }
  }));
  try {
    const client = createOneDriveClient(
      createConfig({ refreshToken: "expired-environment-token" }),
      createLogger(),
      store
    );

    await assert.rejects(() => upload(client), (error) => {
      assert.match(error.message, /docs\/onedrive-reauth\.md/);
      assert.equal(error.message.includes("expired-database-token"), false);
      assert.equal(error.message.includes("expired-environment-token"), false);
      return true;
    });
    assert.equal(fetchMock.tokenRequests.length, 2);
    assert.equal(store.recordedErrors.length, 1);
    assert.equal(store.recordedErrors[0].code, "invalid_grant");
    assert.equal(store.recordedErrors[0].description, "[redacted] is invalid");
  } finally {
    fetchMock.restore();
  }
});

test("refresh-token persistence failure is loud but does not fail upload", async () => {
  const logger = createLogger();
  const store = createMemoryTokenStore("database-refresh-token", {
    saveRefreshToken() {
      throw new Error("database is read-only");
    }
  });
  const fetchMock = installOneDriveFetch(async () => ({
    status: 200,
    body: {
      access_token: "access-token",
      refresh_token: "rotated-refresh-token",
      expires_in: 3600
    }
  }));
  try {
    const result = await upload(createOneDriveClient(createConfig(), logger, store));

    assert.equal(result.id, "uploaded-1");
    assert.equal(logger.errors.length, 1);
    assert.equal(logger.errors[0].message, "Failed to persist OneDrive token state");
    assert.equal(logger.errors[0].meta.operation, "save rotated refresh token");
  } finally {
    fetchMock.restore();
  }
});

test("client without tokenStore keeps using config refreshToken", async () => {
  const config = createConfig({ refreshToken: "legacy-config-refresh-token" });
  const fetchMock = installOneDriveFetch(async () => ({
    status: 200,
    body: {
      access_token: "access-token",
      refresh_token: "ignored-without-store",
      expires_in: 3600
    }
  }));
  try {
    await upload(createOneDriveClient(config, createLogger()));

    assert.equal(fetchMock.tokenRequests.length, 1);
    assert.equal(
      fetchMock.tokenRequests[0].get("refresh_token"),
      "legacy-config-refresh-token"
    );
    assert.equal(config.refreshToken, "legacy-config-refresh-token");
  } finally {
    fetchMock.restore();
  }
});

test("later refresh re-reads and uses the rotated stored token", async () => {
  const originalDateNow = Date.now;
  let nowMs = 1_000_000;
  Date.now = () => nowMs;
  const store = createMemoryTokenStore("initial-database-token");
  const fetchMock = installOneDriveFetch(async (_params, requestNumber) => ({
    status: 200,
    body:
      requestNumber === 1
        ? {
            access_token: "first-access-token",
            refresh_token: "rotated-database-token",
            expires_in: 120
          }
        : {
            access_token: "second-access-token",
            expires_in: 120
          }
  }));
  try {
    const client = createOneDriveClient(createConfig(), createLogger(), store);
    await upload(client, "/Orders/first.pdf");
    nowMs += 61_000;
    await upload(client, "/Orders/second.pdf");

    assert.deepEqual(
      fetchMock.tokenRequests.map((params) => params.get("refresh_token")),
      ["initial-database-token", "rotated-database-token"]
    );
  } finally {
    Date.now = originalDateNow;
    fetchMock.restore();
  }
});

test("two concurrent uploads trigger exactly one token refresh", async () => {
  const store = createMemoryTokenStore("database-refresh-token");
  const fetchMock = installOneDriveFetch(async () => {
    await new Promise((resolve) => setImmediate(resolve));
    return {
      status: 200,
      body: {
        access_token: "shared-access-token",
        refresh_token: "rotated-refresh-token",
        expires_in: 3600
      }
    };
  });
  try {
    const client = createOneDriveClient(createConfig(), createLogger(), store);
    await Promise.all([
      upload(client, "/Orders/concurrent-a.pdf"),
      upload(client, "/Orders/concurrent-b.pdf")
    ]);

    assert.equal(fetchMock.tokenRequests.length, 1);
    assert.equal(fetchMock.graphRequests.length, 2);
    assert.equal(fetchMock.uploadRequests.length, 2);
  } finally {
    fetchMock.restore();
  }
});
