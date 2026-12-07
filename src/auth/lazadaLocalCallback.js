const http = require("node:http");
const { URL } = require("node:url");

const dbApi = require("../db");
const { createLazadaClient } = require("../platforms/lazadaClient");
const { verifyLazadaReauthState } = require("./lazadaReauthState");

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
  const persisted = dbApi.getPersistedShopConfigById(db, shopId);
  if (persisted) {
    return persisted;
  }
  const fromConfig = (config.shops || []).find((shop) => String(shop.id) === String(shopId));
  if (!fromConfig) {
    return null;
  }
  dbApi.upsertShops(db, [fromConfig]);
  return dbApi.getPersistedShopConfigById(db, shopId) || { ...fromConfig };
}

async function startLazadaLocalCallbackServer({
  config,
  db,
  logger,
  timeoutMs = 30 * 60 * 1000
}) {
  const lazadaAuthConfig = config.lazadaAuth || {};
  const callbackPath = String(lazadaAuthConfig.callbackPath || "/lazada/auth/callback");
  const callbackHost = lazadaAuthConfig.callbackHost || "127.0.0.1";
  const callbackPort = Number(lazadaAuthConfig.callbackPort || 17888);
  const callbackUrl = `${String(lazadaAuthConfig.callbackBaseUrl || "").replace(/\/+$/, "")}${callbackPath}`;
  const stateSecret = String(lazadaAuthConfig.stateSecret || "").trim();
  const stateMaxAgeMs = Number(lazadaAuthConfig.stateMaxAgeMs || 30 * 60 * 1000);
  if (!stateSecret) {
    throw new Error("LAZADA_AUTH_STATE_SECRET is required to run the local callback helper");
  }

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
              body: "This endpoint is reserved for Lazada OAuth callback."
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
              body: `Lazada returned an authorization error: ${reason}`
            })
          );
          settleAndClose(resolve, reject, new Error(`Lazada OAuth error: ${reason}`));
          return;
        }

        const code = requestUrl.searchParams.get("code");
        const state = requestUrl.searchParams.get("state");
        if (!code || !state) {
          writeHtml(
            res,
            400,
            renderHtmlPage({
              title: "Invalid Callback",
              body: "Missing code or state from Lazada callback."
            })
          );
          settleAndClose(resolve, reject, new Error("Missing code or state in callback"));
          return;
        }

        const verifiedState = verifyLazadaReauthState({
          state,
          secret: stateSecret,
          maxAgeMs: stateMaxAgeMs
        });
        const shop = resolveShopForAuth({
          db,
          config,
          shopId: verifiedState.shopId
        });
        if (!shop) {
          throw new Error(`Shop ${verifiedState.shopId} not found for callback`);
        }

        const client = createLazadaClient(shop, logger);
        const tokenResponse = await client.exchangeCodeForToken({ code });
        const nowSec = Math.floor(Date.now() / 1000);
        const tokenExpiryEpochSec = tokenResponse.expires_in
          ? nowSec + Number(tokenResponse.expires_in)
          : Number(shop.tokenExpiryEpochSec || 0);
        const refreshExpiryEpochSec = tokenResponse.refresh_expires_in
          ? nowSec + Number(tokenResponse.refresh_expires_in)
          : Number(shop.refreshExpiryEpochSec || 0);

        dbApi.updateShopAuthForReauth(db, {
          shopId: shop.id,
          accessToken: shop.accessToken,
          refreshToken: shop.refreshToken,
          tokenExpiryEpochSec,
          refreshExpiryEpochSec,
          enabled: true
        });

        writeHtml(
          res,
          200,
          renderHtmlPage({
            title: "Authorization Completed",
            body: `Shop ${shop.shopName || shop.id} was reauthorized successfully. You can close this tab.`
          })
        );
        settleAndClose(resolve, reject, null, {
          shopId: shop.id,
          shopName: shop.shopName || shop.id,
          tokenExpiryEpochSec,
          refreshExpiryEpochSec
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
      logger.info("Lazada local auth callback server is listening", {
        callbackUrl
      });
    });

    timeoutId = setTimeout(() => {
      const timeoutError = new Error(
        `Timed out waiting for Lazada callback after ${timeoutMs}ms. Keep helper running and retry approval.`
      );
      settleAndClose(resolve, reject, timeoutError);
    }, Math.max(1, Number(timeoutMs)));
  });
}

module.exports = {
  startLazadaLocalCallbackServer
};
