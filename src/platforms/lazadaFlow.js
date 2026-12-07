const fs = require("node:fs");
const path = require("node:path");

const { JOB_STATES } = require("../constants");
const { ensureParentDir } = require("../utils/fs");
const { classifyError } = require("../utils/retry");
const { assertFulfillmentEntriesOk } = require("./lazadaClient");
const { sleep, nowIso, toDateTimeIdsInTimezone, startOfLocalDayIso } = require("../utils/time");

// Order item statuses from Lazada's "Order Status Flow" (docId=120167): only "pending" and
// "repacked" may call /order/fulfill/pack, only "packed" may call /order/package/rts.
const LAZADA_CANCELED_STATUSES = new Set(["canceled", "cancelled"]);
const LAZADA_AWAITING_PACK_STATUS = "pending";
const LAZADA_REPACKED_STATUS = "repacked";
const LAZADA_AWAITING_RTS_STATUS = "packed";
// Already RTS'd or picked up: still fetch the AWB (same rule as Shopee PROCESSED/SHIPPED), never RTS again.
const LAZADA_AWB_ONLY_STATUSES = new Set(["ready_to_ship_pending", "ready_to_ship", "shipped"]);
// Past the warehouse, including the failed-delivery branch of the flow chart.
const LAZADA_FINISHED_STATUSES = new Set([
  "delivered",
  "confirmed",
  "returned",
  "failed_delivery",
  "lost_by_3pl",
  "damaged_by_3pl",
  "shipped_back",
  "shipped_back_success",
  "shipped_back_failed",
  "package_scrapped"
]);
// Retries allowed (lifetime job retry_count) once a package exists, mirroring Shopee's post-ship cap.
const LAZADA_POST_PACK_MAX_RETRIES = 3;
const LAZADA_POST_PACK_ERROR_CODE = "LAZADA_POST_PACK_FAILED";

function summarizeItems(items) {
  return {
    itemSummary: items.map((i) => i.name || i.item_name || i.shop_sku || "item").join(" | "),
    skuSummary: items.map((i) => i.shop_sku || i.sku || "-").join(" | "),
    qtyTotal: items.reduce((sum, i) => sum + Number(i.quantity || i.item_qty || 1), 0)
  };
}

function extractDocInfo(documentPayload) {
  const payload = documentPayload || {};
  const data = payload && payload.data ? payload.data : payload || {};
  const resultData =
    data &&
    data.result &&
    typeof data.result === "object" &&
    data.result.data &&
    typeof data.result.data === "object" &&
    !Array.isArray(data.result.data)
      ? data.result.data
      : null;
  const nestedDocument =
    data && typeof data.document === "object" && !Array.isArray(data.document)
      ? data.document
      : null;
  const candidate = Array.isArray(data.documents) ? data.documents[0] : nestedDocument || resultData || data;
  const documentType =
    candidate.document_type ||
    candidate.doc_type ||
    nestedDocument?.document_type ||
    nestedDocument?.doc_type ||
    resultData?.document_type ||
    resultData?.doc_type ||
    data.document_type ||
    data.doc_type ||
    null;
  return {
    marketplaceDocId: candidate.document_id || candidate.id || null,
    url:
      candidate.document_url ||
      candidate.url ||
      candidate.pdf_url ||
      candidate.file_url ||
      null,
    base64:
      candidate.file_content_base64 ||
      candidate.file ||
      candidate.File ||
      nestedDocument?.file_content_base64 ||
      nestedDocument?.file ||
      nestedDocument?.File ||
      data.file ||
      data.File ||
      candidate.content ||
      null,
    mimeType:
      candidate.mime_type ||
      candidate.mimeType ||
      candidate.MimeType ||
      candidate.file_type ||
      nestedDocument?.mime_type ||
      nestedDocument?.mimeType ||
      nestedDocument?.MimeType ||
      nestedDocument?.file_type ||
      data.mime_type ||
      data.mimeType ||
      data.MimeType ||
      mimeTypeFromDocumentType(documentType) ||
      null,
    documentType:
      documentType ||
      null,
    trackingNumber:
      candidate.tracking_no ||
      candidate.tracking_number ||
      nestedDocument?.tracking_no ||
      nestedDocument?.tracking_number ||
      null,
    courier:
      candidate.shipment_provider ||
      candidate.logistics_provider ||
      nestedDocument?.shipment_provider ||
      nestedDocument?.logistics_provider ||
      null
  };
}

