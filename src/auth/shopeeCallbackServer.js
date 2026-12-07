const http = require("node:http");
const { URL } = require("node:url");

const dbApi = require("../db");
const { createShopeeClient } = require("../platforms/shopeeClient");
const { createShopeeAuthState, verifyShopeeAuthState } = require("./shopeeAuthState");

function renderHtmlPage({ title, body }) {
  return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>${title}</title>
  </head>
  <body style="font-family: sans-serif; margin: 24px;">
    <h1>${title}</h1>
    <p>${body}</p>
  </body>
</html>`;
}

function writeHtml(res, statusCode, html) {
  res.statusCode = statusCode;
  res.setHeader("content-type", "text/html; charset=utf-8");
  res.end(html);
}

function resolveShopForAuth({ db, config, shopId }) {
  const mergedFromConfig = dbApi
    .mergeShopsWithPersistedAuth(db, config.shops || [])
    .find((shop) => String(shop.id) === String(shopId));
  if (mergedFromConfig) {
    dbApi.upsertShops(db, [mergedFromConfig]);
    return dbApi.getPersistedShopConfigById(db, shopId) || { ...mergedFromConfig };
  }
  return dbApi.getPersistedShopConfigById(db, shopId);
}

function buildRedirectUri(callbackUrl, state) {
  const parsed = new URL(String(callbackUrl || ""));
  parsed.searchParams.set("state", String(state));
  return parsed.toString();
}

function toExpiryEpoch(nowSec, expireInValue) {
  const parsed = Number(expireInValue);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return 0;
  }
  return nowSec + parsed;
}

async function startShopeeCallbackServer({
  config,
  db,
  logger,
  shopId,
  timeoutMs = 30 * 60 * 1000
}) {
  const normalizedShopId = String(shopId || "").trim();
  if (!normalizedShopId) {
    throw new Error("Shopee auth helper requires --shop-id");
  }
  const shopeeAuthConfig = config.shopeeAuth || {};
  const callbackPath = String(shopeeAuthConfig.callbackPath || "/shopee/auth/callback");
  const callbackHost = shopeeAuthConfig.callbackHost || "127.0.0.1";
  const callbackPort = Number(shopeeAuthConfig.callbackPort || 17988);
  const callbackUrl = `${String(shopeeAuthConfig.callbackBaseUrl || "").replace(/\/+$/, "")}${callbackPath}`;
  const stateSecret = String(shopeeAuthConfig.stateSecret || "").trim();
  const stateMaxAgeMs = Number(shopeeAuthConfig.stateMaxAgeMs || 30 * 60 * 1000);
  if (!stateSecret) {
    throw new Error("SHOPEE_AUTH_STATE_SECRET is required to run Shopee auth callback helper");
  }

  const initialShop = resolveShopForAuth({
    db,
    config,
    shopId: normalizedShopId
  });
  if (!initialShop) {
    throw new Error(`Shop ${normalizedShopId} not found in DB or shops config`);
  }
  if (String(initialShop.platform || "").toLowerCase() !== "shopee") {
    throw new Error(`Shop ${normalizedShopId} is not a Shopee platform shop`);
  }
  const authState = createShopeeAuthState({
    shopId: initialShop.id,
    secret: stateSecret
  });
  const redirectUri = buildRedirectUri(callbackUrl, authState);
  const shopeeClient = createShopeeClient(initialShop, logger);
  const authorizeUrl = shopeeClient.buildAuthorizeUrl({
    redirectUri,
    authBaseUrl: shopeeAuthConfig.authHost
  });

  let settled = false;
  let timeoutId = null;
  let server = null;

  const settleAndClose = (resolve, reject, err, value) => {
    if (settled) {
      return;
    }
    settled = true;
    if (timeoutId) {
      clearTimeout(timeoutId);
    }
    if (server) {
      server.close(() => {
        if (err) {
          reject(err);
          return;
        }
        resolve(value);
      });
      return;
    }
    if (err) {
      reject(err);
      return;
    }
    resolve(value);
  };

  return new Promise((resolve, reject) => {
    server = http.createServer(async (req, res) => {
      try {
        const requestUrl = new URL(req.url || "/", callbackUrl || `http://${callbackHost}:${callbackPort}`);
        if (requestUrl.pathname !== callbackPath) {
          writeHtml(
            res,
            404,
            renderHtmlPage({
              title: "Not Found",
              body: "This endpoint is reserved for Shopee OAuth callback."
            })
          );
          return;
        }
        if (req.method !== "GET") {
          res.statusCode = 405;
          res.setHeader("allow", "GET");
          res.end("Method Not Allowed");
          return;
        }

        const errorCode = requestUrl.searchParams.get("error");
        if (errorCode) {
          const reason = requestUrl.searchParams.get("error_description") || errorCode;
          writeHtml(
            res,
            400,
            renderHtmlPage({
              title: "Authorization Failed",
              body: `Shopee returned an authorization error: ${reason}`
            })
          );
          settleAndClose(resolve, reject, new Error(`Shopee OAuth error: ${reason}`));
          return;
        }

        const code = requestUrl.searchParams.get("code");
        const state = requestUrl.searchParams.get("state");
        const callbackShopId =
          requestUrl.searchParams.get("shop_id") || requestUrl.searchParams.get("main_account_id");
        if (!code || !state || !callbackShopId) {
          writeHtml(
            res,
            400,
            renderHtmlPage({
              title: "Invalid Callback",
              body: "Missing code, state, or shop_id from Shopee callback."
            })
          );
          settleAndClose(
            resolve,
            reject,
            new Error("Missing code, state, or shop_id in Shopee callback")
          );
          return;
        }

        const verifiedState = verifyShopeeAuthState({
          state,
          secret: stateSecret,
          maxAgeMs: stateMaxAgeMs
        });
        if (String(verifiedState.shopId) !== String(initialShop.id)) {
          throw new Error(`OAuth state shop mismatch for callback: ${verifiedState.shopId}`);
        }

        const tokenResponse = await shopeeClient.exchangeCodeForToken({
          code,
          shopId: callbackShopId
        });
        const nowSec = Math.floor(Date.now() / 1000);
        const updatedShop = {
          ...initialShop,
          enabled: true,
          shopId: String(initialShop.shopId || callbackShopId),
          accessToken: initialShop.accessToken,
          refreshToken: initialShop.refreshToken,
          tokenExpiryEpochSec:
            Number(initialShop.tokenExpiryEpochSec) ||
            toExpiryEpoch(nowSec, tokenResponse.expire_in),
          refreshExpiryEpochSec:
            Number(initialShop.refreshExpiryEpochSec) ||
            toExpiryEpoch(nowSec, tokenResponse.refresh_token_expire_in),
          reauthStatus: "completed",
          reauthCompletedAt: new Date().toISOString(),
          lastReauthError: null
        };
        dbApi.upsertShops(db, [updatedShop]);

        writeHtml(
          res,
          200,
          renderHtmlPage({
            title: "Authorization Completed",
            body: `Shopee shop ${updatedShop.shopName || updatedShop.id} was authorized successfully. You can close this tab.`
          })
        );
        settleAndClose(resolve, reject, null, {
          shopId: updatedShop.id,
          shopeeShopId: updatedShop.shopId,
          tokenExpiryEpochSec: updatedShop.tokenExpiryEpochSec,
          refreshExpiryEpochSec: updatedShop.refreshExpiryEpochSec
        });
      } catch (error) {
        writeHtml(
          res,
          500,
          renderHtmlPage({
            title: "Authorization Failed",
            body: String(error && error.message ? error.message : error)
          })
        );
        settleAndClose(resolve, reject, error);
      }
    });

    server.on("error", (error) => settleAndClose(resolve, reject, error));

    server.listen(callbackPort, callbackHost, () => {
      logger.info("Shopee auth callback server is listening", {
        shopId: initialShop.id,
        callbackUrl,
        authorizeUrl
      });
    });

    timeoutId = setTimeout(() => {
      const timeoutError = new Error(
        `Timed out waiting for Shopee callback after ${timeoutMs}ms. Keep helper running and retry approval.`
      );
      settleAndClose(resolve, reject, timeoutError);
    }, Math.max(1, Number(timeoutMs)));
  });
}

module.exports = {
  startShopeeCallbackServer
};
