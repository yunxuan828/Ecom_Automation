const fs = require("node:fs");
const path = require("node:path");
const ExcelJS = require("exceljs");

const { ensureDir } = require("./utils/fs");
const {
  nowIso,
  toDateId,
  toLocalDateId,
  toDateTimeIdsInTimezone
} = require("./utils/time");
const {
  LAZADA_SELLER_EXPORT_FILE_PREFIX,
  LAZADA_SELLER_EXPORT_SHEET_NAME,
  LAZADA_SELLER_EXPORT_HEADERS,
  LAZADA_SELLER_EXPORT_TEXT_COLUMN_KEYS,
  flattenLazadaSellerExportRows
} = require("./platforms/lazadaSellerExport");
const {
  SHOPEE_SELLER_EXPORT_FILE_PREFIX,
  SHOPEE_SELLER_EXPORT_SHEET_NAME,
  SHOPEE_SELLER_EXPORT_HEADERS,
  SHOPEE_SELLER_EXPORT_TEXT_COLUMN_KEYS,
  SHOPEE_SELLER_EXPORT_FINANCIAL_COLUMN_KEYS,
  flattenShopeeSellerExportRows
} = require("./platforms/shopeeSellerExport");

const MAX_CELL_CHARS = 32000;

function truncateCellText(value) {
  const text = String(value);
  if (text.length <= MAX_CELL_CHARS) {
    return text;
  }
  return `${text.slice(0, MAX_CELL_CHARS - 14)}...[truncated]`;
}

function toCellValue(value) {
  if (value === undefined || value === null) {
    return "";
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "string") {
    return truncateCellText(value);
  }
  return truncateCellText(JSON.stringify(value));
}

function applySheetChrome(sheet, { withAutoFilter = true } = {}) {
  sheet.views = [{ state: "frozen", ySplit: 1 }];
  sheet.getRow(1).font = { bold: true };
  if (withAutoFilter) {
    sheet.autoFilter = {
      from: {
        row: 1,
        column: 1
      },
      to: {
        row: 1,
        column: sheet.columns.length
      }
    };
  }
}

function autoSizeColumns(sheet, { min = 12, max = 60 } = {}) {
  for (const column of sheet.columns) {
    let width = min;
    const headerText = column.header ? String(column.header) : "";
    width = Math.max(width, Math.min(max, headerText.length + 2));
    column.eachCell({ includeEmpty: true }, (cell) => {
      const cellValue = cell.value === undefined || cell.value === null ? "" : String(cell.value);
      width = Math.max(width, Math.min(max, cellValue.length + 2));
    });
    column.width = width;
  }
}

function collectDynamicKeys(records) {
  const keys = new Set();
  for (const record of records) {
    if (!record || typeof record !== "object" || Array.isArray(record)) {
      continue;
    }
    for (const key of Object.keys(record)) {
      keys.add(key);
    }
  }
  return Array.from(keys).sort();
}

function resolveLocalDateId(value) {
  if (!value) {
    return null;
  }
  const parsed = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    return null;
  }
  return toLocalDateId(parsed);
}

function filterDiscoveriesForReport(discoveries, reportDateId) {
  return (discoveries || []).filter((row) => {
    const localDateId =
      resolveLocalDateId(row.orderCreatedAt) ||
      resolveLocalDateId(row.orderUpdatedAt) ||
      resolveLocalDateId(row.discoveredAt);
    return localDateId === reportDateId;
  });
}

function filterSellerDiscoveriesForReport(discoveries, reportDateId) {
  return (discoveries || []).filter((row) => resolveLocalDateId(row.orderCreatedAt) === reportDateId);
}