function normalizeMimeType(mimeType) {
  return typeof mimeType === "string" ? mimeType.trim().toLowerCase() : "";
}

function normalizeDocumentType(documentType) {
  return typeof documentType === "string" ? documentType.trim().toLowerCase() : "";
}

function mimeTypeFromDocumentType(documentType) {
  switch (normalizeDocumentType(documentType)) {
    case "pdf":
      return "application/pdf";
    case "html":
      return "text/html";
    case "zpl":
      return "text/plain";
    default:
      return "";
  }
}

function decodeInlineDocumentPayloadToBuffer(payload) {
  if (Buffer.isBuffer(payload)) {
    return payload;
  }
  const raw = String(payload || "").trim();
  if (!raw) {
    return null;
  }
  if (/^<!doctype html/i.test(raw) || /^<html/i.test(raw)) {
    return Buffer.from(raw, "utf8");
  }
  const dataUriMatch = raw.match(/^data:[^;,]+;base64,(.+)$/i);
  const encoded = dataUriMatch ? dataUriMatch[1] : raw;
  const compactEncoded = encoded.replace(/\s+/g, "");
  if (!compactEncoded) {
    return null;
  }
  if (!/^[A-Za-z0-9+/=]+$/.test(compactEncoded)) {
    return Buffer.from(raw, "utf8");
  }
  return Buffer.from(compactEncoded, "base64");
}

function bufferLooksLikePdf(buffer) {
  return Buffer.isBuffer(buffer) && buffer.length >= 4 && buffer.subarray(0, 4).toString("ascii") === "%PDF";
}

function bufferLooksLikeHtml(buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) {
    return false;
  }
  const probe = buffer.subarray(0, 512).toString("utf8").trim().toLowerCase();
  return (
    probe.startsWith("<!doctype html") ||
    probe.startsWith("<html") ||
    (probe.includes("<head") && probe.includes("<body"))
  );
}

function toHtmlRenderRetryableError(error, jobKey, code = "HTML_LABEL_RENDER_FAILED") {
  if (error && error.retryable) {
    return error;
  }
  return createRetryableJobError(
    `${code} for job ${jobKey}: ${String((error && error.message) || error || "unknown render error")}`,
    {
      code,
      resumeState: JOB_STATES.DOC_REQUESTED
    }
  );
}

async function renderHtmlToPdfBuffer({ htmlContent, jobKey, htmlToPdfRenderer }) {
  const html = String(htmlContent || "");
  if (!html.trim()) {
    throw createRetryableJobError(`HTML_LABEL_EMPTY for job ${jobKey}`, {
      code: "HTML_LABEL_EMPTY",
      resumeState: JOB_STATES.DOC_REQUESTED
    });
  }

  if (typeof htmlToPdfRenderer === "function") {
    try {
      const rendered = await htmlToPdfRenderer(html);
      if (!Buffer.isBuffer(rendered) || !rendered.length) {
        throw new Error("Custom HTML-to-PDF renderer returned empty output");
      }
      return rendered;
    } catch (error) {
      throw toHtmlRenderRetryableError(error, jobKey);
    }
  }

  let playwright = null;
  try {
    playwright = require("playwright");
  } catch (error) {
    throw toHtmlRenderRetryableError(error, jobKey, "HTML_LABEL_RENDERER_UNAVAILABLE");
  }

  let browser = null;
  try {
    browser = await playwright.chromium.launch({ headless: true });
    const page = await browser.newPage();
    await page.setContent(html, { waitUntil: "domcontentloaded" });
    const pdfBuffer = await page.pdf({
      printBackground: true,
      preferCSSPageSize: true
    });
    if (!pdfBuffer || !pdfBuffer.length) {
      throw new Error("Rendered PDF is empty");
    }
    return pdfBuffer;
  } catch (error) {
    throw toHtmlRenderRetryableError(error, jobKey);
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
  }
}

