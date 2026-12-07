const { Router } = require("express");

const dbApi = require("../../db");
const { createLazadaClient } = require("../../platforms/lazadaClient");
const { createShopeeClient } = require("../../platforms/shopeeClient");
const { verifyLazadaReauthState } = require("../../auth/lazadaReauthState");
const { verifyShopeeAuthState } = require("../../auth/shopeeAuthState");
const { exportShopsJsonFromDb } = require("./shopConfigMirror");

const router = Router();

function resolveShop(db, shopId) {
  if (!db) {
    return null;
  }
  return dbApi.getPersistedShopConfigById(db, shopId);
}

function createLogger() {
  return {
    info(msg, meta) {
      console.log(`[auth] ${msg}`, meta ? JSON.stringify(meta) : "");
    },
    warn(msg, meta) {
      console.warn(`[auth] ${msg}`, meta ? JSON.stringify(meta) : "");
    },
    error(msg, meta) {
      console.error(`[auth] ${msg}`, meta ? JSON.stringify(meta) : "");
    }
  };
}

function escapeHtml(value) {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderHtmlPage({ title, body }) {
  return `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head>
  <body style="font-family:sans-serif;margin:24px;">
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(body)}</p>
  </body>
</html>`;
}

function sendHtml(res, statusCode, payload) {
  return res.status(statusCode).type("html").send(renderHtmlPage(payload));
}

function resolveShopeeCallbackShopId(query) {
  const rawShopId = query && (query.shop_id || query.main_account_id);
  return String(rawShopId || "").trim();
}

function toExpiryEpoch(nowSec, expireInValue) {
  const parsed = Number(expireInValue);
  return Number.isFinite(parsed) && parsed > 0 ? nowSec + parsed : 0;
}

router.get("/lazada/auth/callback", async (req, res) => {
  const db = req.app.locals.webhookDb;
  const logger = createLogger();

  if (!db) {
    return sendHtml(res, 500, {
      title: "Authorization Failed",
      body: "Dashboard database is not available."
    });
  }

  try {
    const errorCode = String(req.query.error || "").trim();
    if (errorCode) {
      const reason = String(req.query.error_description || errorCode);
      return sendHtml(res, 400, {
        title: "Authorization Failed",
        body: `Lazada returned an authorization error: ${reason}`
      });
    }

    const code = String(req.query.code || "").trim();
    const state = String(req.query.state || "").trim();
    if (!code || !state) {
      return sendHtml(res, 400, {
        title: "Invalid Callback",
        body: "Missing code or state parameter from Lazada."
      });
    }

    const stateSecret = String(process.env.LAZADA_AUTH_STATE_SECRET || "").trim();
    if (!stateSecret) {
      throw new Error("LAZADA_AUTH_STATE_SECRET not configured");
    }
    const stateMaxAgeMs = Number(process.env.LAZADA_AUTH_STATE_MAX_AGE_MS || 30 * 60 * 1000);
    const verifiedState = verifyLazadaReauthState({
      state,
      secret: stateSecret,
      maxAgeMs: stateMaxAgeMs
    });

    const shop = resolveShop(db, verifiedState.shopId);
    if (!shop) {
      throw new Error(`Shop ${verifiedState.shopId} not found`);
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
    exportShopsJsonFromDb(db);

    return sendHtml(res, 200, {
      title: "Authorization Completed",
      body: `Shop "${shop.shopName || shop.id}" was authorized successfully. You can close this tab.`
    });
  } catch (error) {
    logger.error("Lazada auth callback failed", {
      error: String(error && error.message ? error.message : error)
    });
    return sendHtml(res, 500, {
      title: "Authorization Failed",
      body: String(error && error.message ? error.message : error)
    });
  }
});

router.get("/shopee/auth/callback", async (req, res) => {
  const db = req.app.locals.webhookDb;
  const logger = createLogger();

  if (!db) {
    return sendHtml(res, 500, {
      title: "Authorization Failed",
      body: "Dashboard database is not available."
    });
  }

  try {
    const errorCode = String(req.query.error || "").trim();
    if (errorCode) {
      const reason = String(req.query.error_description || errorCode);
      return sendHtml(res, 400, {
        title: "Authorization Failed",
        body: `Shopee returned an authorization error: ${reason}`
      });
    }

    const code = String(req.query.code || "").trim();
    const state = String(req.query.state || "").trim();
    if (!code || !state) {
      return sendHtml(res, 400, {
        title: "Invalid Callback",
        body: "Missing code or state parameter from Shopee."
      });
    }

    const stateSecret = String(process.env.SHOPEE_AUTH_STATE_SECRET || "").trim();
    if (!stateSecret) {
      throw new Error("SHOPEE_AUTH_STATE_SECRET not configured");
    }
    const stateMaxAgeMs = Number(process.env.SHOPEE_AUTH_STATE_MAX_AGE_MS || 30 * 60 * 1000);
    const verifiedState = verifyShopeeAuthState({
      state,
      secret: stateSecret,
      maxAgeMs: stateMaxAgeMs
    });

    const shop = resolveShop(db, verifiedState.shopId);
    if (!shop) {
      throw new Error(`Shop ${verifiedState.shopId} not found`);
    }

    const callbackShopId = resolveShopeeCallbackShopId(req.query);
    const exchangeShopId = callbackShopId || String(shop.shopId || "").trim();
    if (!exchangeShopId) {
      return sendHtml(res, 400, {
        title: "Invalid Callback",
        body: "Missing shop_id parameter from Shopee."
      });
    }

    const client = createShopeeClient(shop, logger);
    const tokenResponse = await client.exchangeCodeForToken({
      code,
      shopId: exchangeShopId
    });

    const nowSec = Math.floor(Date.now() / 1000);
    const updatedShop = {
      ...shop,
      enabled: true,
      shopId: String(callbackShopId || shop.shopId || ""),
      accessToken: shop.accessToken,
      refreshToken: shop.refreshToken,
      tokenExpiryEpochSec:
        Number(shop.tokenExpiryEpochSec) || toExpiryEpoch(nowSec, tokenResponse.expire_in),
      refreshExpiryEpochSec:
        Number(shop.refreshExpiryEpochSec) ||
        toExpiryEpoch(nowSec, tokenResponse.refresh_token_expire_in),
      reauthStatus: "completed",
      reauthCompletedAt: new Date().toISOString(),
      lastReauthError: null
    };
    dbApi.upsertShops(db, [updatedShop]);
    exportShopsJsonFromDb(db);

    return sendHtml(res, 200, {
      title: "Authorization Completed",
      body: `Shopee shop "${updatedShop.shopName || updatedShop.id}" was authorized successfully. You can close this tab.`
    });
  } catch (error) {
    logger.error("Shopee auth callback failed", {
      error: String(error && error.message ? error.message : error)
    });
    return sendHtml(res, 500, {
      title: "Authorization Failed",
      body: String(error && error.message ? error.message : error)
    });
  }
});

module.exports = router;
