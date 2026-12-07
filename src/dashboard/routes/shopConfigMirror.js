const fs = require("node:fs");
const path = require("node:path");

const SHOPS_CONFIG_PATH = path.resolve(
  process.cwd(),
  process.env.SHOPS_CONFIG_PATH || "./config/shops.json"
);

function parseConfigJson(raw) {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function normalizePlatform(value) {
  return String(value || "").trim().toLowerCase();
}

function normalizeString(value, fallback = "") {
  if (value == null) {
    return fallback;
  }
  const normalized = String(value).trim();
  return normalized.length > 0 ? normalized : fallback;
}

function buildFallbackShop(row) {
  const id = normalizeString(row && row.id);
  const platform = normalizePlatform(row && row.platform);
  const base = {
    id,
    platform,
    enabled: row && row.enabled === 1,
    shopName: normalizeString(row && row.shop_name, id)
  };

  if (platform === "lazada") {
    return {
      ...base,
      sellerId: normalizeString(row && row.seller_id),
      shortCode: normalizeString(row && row.short_code),
      region: "my",
      apiHost: "https://api.lazada.com.my",
      appKey: "",
      appSecret: "",
      accessToken: "",
      refreshToken: "",
      tokenExpiryEpochSec: 0,
      awbDocType: "PDF",
      statusFilter: "toship"
    };
  }

  if (platform === "shopee") {
    return {
      ...base,
      apiHost: "https://partner.shopeemobile.com",
      partnerId: "",
      partnerKey: "",
      shopId: "",
      accessToken: "",
      refreshToken: "",
      tokenExpiryEpochSec: 0,
      statusFilter: "READY_TO_SHIP"
    };
  }

  return base;
}

function toCanonicalShop(row) {
  const fallback = buildFallbackShop(row);
  const persisted = parseConfigJson(row && row.config_json);
  if (!persisted) {
    return fallback;
  }

  return {
    ...fallback,
    ...persisted,
    id: fallback.id,
    platform: fallback.platform,
    enabled: fallback.enabled,
    shopName: normalizeString(persisted.shopName, fallback.shopName),
    sellerId: normalizeString(persisted.sellerId, fallback.sellerId),
    shortCode: normalizeString(persisted.shortCode, fallback.shortCode)
  };
}

function getPersistedShops(db) {
  if (!db) {
    return [];
  }

  const rows = db
    .prepare(
      `
        SELECT id, platform, shop_name, seller_id, short_code, enabled, config_json
        FROM shops
        ORDER BY platform, shop_name, id
      `
    )
    .all();

  return rows.map((row) => toCanonicalShop(row));
}

function getPersistedShopById(db, shopId) {
  if (!db) {
    return null;
  }

  const row = db
    .prepare(
      `
        SELECT id, platform, shop_name, seller_id, short_code, enabled, config_json
        FROM shops
        WHERE id = ?
      `
    )
    .get(String(shopId));

  return row ? toCanonicalShop(row) : null;
}

// The mirror holds marketplace tokens and partner keys: owner read/write only.
const SECRET_FILE_MODE = 0o600;

function restrictToOwner(filePath) {
  try {
    fs.chmodSync(filePath, SECRET_FILE_MODE);
  } catch (error) {
    // Best effort: some filesystems (and Windows) do not support POSIX modes.
    console.warn(`[dashboard] Could not restrict permissions on ${path.basename(filePath)}: ${error.code || error.message}`);
  }
}

function writeShopsJson(shops) {
  if (!Array.isArray(shops)) {
    throw new Error("Shops config write requires an array");
  }

  fs.mkdirSync(path.dirname(SHOPS_CONFIG_PATH), { recursive: true });
  const backupPath = `${SHOPS_CONFIG_PATH}.bak`;
  if (fs.existsSync(SHOPS_CONFIG_PATH)) {
    fs.copyFileSync(SHOPS_CONFIG_PATH, backupPath);
    restrictToOwner(backupPath);
  }

  const tempPath = `${SHOPS_CONFIG_PATH}.tmp`;
  fs.writeFileSync(tempPath, `${JSON.stringify(shops, null, 2)}\n`, {
    encoding: "utf8",
    mode: SECRET_FILE_MODE
  });
  // `mode` only applies when the file is created; cover a leftover .tmp too.
  restrictToOwner(tempPath);
  fs.renameSync(tempPath, SHOPS_CONFIG_PATH);
  restrictToOwner(SHOPS_CONFIG_PATH);
}

function exportShopsJsonFromDb(db) {
  if (!db) {
    throw new Error("Cannot export shops.json without a database handle");
  }
  const shops = getPersistedShops(db);
  writeShopsJson(shops);
  return shops;
}

module.exports = {
  getPersistedShops,
  getPersistedShopById,
  exportShopsJsonFromDb
};