async function materializeAwbBuffer({
  documentInfo,
  client,
  logger,
  jobKey,
  htmlToPdfRenderer
}) {
  const inlineBuffer = documentInfo.base64
    ? decodeInlineDocumentPayloadToBuffer(documentInfo.base64)
    : null;
  const documentType = normalizeDocumentType(documentInfo.documentType);
  const preferUrlDownload =
    Boolean(documentInfo.url) &&
    documentType === "pdf" &&
    (!inlineBuffer || !bufferLooksLikePdf(inlineBuffer));

  let awbBuffer = null;
  if (preferUrlDownload) {
    logger.info("Downloading AWB from Lazada signed PDF URL", {
      jobKey,
      documentType: documentInfo.documentType || null
    });
    awbBuffer = await client.downloadDocument(documentInfo.url);
  } else if (inlineBuffer) {
    awbBuffer = inlineBuffer;
  } else if (documentInfo.url) {
    awbBuffer = await client.downloadDocument(documentInfo.url);
  }
  if (!awbBuffer || !awbBuffer.length) {
    return awbBuffer;
  }

  const mimeType = normalizeMimeType(documentInfo.mimeType);
  const shouldRenderHtml =
    mimeType.includes("text/html") ||
    mimeType.includes("application/xhtml+xml") ||
    (!bufferLooksLikePdf(awbBuffer) && bufferLooksLikeHtml(awbBuffer));
  if (!shouldRenderHtml) {
    return awbBuffer;
  }

  logger.info("Converting HTML AWB payload to PDF", {
    jobKey,
    sourceMimeType: documentInfo.mimeType || null
  });
  return renderHtmlToPdfBuffer({
    htmlContent: awbBuffer.toString("utf8"),
    jobKey,
    htmlToPdfRenderer
  });
}

function createRetryableJobError(message, { code, resumeState, resumePatch = {} } = {}) {
  const error = new Error(message);
  error.code = code || null;
  error.retryable = true;
  error.resumeState = resumeState;
  error.resumePatch = resumePatch;
  return error;
}

function itemStatus(item) {
  return String(item?.status || "").trim().toLowerCase();
}

function uniqueValues(values) {
  return Array.from(
    new Set((values || []).map((value) => (value == null ? "" : String(value).trim())).filter(Boolean))
  );
}

// Decides what the worker may do with an order from its item statuses. Canceled items are
// ignored so a partially cancelled order still ships its remaining items.
function resolveLazadaOrderAction(statuses) {
  const active = uniqueValues(statuses).filter((status) => !LAZADA_CANCELED_STATUSES.has(status));
  if (!active.length) {
    return {
      action: "skip",
      skipState: JOB_STATES.SKIPPED_CANCELLED,
      reason: "Order is canceled at pre-flight"
    };
  }
  if (active.includes(LAZADA_REPACKED_STATUS)) {
    // Seller chose "repack" in Seller Center. Like Shopee RETRY_SHIP: alert, never act.
    return { action: "repacked" };
  }
  if (active.every((status) => status === LAZADA_AWAITING_PACK_STATUS)) {
    return { action: "pack" };
  }
  if (active.every((status) => status === LAZADA_AWAITING_RTS_STATUS)) {
    return { action: "awb_and_rts" };
  }
  if (active.every((status) => LAZADA_AWB_ONLY_STATUSES.has(status))) {
    return { action: "awb_only", shipped: active.includes("shipped") };
  }
  if (active.every((status) => LAZADA_FINISHED_STATUSES.has(status))) {
    return {
      action: "skip",
      skipState: JOB_STATES.SKIPPED_ALREADY_SHIPPED,
      reason: `Order already ${active.join("/")} at pre-flight`
    };
  }
  return {
    action: "skip",
    skipState: JOB_STATES.SKIPPED,
    reason: `Unsupported Lazada item status mix at pre-flight: ${active.join(", ")}`
  };
}