function sanitizePathSegment(value, fallback = "unknown_shop") {
  const raw = String(value || "").trim();
  const normalized = raw.replace(/[<>:"/\\|?*\u0000-\u001F]/g, "_");
  return normalized || fallback;
}

function getSellerExportCycleIds(cycleStartedAt, callerName) {
  const cycleStart =
    cycleStartedAt instanceof Date ? new Date(cycleStartedAt.getTime()) : new Date(cycleStartedAt);
  if (
    cycleStartedAt === undefined ||
    cycleStartedAt === null ||
    Number.isNaN(cycleStart.getTime())
  ) {
    throw new Error(`${callerName} requires a valid cycleStartedAt`);
  }
  return toDateTimeIdsInTimezone(cycleStart);
}

function buildLazadaSellerExportFileInfo({
  shopId,
  reportOutputDir,
  cycleStartedAt
}) {
  const { dateId: reportDateId, timeId } = getSellerExportCycleIds(
    cycleStartedAt,
    "buildLazadaSellerExportFileInfo"
  );
  const safeShopId = sanitizePathSegment(shopId);
  const fileName = `${LAZADA_SELLER_EXPORT_FILE_PREFIX}_${safeShopId}_${reportDateId}_(${timeId}).xlsx`;
  const outputDir = path.resolve(reportOutputDir, safeShopId);
  const filePath = path.resolve(outputDir, fileName);
  return {
    safeShopId,
    fileName,
    filePath,
    outputDir,
    reportDateId
  };
}

function buildShopeeSellerExportFileInfo({
  shopId,
  reportOutputDir,
  cycleStartedAt
}) {
  const { dateId: reportDateId, timeId } = getSellerExportCycleIds(
    cycleStartedAt,
    "buildShopeeSellerExportFileInfo"
  );
  const safeShopId = sanitizePathSegment(shopId);
  const fileName = `${SHOPEE_SELLER_EXPORT_FILE_PREFIX}_${safeShopId}_${reportDateId}_(${timeId}).xlsx`;
  const outputDir = path.resolve(reportOutputDir, safeShopId);
  const filePath = path.resolve(outputDir, fileName);
  return {
    safeShopId,
    fileName,
    filePath,
    outputDir,
    reportDateId
  };
}

function toDiscoveryDateToken(localDateId) {
  const text = String(localDateId || "");
  if (!/^\d{8}$/.test(text)) {
    return text;
  }
  return `${text.slice(6, 8)}${text.slice(4, 6)}${text.slice(0, 4)}`;
}

function buildDiscoveryReportFileInfo({
  reportOutputDir,
  reportDateId = toLocalDateId()
}) {
  const fileName = `LazadaDiscovery_${toDiscoveryDateToken(reportDateId)}.xlsx`;
  const filePath = path.resolve(reportOutputDir, fileName);
  return {
    fileName,
    filePath,
    reportDateId
  };
}

function buildMetadataSheet(workbook, summary, config, generatedAt, reportDateId, reportRowCount) {
  const sheet = workbook.addWorksheet("Meta");
  sheet.columns = [
    { header: "Key", key: "key", width: 28 },
    { header: "Value", key: "value", width: 80 }
  ];
  const rows = [
    ["run_id", summary.runId || ""],
    ["generated_at", generatedAt],
    ["shops_enabled", summary.shopsEnabled || 0],
    ["marketplace_writes_enabled", summary.marketplaceWriteEnabled !== false],
    ["discovered_total", summary.discovered || 0],
    ["report_date_id", reportDateId || ""],
    ["report_rows", reportRowCount || 0],
    ["process_limit_per_run", config.processLimitPerRun || 0],
    ["discovery_window_hours", config.discoveryWindowHours || 0],
    ["discovery_today_only", config.discoveryTodayOnly === true],
    ["report_output_dir", config.discoveryReportOutputDir || ""]
  ];
  for (const [key, value] of rows) {
    sheet.addRow({ key, value });
  }
  applySheetChrome(sheet);
}

function buildDiscoveryPackagesSheet(workbook, discoveries) {
  const sheet = workbook.addWorksheet("Packages");
  sheet.columns = [
    { header: "Discovered At", key: "discovered_at", width: 24 },
    { header: "Platform", key: "platform", width: 14 },
    { header: "Shop ID", key: "shop_id", width: 18 },
    { header: "Shop Name", key: "shop_name", width: 28 },
    { header: "Region", key: "region", width: 12 },
    { header: "Order ID", key: "order_id", width: 24 },
    { header: "Package Key", key: "package_key", width: 24 },
    { header: "Status Filter Applied", key: "status_filter_applied", width: 22 },
    { header: "Order Status", key: "order_status", width: 18 },
    { header: "Buyer Name", key: "buyer_name", width: 24 },
    { header: "Courier", key: "courier", width: 18 },
    { header: "Tracking Number", key: "tracking_number", width: 28 },
    { header: "Qty Total", key: "qty_total", width: 12 },
    { header: "Package Items Count", key: "package_items_count", width: 18 },
    { header: "Order Created At", key: "order_created_at", width: 24 },
    { header: "Order Updated At", key: "order_updated_at", width: 24 },
    { header: "Item Summary", key: "item_summary", width: 48 },
    { header: "SKU Summary", key: "sku_summary", width: 36 },
    { header: "Order JSON", key: "order_json", width: 60 },
    { header: "Package Items JSON", key: "package_items_json", width: 60 }
  ];

  for (const row of discoveries) {
    sheet.addRow({
      discovered_at: row.discoveredAt || "",
      platform: row.platform || "",
      shop_id: row.shopId || "",
      shop_name: row.shopName || "",
      region: row.region || "",
      order_id: row.orderId || "",
      package_key: row.packageKey || "",
      status_filter_applied: row.statusFilterApplied || "",
      order_status: row.marketplaceStatusBefore || "",
      buyer_name: row.buyerName || "",
      courier: row.courier || "",
      tracking_number: row.trackingNumber || "",
      qty_total: row.qtyTotal || 0,
      package_items_count: row.packageItemsCount || 0,
      order_created_at: row.orderCreatedAt || "",
      order_updated_at: row.orderUpdatedAt || "",
      item_summary: row.itemSummary || "",
      sku_summary: row.skuSummary || "",
      order_json: toCellValue(row.rawOrder),
      package_items_json: toCellValue(row.rawPackageItems)
    });
  }

  applySheetChrome(sheet);
  autoSizeColumns(sheet);
}

function buildOrdersRawSheet(workbook, discoveries) {
  const seen = new Map();
  for (const row of discoveries) {
    const dedupeKey = `${row.shopId || ""}:${row.orderId || ""}`;
    if (!seen.has(dedupeKey)) {
      seen.set(dedupeKey, {
        shopId: row.shopId || "",
        shopName: row.shopName || "",
        region: row.region || "",
        orderId: row.orderId || "",
        rawOrder: row.rawOrder || {}
      });
    }
  }

  const orders = Array.from(seen.values());
  const orderKeys = collectDynamicKeys(orders.map((row) => row.rawOrder));
  const sheet = workbook.addWorksheet("OrdersRaw");
  sheet.columns = [
    { header: "Shop ID", key: "shop_id", width: 18 },
    { header: "Shop Name", key: "shop_name", width: 28 },
    { header: "Region", key: "region", width: 12 },
    { header: "Order ID", key: "order_id", width: 24 },
    ...orderKeys.map((key) => ({
      header: key,
      key,
      width: 24
    }))
  ];

  for (const row of orders) {
    const excelRow = {
      shop_id: row.shopId,
      shop_name: row.shopName,
      region: row.region,
      order_id: row.orderId
    };
    for (const key of orderKeys) {
      excelRow[key] = toCellValue(row.rawOrder ? row.rawOrder[key] : "");
    }
    sheet.addRow(excelRow);
  }

  applySheetChrome(sheet);
  autoSizeColumns(sheet);
}

function buildPackageItemsRawSheet(workbook, discoveries) {
  const items = [];
  for (const row of discoveries) {
    const packageItems = Array.isArray(row.rawPackageItems) ? row.rawPackageItems : [];
    for (let index = 0; index < packageItems.length; index += 1) {
      items.push({
        shopId: row.shopId || "",
        shopName: row.shopName || "",
        region: row.region || "",
        orderId: row.orderId || "",
        packageKey: row.packageKey || "",
        itemIndex: index + 1,
        rawItem: packageItems[index] || {}
      });
    }
  }

  const itemKeys = collectDynamicKeys(items.map((row) => row.rawItem));
  const sheet = workbook.addWorksheet("PackageItemsRaw");
  sheet.columns = [
    { header: "Shop ID", key: "shop_id", width: 18 },
    { header: "Shop Name", key: "shop_name", width: 28 },
    { header: "Region", key: "region", width: 12 },
    { header: "Order ID", key: "order_id", width: 24 },
    { header: "Package Key", key: "package_key", width: 24 },
    { header: "Item Index", key: "item_index", width: 12 },
    ...itemKeys.map((key) => ({
      header: key,
      key,
      width: 24
    }))
  ];

  for (const row of items) {
    const excelRow = {
      shop_id: row.shopId,
      shop_name: row.shopName,
      region: row.region,
      order_id: row.orderId,
      package_key: row.packageKey,
      item_index: row.itemIndex
    };
    for (const key of itemKeys) {
      excelRow[key] = toCellValue(row.rawItem ? row.rawItem[key] : "");
    }
    sheet.addRow(excelRow);
  }

  applySheetChrome(sheet);
  autoSizeColumns(sheet);
}

async function buildDailyReport({ rows, reportOutputDir }) {
  ensureDir(reportOutputDir);
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("To Ship");
  sheet.columns = [
    { header: "Platform", key: "platform", width: 12 },
    { header: "Shop ID", key: "shop_id", width: 18 },
    { header: "Order ID", key: "order_id", width: 24 },
    { header: "Package Key", key: "package_key", width: 24 },
    { header: "Buyer Name", key: "buyer_name", width: 22 },
    { header: "Item Summary", key: "item_summary", width: 48 },
    { header: "SKU Summary", key: "sku_summary", width: 36 },
    { header: "Qty Total", key: "qty_total", width: 12 },
    { header: "Courier", key: "courier", width: 18 },
    { header: "Tracking Number", key: "tracking_number", width: 28 },
    { header: "Status Before", key: "status_before", width: 18 },
    { header: "Status After", key: "status_after", width: 18 },
    { header: "AWB OneDrive Path", key: "awb_onedrive_path", width: 55 },
    { header: "Processed At", key: "processed_at", width: 26 }
  ];

  for (const row of rows) {
    sheet.addRow(row);
  }

  sheet.views = [{ state: "frozen", ySplit: 1 }];
  sheet.getRow(1).font = { bold: true };

  const dateId = toDateId();
  const fileName = `ToShipped_${dateId}.xlsx`;
  const filePath = path.resolve(reportOutputDir, fileName);

  await workbook.xlsx.writeFile(filePath);
  const content = fs.readFileSync(filePath);

  return {
    fileName,
    filePath,
    content
  };
}

async function buildDiscoveryReport({ discoveries, reportOutputDir, summary, config }) {
  ensureDir(reportOutputDir);
  const workbook = new ExcelJS.Workbook();
  const generatedAt = nowIso();
  const reportDateId = toLocalDateId();
  const reportDiscoveries = filterDiscoveriesForReport(discoveries, reportDateId);

  buildMetadataSheet(workbook, summary, config, generatedAt, reportDateId, reportDiscoveries.length);
  buildDiscoveryPackagesSheet(workbook, reportDiscoveries);
  buildOrdersRawSheet(workbook, reportDiscoveries);
  buildPackageItemsRawSheet(workbook, reportDiscoveries);

  const fileInfo = buildDiscoveryReportFileInfo({
    reportOutputDir,
    reportDateId
  });
  const fileName = fileInfo.fileName;
  const filePath = fileInfo.filePath;

  await workbook.xlsx.writeFile(filePath);
  return {
    fileName,
    filePath,
    rowCount: reportDiscoveries.length,
    reportDateId
  };
}

async function buildLazadaSellerExport({
  shopId,
  discoveries,
  reportOutputDir,
  cycleStartedAt
}) {
  if (!shopId) {
    throw new Error("buildLazadaSellerExport requires shopId");
  }
  const fileInfo = buildLazadaSellerExportFileInfo({
    shopId,
    reportOutputDir,
    cycleStartedAt
  });
  const shopDiscoveries = (discoveries || []).filter(
    (row) =>
      row &&
      typeof row === "object" &&
      (!row.platform || String(row.platform).toLowerCase() === "lazada") &&
      String(row.shopId || "") === String(shopId)
  );
  const workbook = new ExcelJS.Workbook();
  const rows = flattenLazadaSellerExportRows(shopDiscoveries);
  if (!rows.length) {
    return null;
  }
  ensureDir(fileInfo.outputDir);
  const sheet = workbook.addWorksheet(LAZADA_SELLER_EXPORT_SHEET_NAME);
  sheet.columns = LAZADA_SELLER_EXPORT_HEADERS.map((header) => ({
    header,
    key: header,
    width: Math.max(14, Math.min(40, String(header).length + 2))
  }));
  const textColumns = new Set(LAZADA_SELLER_EXPORT_TEXT_COLUMN_KEYS);
  for (let columnIndex = 0; columnIndex < LAZADA_SELLER_EXPORT_HEADERS.length; columnIndex += 1) {
    const header = LAZADA_SELLER_EXPORT_HEADERS[columnIndex];
    if (textColumns.has(header)) {
      sheet.getColumn(columnIndex + 1).numFmt = "@";
    }
  }

  for (const row of rows) {
    const excelRow = {};
    for (const header of LAZADA_SELLER_EXPORT_HEADERS) {
      excelRow[header] = toCellValue(row[header]);
    }
    sheet.addRow(excelRow);
  }

  applySheetChrome(sheet, { withAutoFilter: false });
  autoSizeColumns(sheet, { min: 12, max: 48 });

  const fileName = fileInfo.fileName;
  const filePath = fileInfo.filePath;
  await workbook.xlsx.writeFile(filePath);
  const content = fs.readFileSync(filePath);

  return {
    shopId: String(shopId),
    fileName,
    filePath,
    rowCount: rows.length,
    reportDateId: fileInfo.reportDateId,
    content
  };
}

async function buildShopeeSellerExport({
  shopId,
  discoveries,
  reportOutputDir,
  cycleStartedAt
}) {
  if (!shopId) {
    throw new Error("buildShopeeSellerExport requires shopId");
  }

  const fileInfo = buildShopeeSellerExportFileInfo({
    shopId,
    reportOutputDir,
    cycleStartedAt
  });
  const shopDiscoveries = (discoveries || []).filter(
    (row) =>
      row &&
      typeof row === "object" &&
      (!row.platform || String(row.platform).toLowerCase() === "shopee") &&
      String(row.shopId || "") === String(shopId)
  );

  const rows = flattenShopeeSellerExportRows(shopDiscoveries);
  if (!rows.length) {
    return null;
  }

  ensureDir(fileInfo.outputDir);
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet(SHOPEE_SELLER_EXPORT_SHEET_NAME);

  sheet.columns = SHOPEE_SELLER_EXPORT_HEADERS.map((header) => ({
    header,
    key: header,
    width: Math.max(14, Math.min(40, String(header).length + 2))
  }));

  const textColumns = new Set(SHOPEE_SELLER_EXPORT_TEXT_COLUMN_KEYS);
  for (let columnIndex = 0; columnIndex < SHOPEE_SELLER_EXPORT_HEADERS.length; columnIndex += 1) {
    const header = SHOPEE_SELLER_EXPORT_HEADERS[columnIndex];
    if (textColumns.has(header)) {
      sheet.getColumn(columnIndex + 1).numFmt = "@";
    }
  }
  const financialColumns = new Set(SHOPEE_SELLER_EXPORT_FINANCIAL_COLUMN_KEYS);
  for (let columnIndex = 0; columnIndex < SHOPEE_SELLER_EXPORT_HEADERS.length; columnIndex += 1) {
    const header = SHOPEE_SELLER_EXPORT_HEADERS[columnIndex];
    if (financialColumns.has(header)) {
      sheet.getColumn(columnIndex + 1).numFmt = "0.00";
    }
  }

  for (const row of rows) {
    const excelRow = {};
    for (const header of SHOPEE_SELLER_EXPORT_HEADERS) {
      excelRow[header] = toCellValue(row[header]);
    }
    sheet.addRow(excelRow);
  }

  applySheetChrome(sheet, { withAutoFilter: false });
  autoSizeColumns(sheet, { min: 12, max: 48 });

  await workbook.xlsx.writeFile(fileInfo.filePath);
  const content = fs.readFileSync(fileInfo.filePath);

  return {
    shopId: String(shopId),
    fileName: fileInfo.fileName,
    filePath: fileInfo.filePath,
    rowCount: rows.length,
    reportDateId: fileInfo.reportDateId,
    content
  };
}

module.exports = {
  buildDailyReport,
  buildDiscoveryReport,
  buildLazadaSellerExport,
  buildLazadaSellerExportFileInfo,
  buildShopeeSellerExport,
  buildShopeeSellerExportFileInfo,
  buildDiscoveryReportFileInfo
};