// Once /order/fulfill/pack has gone through, the order leaves "pending" and discovery will
// never reset a FAILED_MANUAL job again, so the AWB/RTS would be lost for good. Keep such
// failures retryable up to a cap (mirrors toPostShipDocumentError in shopeeFlow).
function toPostPackError(error, job) {
  if (classifyError(error).retryable) {
    return error;
  }
  const reason = String((error && error.message) || error);
  const retryCount = Number(job.retry_count || 0);
  if (retryCount >= LAZADA_POST_PACK_MAX_RETRIES) {
    const manualError = new Error(
      `${LAZADA_POST_PACK_ERROR_CODE}: order already packed but AWB/RTS still incomplete after ${retryCount} retries: ${reason}`
    );
    manualError.code = LAZADA_POST_PACK_ERROR_CODE;
    manualError.retryable = false;
    return manualError;
  }
  return createRetryableJobError(
    `${LAZADA_POST_PACK_ERROR_CODE}: order already packed, AWB/RTS not completed yet: ${reason}`,
    { code: LAZADA_POST_PACK_ERROR_CODE }
  );
}

// Pack normally returns the tracking number; poll order items briefly as a fallback.
// The number is informational for the new RTS API, so a miss never blocks the AWB.
async function waitForTrackingNumbers({ client, orderId, logger, jobKey }) {
  const maxAttempts = 3;
  const delayMs = 3000;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (attempt > 1) {
      await sleep(delayMs);
    }
    const items = await client.getOrderItems(orderId);
    const trackingNumbers = uniqueValues(items.map((item) => item.tracking_code));
    if (trackingNumbers.length) {
      return {
        trackingNumbers,
        shipmentProvider: items.find((item) => item.shipment_provider)?.shipment_provider || null
      };
    }
    logger.info("Lazada tracking number not ready yet, polling order items", {
      jobKey,
      attempt,
      maxAttempts
    });
  }
  logger.warn("Lazada tracking number still missing after pack; continuing without it", { jobKey });
  return { trackingNumbers: [], shipmentProvider: null };
}

async function discoverLazadaPackages({ shop, client, config, logger }) {
  await client.refreshAccessTokenIfNeeded();

  const createdAfter = config.discoveryTodayOnly
    ? startOfLocalDayIso()
    : new Date(Date.now() - config.discoveryWindowHours * 60 * 60 * 1000).toISOString();
  const status =
    typeof shop.statusFilter === "string" && shop.statusFilter.trim()
      ? shop.statusFilter.trim()
      : undefined;
  const limitPerPage = 50;
  const maxItems = Math.max(1, config.processLimitPerRun);
  let offset = 0;
  const discovered = [];

  while (discovered.length < maxItems) {
    const orders = await client.getOrders({
      status,
      createdAfter,
      limit: limitPerPage,
      offset
    });
    if (!orders.length) {
      break;
    }

    for (const order of orders) {
      const orderId = order.order_id || order.orderId;
      if (!orderId) {
        continue;
      }
      // One job per order: the whole order is packed into one package, as Seller Center's
      // "Pack & Print" does. Per-item jobs used to split multi-item orders into several parcels.
      const items = await client.getOrderItems(orderId);
      if (!items.length) {
        continue;
      }
      const { itemSummary, skuSummary, qtyTotal } = summarizeItems(items);
      discovered.push({
        platform: "lazada",
        shopId: shop.id,
        shopName: shop.shopName || shop.id,
        region: shop.region || null,
        orderId: String(orderId),
        packageKey: String(orderId),
        marketplaceStatusBefore: order.status || status || null,
        buyerName: order.customer_first_name || order.address_shipping?.first_name || null,
        courier: items[0]?.shipment_provider || null,
        trackingNumber: items[0]?.tracking_code || null,
        itemSummary,
        skuSummary,
        qtyTotal,
        statusFilterApplied: status || null,
        orderCreatedAt: order.created_at || order.created_time || null,
        orderUpdatedAt: order.updated_at || order.update_time || null,
        packageItemsCount: items.length,
        discoveredAt: nowIso(),
        rawOrder: order,
        rawPackageItems: items
      });
      if (discovered.length >= maxItems) {
        break;
      }
    }

    if (orders.length < limitPerPage) {
      break;
    }
    offset += limitPerPage;
  }

  logger.info("Discovered Lazada packages", {
    shopId: shop.id,
    discovered: discovered.length
  });
  return discovered;
}

async function waitForAwbDocument({ client, packageIds, docType, logger, jobKey }) {
  const maxAttempts = 6;
  const delayMs = 5000;
  let lastPayload = null;
  const packages = packageIds.map((packageId) => ({ package_id: String(packageId) }));

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const payload = await client.getPackageDocumentByPackages({ packages, docType });
    lastPayload = payload;
    const extracted = extractDocInfo(payload);
    if (extracted.url || extracted.base64) {
      return extracted;
    }
    logger.info("AWB not ready yet, retrying poll", {
      jobKey,
      packageIds,
      attempt,
      maxAttempts
    });
    await sleep(delayMs);
  }
  const error = createRetryableJobError(`DOCUMENT_NOT_READY for job ${jobKey}`, {
    code: "DOCUMENT_NOT_READY",
    resumeState: JOB_STATES.DOC_REQUESTED
  });
  error.payload = lastPayload;
  throw error;
}

async function processLazadaJob({
  job,
  shop,
  client,
  db,
  dbApi,
  config,
  logger,
  repackedAlerts = null
}) {
  await client.refreshAccessTokenIfNeeded();

  // Official rule: read GetOrderItems before pack / RTS and act on the item status.
  const orderItems = await client.getOrderItems(job.order_id);
  if (!orderItems.length) {
    throw new Error(`No order items returned for Lazada order ${job.order_id}`);
  }
  const statuses = orderItems.map(itemStatus);
  const decision = resolveLazadaOrderAction(statuses);

  if (decision.action === "repacked") {
    const alert = {
      shopId: shop.id,
      orderId: String(job.order_id),
      orderStatus: LAZADA_REPACKED_STATUS,
      jobKey: job.job_key,
      jobState: job.state,
      jobUpdatedAt: job.updated_at || null
    };
    logger.warn("Lazada order needs re-packing in Seller Center (repacked)", alert);
    if (Array.isArray(repackedAlerts)) {
      repackedAlerts.push(alert);
    }
    // Job state is left untouched: it proceeds as "packed" once the seller has re-packed.
    return null;
  }
  if (decision.action === "skip") {
    logger.info("Skipping Lazada job at pre-flight due to order status", {
      jobKey: job.job_key,
      orderId: job.order_id,
      statuses: uniqueValues(statuses),
      reason: decision.reason
    });
    dbApi.markJobSkipped(db, job.job_key, decision.reason, decision.skipState);
    return null;
  }

  const activeItems = orderItems.filter((item) => !LAZADA_CANCELED_STATUSES.has(itemStatus(item)));
  const itemSummary = summarizeItems(activeItems);
  const orderItemIds = activeItems.map((item) => item.order_item_id).filter(Boolean);
  let packageIds = uniqueValues(activeItems.map((item) => item.package_id));
  let trackingNumbers = uniqueValues(activeItems.map((item) => item.tracking_code));
  let shipmentProvider =
    activeItems.find((item) => item.shipment_provider)?.shipment_provider || job.courier || null;

  if (decision.action === "pack") {
    const providers = await client.getShipmentProviders({ orderId: job.order_id, orderItemIds });
    if (String(providers.platform_default) !== "1") {
      // The seller would have to choose a 3PL; not supported (our shops are platform-allocated).
      throw new Error(
        `Lazada order ${job.order_id} requires a seller-chosen shipment provider (platform_default=${
          providers.platform_default
        }): ${JSON.stringify(providers.shipment_providers || [])}`
      );
    }
    const packData = await client.fulfillPack({
      orderId: job.order_id,
      orderItemIds,
      shippingAllocateType: providers.shipping_allocate_type || "TFS"
    });
    const packedEntries = (packData.pack_order_list || []).flatMap(
      (entry) => entry.order_item_list || []
    );
    assertFulfillmentEntriesOk(packedEntries, {
      apiPath: "/order/fulfill/pack",
      idField: "order_item_id"
    });
    packageIds = uniqueValues(packedEntries.map((entry) => entry.package_id));
    trackingNumbers = uniqueValues(packedEntries.map((entry) => entry.tracking_number));
    shipmentProvider =
      packedEntries.find((entry) => entry.shipment_provider)?.shipment_provider || shipmentProvider;
    logger.info("Lazada order packed", {
      jobKey: job.job_key,
      orderId: job.order_id,
      packageIds,
      trackingNumbers,
      shipmentProvider
    });
  }

  if (!packageIds.length) {
    throw createRetryableJobError(`PACKAGE_NOT_READY for Lazada order ${job.order_id}`, {
      code: "PACKAGE_NOT_READY"
    });
  }

  // From here on a package exists in Lazada; see toPostPackError.
  try {
    if (!trackingNumbers.length) {
      const polled = await waitForTrackingNumbers({
        client,
        orderId: job.order_id,
        logger,
        jobKey: job.job_key
      });
      trackingNumbers = polled.trackingNumbers;
      shipmentProvider = shipmentProvider || polled.shipmentProvider;
    }
    const trackingNumber = trackingNumbers.join(", ") || job.tracking_number || null;
    dbApi.updateJobState(db, job.job_key, JOB_STATES.DOC_REQUESTED, {
      trackingNumber,
      courier: shipmentProvider || job.courier
    });

    let documentInfo;
    try {
      documentInfo = await waitForAwbDocument({
        client,
        packageIds,
        docType: shop.awbDocType || "PDF",
        logger,
        jobKey: job.job_key
      });
    } catch (error) {
      if (decision.shipped) {
        logger.info("Skipping Lazada job because parcel is already shipped and AWB is unavailable", {
          jobKey: job.job_key,
          packageIds,
          error: String(error.message || error)
        });
        dbApi.markJobSkipped(
          db,
          job.job_key,
          "Order already shipped at marketplace, AWB no longer retrievable from Lazada",
          JOB_STATES.SKIPPED_ALREADY_SHIPPED
        );
        return null;
      }
      throw error;
    }

    const finalShipmentProvider = documentInfo.courier || shipmentProvider || job.courier || null;
    const finalTrackingNumber = documentInfo.trackingNumber || trackingNumber || null;
    dbApi.updateJobState(db, job.job_key, JOB_STATES.DOC_READY, {
      trackingNumber: finalTrackingNumber,
      courier: finalShipmentProvider
    });

    return {
      kind: "lazada_prepared_awb",
      job,
      shopId: shop.id,
      orderItemIds,
      packageId: packageIds[0],
      packageIds,
      itemSummary,
      finalShipmentProvider,
      finalTrackingNumber,
      marketplaceDocId: documentInfo.marketplaceDocId || null,
      // ready_to_ship(_pending) / shipped: RTS was already done, by us or in Seller Center.
      skipReadyToShip: decision.action === "awb_only"
    };
  } catch (error) {
    throw toPostPackError(error, job);
  }
}

function buildBatchPackages(preparedJobs) {
  const packageMap = new Map();
  for (const preparedJob of preparedJobs || []) {
    const packageIds = uniqueValues(
      Array.isArray(preparedJob?.packageIds) && preparedJob.packageIds.length
        ? preparedJob.packageIds
        : [preparedJob?.packageId]
    );
    for (const key of packageIds) {
      if (!packageMap.has(key)) {
        packageMap.set(key, {
          package_id: key,
          order_item_ids: []
        });
      }
      const entry = packageMap.get(key);
      for (const orderItemId of preparedJob.orderItemIds || []) {
        const numericOrderItemId = Number(orderItemId);
        if (!Number.isFinite(numericOrderItemId)) {
          continue;
        }
        if (!entry.order_item_ids.includes(numericOrderItemId)) {
          entry.order_item_ids.push(numericOrderItemId);
        }
      }
    }
  }
  return Array.from(packageMap.values());
}

async function uploadMergedAwbForShop({
  shop,
  client,
  preparedJobs,
  oneDriveClient,
  config,
  logger,
  runId,
  cycleStartedAt,
  writtenMergedAwbPaths
}) {
  // Same rules as uploadMergedShopeeAwbs: name by the immutable cycle-start HHMM, never an
  // AM/PM label (Saturday 13:00 and 14:00 are both PM and would overwrite each other).
  const cycleStart =
    cycleStartedAt instanceof Date ? new Date(cycleStartedAt.getTime()) : new Date(cycleStartedAt);
  if (
    cycleStartedAt === undefined ||
    cycleStartedAt === null ||
    Number.isNaN(cycleStart.getTime())
  ) {
    throw new Error("uploadMergedAwbForShop requires a valid cycleStartedAt");
  }
  if (!(writtenMergedAwbPaths instanceof Set)) {
    throw new Error("uploadMergedAwbForShop requires writtenMergedAwbPaths to be a Set");
  }

  const batchPackages = buildBatchPackages(preparedJobs);
  if (!batchPackages.length) {
    throw new Error(`No batch-ready package_id entries for shop ${shop.id}`);
  }

  await client.refreshAccessTokenIfNeeded();
  const payload = await client.getPackageDocumentByPackages({
    packages: batchPackages,
    docType: shop.awbDocType || "PDF"
  });

  const documentInfo = extractDocInfo(payload);
  if (!documentInfo.url && !documentInfo.base64) {
    throw createRetryableJobError(`DOCUMENT_NOT_READY for shop ${shop.id}`, {
      code: "DOCUMENT_NOT_READY",
      resumeState: JOB_STATES.DOC_READY
    });
  }

  const awbBuffer = await materializeAwbBuffer({
    documentInfo,
    client,
    logger,
    jobKey: `lazada:${shop.id}:batch:${runId}`,
    htmlToPdfRenderer: config.awbHtmlToPdfRenderer
  });
  if (!awbBuffer || !awbBuffer.length) {
    throw new Error(`Merged AWB payload empty for shop ${shop.id}`);
  }

  const { dateId, timeId } = toDateTimeIdsInTimezone(cycleStart);
  const fileName = `${dateId}_(${timeId}).pdf`;
  const localAwbPath = path.resolve(config.awbTempDir, shop.id, fileName);
  const oneDrivePath = `${config.oneDrive.folderAwb}/${shop.id}/${fileName}`;
  if (writtenMergedAwbPaths.has(oneDrivePath)) {
    throw new Error(`Duplicate Lazada merged AWB target path in run: ${oneDrivePath}`);
  }
  ensureParentDir(localAwbPath);
  fs.writeFileSync(localAwbPath, awbBuffer);

  const uploadResult = await oneDriveClient.uploadFile({
    path: oneDrivePath,
    contentType: "application/pdf",
    content: awbBuffer
  });
  writtenMergedAwbPaths.add(oneDrivePath);

  return {
    localAwbPath,
    oneDrivePath,
    oneDriveItemId: uploadResult.id || null,
    marketplaceDocId: documentInfo.marketplaceDocId || null
  };
}

async function finalizePreparedLazadaJob({
  preparedJob,
  mergedAwb,
  client,
  db,
  dbApi
}) {
  const { job } = preparedJob;
  dbApi.updateJobState(db, job.job_key, JOB_STATES.DOC_DOWNLOADED, {
    trackingNumber: preparedJob.finalTrackingNumber || job.tracking_number,
    courier: preparedJob.finalShipmentProvider || job.courier
  });
  dbApi.updateJobState(db, job.job_key, JOB_STATES.ONEDRIVE_DONE, {
    trackingNumber: preparedJob.finalTrackingNumber || job.tracking_number,
    courier: preparedJob.finalShipmentProvider || job.courier
  });

  dbApi.upsertShipmentDocument(db, {
    docKey: `${job.job_key}:awb`,
    jobKey: job.job_key,
    docType: "AWB",
    marketplaceDocId: preparedJob.marketplaceDocId || mergedAwb.marketplaceDocId,
    localPath: mergedAwb.localAwbPath,
    oneDrivePath: mergedAwb.oneDrivePath,
    oneDriveItemId: mergedAwb.oneDriveItemId,
    status: "UPLOADED"
  });

  const marketplaceStatusAfter = preparedJob.skipReadyToShip
    ? "rts_already_completed"
    : "ready_to_ship";
  if (!preparedJob.skipReadyToShip) {
    const packageIds = uniqueValues(
      Array.isArray(preparedJob.packageIds) && preparedJob.packageIds.length
        ? preparedJob.packageIds
        : [preparedJob.packageId]
    );
    try {
      const rtsData = await client.packageReadyToShip({ packageIds });
      assertFulfillmentEntriesOk(rtsData.packages || [], {
        apiPath: "/order/package/rts",
        idField: "package_id"
      });
    } catch (error) {
      throw toPostPackError(error, job);
    }
  }
  dbApi.updateJobState(db, job.job_key, JOB_STATES.MARKETPLACE_UPDATED, {
    marketplaceStatusAfter,
    trackingNumber: preparedJob.finalTrackingNumber,
    courier: preparedJob.finalShipmentProvider
  });

  const reportRow = {
    rowKey: `${job.job_key}:report`,
    platform: job.platform,
    shopId: job.shop_id,
    orderId: job.order_id,
    packageKey: job.package_key,
    buyerName: job.buyer_name,
    itemSummary: preparedJob.itemSummary.itemSummary,
    skuSummary: preparedJob.itemSummary.skuSummary,
    qtyTotal: preparedJob.itemSummary.qtyTotal,
    courier: preparedJob.finalShipmentProvider,
    trackingNumber: preparedJob.finalTrackingNumber,
    statusBefore: job.marketplace_status_before,
    statusAfter: marketplaceStatusAfter,
    awbOneDrivePath: mergedAwb.oneDrivePath,
    processedAt: nowIso()
  };
  dbApi.upsertReportRow(db, reportRow);
  dbApi.updateJobState(db, job.job_key, JOB_STATES.REPORTED, {
    marketplaceStatusAfter,
    trackingNumber: reportRow.trackingNumber,
    courier: reportRow.courier
  });
  dbApi.updateJobState(db, job.job_key, JOB_STATES.DONE, {});

  return {
    reportRow,
    oneDrivePath: mergedAwb.oneDrivePath
  };
}

module.exports = {
  discoverLazadaPackages,
  processLazadaJob,
  uploadMergedAwbForShop,
  finalizePreparedLazadaJob,
  __internal: {
    resolveLazadaOrderAction,
    toPostPackError,
    LAZADA_POST_PACK_MAX_RETRIES
  }
};
