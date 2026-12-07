const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { PDFDocument } = require("pdf-lib");

const { JOB_STATES } = require("../src/constants");
const {
  discoverShopeeShipments,
  processShopeeJob,
  prepareShopeeJob,
  uploadMergedShopeeAwbs,
  finalizeShopeeJobWithMergedAwb,
  buildSyntheticDiscovery,
  __internal: {
    extractShippingMethod,
    createDocumentTask,
    isParcelAlreadyShippedTerminal,
    SHOPEE_POST_SHIP_DOC_MAX_RETRIES
  }
} = require("../src/platforms/shopeeFlow");
const { setLastError } = require("../src/db");
const { classifyError } = require("../src/utils/retry");

function createNoopLogger() {
  return {
    info() {},
    warn() {},
    error() {}
  };
}

async function createPdfBuffer(label) {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([300, 200]);
  page.drawText(label, {
    x: 24,
    y: 120,
    size: 14
  });
  return Buffer.from(await pdf.save());
}

async function uploadSingleMergedAwb({
  awbTempDir,
  cycleStartedAt,
  writtenMergedAwbPaths,
  uploadFile,
  runId
}) {
  return uploadMergedShopeeAwbs({
    shop: {
      id: "sp_shop_01"
    },
    preparedJobs: [
      {
        job: {
          job_key: `job-${runId}`
        },
        awbBuffer: await createPdfBuffer(`AWB-${runId}`),
        courier: "SPX Express (West Malaysia)",
        fulfillmentMethod: "pickup"
      }
    ],
    oneDriveClient: {
      uploadFile
    },
    config: {
      awbTempDir,
      oneDrive: {
        folderAwb: "/Orders/AirwayBills"
      }
    },
    logger: createNoopLogger(),
    runId,
    cycleStartedAt,
    writtenMergedAwbPaths
  });
}

function createStatefulJobDbApi(initialJob) {
  const currentJob = { ...initialJob };
  const stateTransitions = [];
  return {
    currentJob,
    stateTransitions,
    dbApi: {
      getJobByKey() {
        return { ...currentJob };
      },
      updateJobState(_db, jobKey, state, patch) {
        const appliedPatch = { ...(patch || {}) };
        stateTransitions.push({
          jobKey,
          state,
          patch: appliedPatch
        });
        currentJob.job_key = jobKey;
        currentJob.state = state;
        if (Object.prototype.hasOwnProperty.call(appliedPatch, "marketplaceStatusAfter")) {
          currentJob.marketplace_status_after = appliedPatch.marketplaceStatusAfter;
        }
        if (Object.prototype.hasOwnProperty.call(appliedPatch, "trackingNumber")) {
          currentJob.tracking_number = appliedPatch.trackingNumber;
        }
        if (Object.prototype.hasOwnProperty.call(appliedPatch, "courier")) {
          currentJob.courier = appliedPatch.courier;
        }
        if (Object.prototype.hasOwnProperty.call(appliedPatch, "buyerName")) {
          currentJob.buyer_name = appliedPatch.buyerName;
        }
      },
      upsertShipmentDocument() {},
      upsertReportRow() {},
      setJobFulfillmentMethod() {}
    }
  };
}

test("discoverShopeeShipments enriches rows with order metadata", async () => {
  const logger = createNoopLogger();
  const client = {
    async refreshAccessTokenIfNeeded() {
      return false;
    },
    async getShipmentList() {
      return {
        response: {
          shipment_list: [
            {
              order_sn: "ORDER_1",
              package_number: "PKG_1",
              logistics_channel: "SPX",
              tracking_number: "TRACK_1"
            }
          ],
          more: false
        }
      };
    },
    async getOrderDetails() {
      return {
        response: {
          order_list: [
            {
              order_sn: "ORDER_1",
              create_time: 1710000000,
              update_time: 1710003600,
              shipping_carrier: "SPX Express (2DD)",
              recipient_address: {
                name: "Alice"
              },
              item_list: [
                {
                  item_name: "Dog Food",
                  model_sku: "SKU-DF-1",
                  model_quantity_purchased: 2
                }
              ]
            }
          ]
        }
      };
    }
  };

  const rows = await discoverShopeeShipments({
    shop: {
      id: "sp_shop_01",
      shopName: "Shopee Sandbox Pilot Shop",
      region: "my",
      statusFilter: "READY_TO_SHIP"
    },
    client,
    config: {
      processLimitPerRun: 10
    },
    logger
  });

  assert.equal(rows.length, 1);
  assert.equal(rows[0].shopId, "sp_shop_01");
  assert.equal(rows[0].buyerName, "Alice");
  assert.equal(rows[0].itemSummary, "Dog Food");
  assert.equal(rows[0].skuSummary, "SKU-DF-1");
  assert.equal(rows[0].qtyTotal, 2);
  assert.equal(rows[0].courier, "SPX Express (2DD)");
  assert.equal(rows[0].statusFilterApplied, "READY_TO_SHIP");
  assert.ok(rows[0].orderCreatedAt);
  assert.ok(Array.isArray(rows[0].rawPackageItems));
});

test("prepareShopeeJob returns prepared payload with courier and fulfillmentMethod", async () => {
  const logger = createNoopLogger();
  const awbTempDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipping-worker-shopee-awb-"));
  let shipOrderPayload = null;
  const stateTransitions = [];
  const documents = [];
  const reportRows = [];
  const fulfillmentMethodWrites = [];

  const client = {
    async getShippingParameter() {
      return {
        response: {
          info_needed: { pickup: ["pickup_time_id"] },
          pickup: {
            address_list: [
              {
                address_id: 1,
                time_slot_list: [
                  {
                    pickup_time_id: "TS-001"
                  }
                ]
              }
            ]
          }
        }
      };
    },
    async shipOrder(payload) {
      shipOrderPayload = payload;
      return { response: {} };
    },
    async getShippingDocumentParameter() {
      return {
        response: {
          result_list: [
            {
              shipping_document_type: "NORMAL_AIR_WAYBILL"
            }
          ]
        }
      };
    },
    async createShippingDocument() {
      return { response: {} };
    },
    async getShippingDocumentResult() {
      return {
        response: {
          result_list: [
            {
              pdf_file: "https://example.com/awb.pdf",
              tracking_number: "TRACK_1",
              logistics_channel: "SPX",
              status: "DOCUMENT_READY"
            }
          ]
        }
      };
    },
    async getTrackingNumber() {
      return {
        response: {
          tracking_number: "TRACK_1"
        }
      };
    },
    async downloadShippingDocument() {
      return Buffer.from("%PDF-1.4 test content", "utf8");
    }
  };

  const dbApi = {
    updateJobState(_db, jobKey, state, patch) {
      stateTransitions.push({
        jobKey,
        state,
        patch: patch || {}
      });
    },
    upsertShipmentDocument(_db, payload) {
      documents.push(payload);
    },
    upsertReportRow(_db, payload) {
      reportRows.push(payload);
    },
    setJobFulfillmentMethod(_db, jobKey, fulfillmentMethod) {
      fulfillmentMethodWrites.push({ jobKey, fulfillmentMethod });
    }
  };

  const result = await prepareShopeeJob({
    job: {
      job_key: "shopee:sp_shop_01:PKG_1",
      platform: "shopee",
      shop_id: "sp_shop_01",
      order_id: "ORDER_1",
      package_key: "PKG_1",
      state: JOB_STATES.DISCOVERED,
      marketplace_status_before: "READY_TO_SHIP",
      marketplace_status_after: null,
      buyer_name: null,
      courier: null,
      tracking_number: null
    },
    shop: {
      id: "sp_shop_01"
    },
    client,
    db: {},
    dbApi,
    config: {
      awbTempDir
    },
    logger
  });

  assert.deepEqual(shipOrderPayload, {
    order_sn: "ORDER_1",
    pickup: {
      address_id: 1,
      pickup_time_id: "TS-001"
    }
  });
  assert.ok(Buffer.isBuffer(result.awbBuffer));
  assert.equal(result.doc.trackingNumber, "TRACK_1");
  assert.equal(result.courier, "SPX");
  assert.equal(result.fulfillmentMethod, "pickup");
  assert.equal(result.groupKey, "SPX_pickup");
  assert.equal(fs.existsSync(result.localAwbPath), true);
  assert.deepEqual(fulfillmentMethodWrites, [
    {
      jobKey: "shopee:sp_shop_01:PKG_1",
      fulfillmentMethod: "pickup"
    }
  ]);
  assert.ok(stateTransitions.some((transition) => transition.state === JOB_STATES.DOC_DOWNLOADED));
  assert.ok(!stateTransitions.some((transition) => transition.state === JOB_STATES.ONEDRIVE_DONE));
  assert.equal(documents.length, 0);
  assert.equal(reportRows.length, 0);
});

test("prepareShopeeJob does not persist fulfillmentMethod when shipping method is unavailable", async () => {
  const logger = createNoopLogger();
  const awbTempDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipping-worker-shopee-awb-already-shipped-"));
  const fulfillmentMethodWrites = [];
  const stateTransitions = [];

  const client = {
    async getShippingParameter() {
      throw new Error("package_already_shipped");
    },
    async shipOrder() {
      throw new Error("shipOrder should not be called");
    },
    async getShippingDocumentParameter() {
      return {
        response: {
          result_list: [
            {
              shipping_document_type: "NORMAL_AIR_WAYBILL"
            }
          ]
        }
      };
    },
    async createShippingDocument() {
      return { response: {} };
    },
    async getShippingDocumentResult() {
      return {
        response: {
          result_list: [
            {
              pdf_file: "https://example.com/awb.pdf",
              tracking_number: "TRACK_1",
              logistics_channel: "SPX",
              status: "DOCUMENT_READY"
            }
          ]
        }
      };
    },
    async downloadShippingDocument() {
      return Buffer.from("%PDF-1.4 test content", "utf8");
    }
  };

  const dbApi = {
    updateJobState(_db, jobKey, state, patch) {
      stateTransitions.push({ jobKey, state, patch: patch || {} });
    },
    upsertShipmentDocument() {},
    upsertReportRow() {},
    setJobFulfillmentMethod(_db, jobKey, fulfillmentMethod) {
      fulfillmentMethodWrites.push({ jobKey, fulfillmentMethod });
    }
  };

  const prepared = await prepareShopeeJob({
    job: {
      job_key: "shopee:sp_shop_01:PKG_2",
      platform: "shopee",
      shop_id: "sp_shop_01",
      order_id: "ORDER_2",
      package_key: "PKG_2",
      state: JOB_STATES.DISCOVERED,
      marketplace_status_before: "READY_TO_SHIP",
      marketplace_status_after: null,
      buyer_name: null,
      courier: null,
      tracking_number: null
    },
    shop: {
      id: "sp_shop_01"
    },
    client,
    db: {},
    dbApi,
    config: {
      awbTempDir
    },
    logger
  });

  assert.equal(prepared.marketplaceStatusAfter, "ship_order_already_completed");
  assert.equal(prepared.fulfillmentMethod, "dropoff");
  assert.deepEqual(fulfillmentMethodWrites, []);
  assert.ok(
    stateTransitions.some(
      (transition) =>
        transition.state === JOB_STATES.MARKETPLACE_UPDATED &&
        transition.patch.marketplaceStatusAfter === "ship_order_already_completed"
    )
  );
});

test("prepareShopeeJob persists polled tracking_number back to job and DB after waitForTrackingNumber succeeds", async () => {
  const logger = createNoopLogger();
  const awbTempDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipping-worker-shopee-awb-track-persist-"));
  const job = {
    job_key: "shopee:sp_shop_track:PKG_TRACK",
    platform: "shopee",
    shop_id: "sp_shop_track",
    order_id: "ORDER_TRACK",
    package_key: "PKG_TRACK",
    state: JOB_STATES.DISCOVERED,
    marketplace_status_before: "READY_TO_SHIP",
    marketplace_status_after: null,
    buyer_name: null,
    courier: null,
    tracking_number: null
  };
  const { dbApi, stateTransitions, currentJob } = createStatefulJobDbApi(job);
  const createShippingDocumentPayloads = [];
  const client = {
    async getShippingParameter() {
      return {
        response: {
          info_needed: { pickup: ["pickup_time_id"] },
          pickup: {
            address_list: [
              {
                address_id: 1,
                time_slot_list: [{ pickup_time_id: "TS-001" }]
              }
            ]
          }
        }
      };
    },
    async shipOrder() {
      return { response: {} };
    },
    async getShippingDocumentParameter() {
      return {
        response: {
          result_list: [{ shipping_document_type: "NORMAL_AIR_WAYBILL" }]
        }
      };
    },
    async createShippingDocument(payload) {
      createShippingDocumentPayloads.push(payload);
      return { response: {} };
    },
    async getShippingDocumentResult() {
      return {
        response: {
          result_list: [
            {
              tracking_number: "TRACK_123",
              logistics_channel: "SPX",
              status: "DOCUMENT_READY"
            }
          ]
        }
      };
    },
    async getTrackingNumber() {
      return {
        response: {
          tracking_number: "TRACK_123"
        }
      };
    },
    async downloadShippingDocument() {
      return Buffer.from("%PDF-1.4 test content", "utf8");
    },
    async getOrderDetails() {
      return {
        response: {
          order_list: [
            {
              order_sn: "ORDER_TRACK",
              order_status: "READY_TO_SHIP",
              recipient_address: {
                name: "Alice"
              },
              item_list: [
                {
                  item_name: "Dog Food",
                  model_sku: "SKU-DF-1",
                  model_quantity_purchased: 2
                }
              ]
            }
          ]
        }
      };
    }
  };

  const prepared = await prepareShopeeJob({
    job,
    shop: {
      id: "sp_shop_track"
    },
    client,
    db: {},
    dbApi,
    config: {
      awbTempDir
    },
    logger
  });

  const trackingPersistIndex = stateTransitions.findIndex(
    (transition) =>
      transition.state === JOB_STATES.MARKETPLACE_UPDATED &&
      transition.patch.trackingNumber === "TRACK_123"
  );
  const docRequestedIndex = stateTransitions.findIndex(
    (transition) => transition.state === JOB_STATES.DOC_REQUESTED
  );

  assert.equal(job.tracking_number, "TRACK_123");
  assert.equal(prepared.job.tracking_number, "TRACK_123");
  assert.equal(currentJob.tracking_number, "TRACK_123");
  assert.notEqual(trackingPersistIndex, -1);
  assert.notEqual(docRequestedIndex, -1);
  assert.ok(trackingPersistIndex < docRequestedIndex);
  assert.deepEqual(createShippingDocumentPayloads, [
    {
      order_list: [
        {
          order_sn: "ORDER_TRACK",
          shipping_document_type: "NORMAL_AIR_WAYBILL",
          tracking_number: "TRACK_123"
        }
      ]
    }
  ]);
});

test("prepareShopeeJob skips cancelled orders during pre-flight", async () => {
  const logger = createNoopLogger();
  const skippedJobs = [];
  const client = {
    async getOrderDetails() {
      return {
        response: {
          order_list: [
            {
              order_sn: "ORDER_CANCELLED",
              order_status: "CANCELLED"
            }
          ]
        }
      };
    },
    async getShippingParameter() {
      throw new Error("getShippingParameter should not be called");
    }
  };

  const dbApi = {
    markJobSkipped(_db, jobKey, reason, skipState) {
      skippedJobs.push({ jobKey, reason, skipState });
    }
  };

  const prepared = await prepareShopeeJob({
    job: {
      job_key: "shopee:sp_shop_01:PKG_CANCELLED",
      platform: "shopee",
      shop_id: "sp_shop_01",
      order_id: "ORDER_CANCELLED",
      package_key: "PKG_CANCELLED",
      state: JOB_STATES.DISCOVERED,
      marketplace_status_before: "READY_TO_SHIP",
      marketplace_status_after: null,
      buyer_name: null,
      courier: null,
      tracking_number: null
    },
    shop: {
      id: "sp_shop_01"
    },
    client,
    db: {},
    dbApi,
    config: {},
    logger
  });

  assert.equal(prepared, null);
  assert.deepEqual(skippedJobs, [
    {
      jobKey: "shopee:sp_shop_01:PKG_CANCELLED",
      reason: "Order status is CANCELLED at pre-flight",
      skipState: JOB_STATES.SKIPPED_CANCELLED
    }
  ]);
});

test("processShopeeJob terminalizes when createShippingDocument returns package_can_not_print + parcel has been shipped", async () => {
  const logger = createNoopLogger();
  const stateTransitions = [];
  const skippedJobs = [];
  let getShippingDocumentResultCalled = false;
  const terminalError = new Error(
    "Shopee API error common.batch_api_all_failed: All failed, please check result_list for detail; " +
      "260502DEMO0005: logistics.package_can_not_print (The package can not print now. Detail: " +
      "Failed to print the shipping document because the parcel has been shipped.)"
  );
  const client = {
    async refreshAccessTokenIfNeeded() {
      return false;
    },
    async getOrderDetails() {
      return {
        response: {
          order_list: [
            {
              order_sn: "260502DEMO0005",
              order_status: "SHIPPED"
            }
          ]
        }
      };
    },
    async getShippingDocumentParameter() {
      return {
        response: {
          result_list: [{ shipping_document_type: "NORMAL_AIR_WAYBILL" }]
        }
      };
    },
    async createShippingDocument() {
      throw terminalError;
    },
    async getShippingDocumentResult() {
      getShippingDocumentResultCalled = true;
      throw new Error("getShippingDocumentResult should not be called");
    }
  };
  const dbApi = {
    updateJobState(_db, jobKey, state, patch) {
      stateTransitions.push({ jobKey, state, patch: patch || {} });
    },
    markJobSkipped(_db, jobKey, reason, skipState) {
      skippedJobs.push({ jobKey, reason, skipState });
    }
  };

  const result = await processShopeeJob({
    job: {
      job_key: "shopee:sp_demo_a:260502DEMO0005",
      platform: "shopee",
      shop_id: "sp_demo_a",
      order_id: "260502DEMO0005",
      package_key: "260502DEMO0005",
      state: JOB_STATES.DISCOVERED,
      marketplace_status_before: "READY_TO_SHIP",
      marketplace_status_after: null,
      buyer_name: null,
      courier: null,
      tracking_number: "MY000000000001H"
    },
    shop: { id: "sp_demo_a" },
    client,
    db: {},
    dbApi,
    oneDriveClient: {
      async uploadFile() {
        throw new Error("uploadFile should not be called");
      }
    },
    config: {
      awbTempDir: fs.mkdtempSync(path.join(os.tmpdir(), "shipping-worker-shopee-awb-terminal-")),
      oneDrive: { folderAwb: "/Orders/AirwayBills" }
    },
    logger
  });

  assert.equal(result, null);
  assert.equal(getShippingDocumentResultCalled, false);
  assert.deepEqual(skippedJobs, [
    {
      jobKey: "shopee:sp_demo_a:260502DEMO0005",
      reason: "Order already shipped at marketplace, AWB no longer retrievable from Shopee",
      skipState: JOB_STATES.SKIPPED_ALREADY_SHIPPED
    }
  ]);
  assert.ok(stateTransitions.some((transition) => transition.state === JOB_STATES.DOC_REQUESTED));
});

test("processShopeeJob still polls when createShippingDocument returns package_can_not_print without shipped marker", async () => {
  const logger = createNoopLogger();
  const awbTempDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipping-worker-shopee-awb-transient-"));
  const callSequence = [];
  const skippedJobs = [];
  const reportRows = [];
  let resultCalls = 0;
  const client = {
    async refreshAccessTokenIfNeeded() {
      return false;
    },
    async getOrderDetails() {
      return {
        response: {
          order_list: [
            {
              order_sn: "ORDER_TRANSIENT",
              order_status: "SHIPPED",
              recipient_address: { name: "Alice" },
              item_list: [{ item_name: "Dog Food", model_sku: "SKU-1", model_quantity_purchased: 1 }]
            }
          ]
        }
      };
    },
    async getShippingDocumentParameter() {
      callSequence.push("getShippingDocumentParameter");
      return {
        response: {
          result_list: [{ shipping_document_type: "NORMAL_AIR_WAYBILL" }]
        }
      };
    },
    async createShippingDocument() {
      callSequence.push("createShippingDocument");
      throw new Error(
        "Shopee API error common.batch_api_all_failed: All failed; " +
          "ORDER_TRANSIENT: logistics.package_can_not_print (Detail: not yet ready for printing)"
      );
    },
    async getShippingDocumentResult(payload) {
      resultCalls += 1;
      callSequence.push(`getShippingDocumentResult:${resultCalls}`);
      if (resultCalls === 1) {
        return {
          response: {
            result_list: [
              {
                ...payload.order_list[0],
                status: "PROCESSING"
              }
            ]
          }
        };
      }
      return {
        response: {
          result_list: [
            {
              ...payload.order_list[0],
              pdf_file: "https://example.com/awb.pdf",
              tracking_number: "TRACK_TRANSIENT",
              logistics_channel: "SPX",
              status: "DOCUMENT_READY"
            }
          ]
        }
      };
    },
    async downloadShippingDocument() {
      callSequence.push("downloadShippingDocument");
      return Buffer.from("%PDF-1.4 transient", "utf8");
    }
  };
  const dbApi = {
    updateJobState() {},
    markJobSkipped(_db, jobKey, reason) {
      skippedJobs.push({ jobKey, reason });
    },
    upsertShipmentDocument() {},
    upsertReportRow(_db, payload) {
      reportRows.push(payload);
    }
  };

  const result = await processShopeeJob({
    job: {
      job_key: "shopee:sp_shop_01:ORDER_TRANSIENT",
      platform: "shopee",
      shop_id: "sp_shop_01",
      order_id: "ORDER_TRANSIENT",
      package_key: "ORDER_TRANSIENT",
      state: JOB_STATES.DISCOVERED,
      marketplace_status_before: "READY_TO_SHIP",
      marketplace_status_after: null,
      buyer_name: null,
      courier: null,
      tracking_number: "TRACK_TRANSIENT"
    },
    shop: { id: "sp_shop_01" },
    client,
    db: {},
    dbApi,
    oneDriveClient: {
      async uploadFile() {
        callSequence.push("uploadFile");
        return { id: "onedrive-transient" };
      }
    },
    config: {
      awbTempDir,
      shopeeDocPollMaxAttempts: 2,
      shopeeDocPollDelayMs: 1,
      oneDrive: { folderAwb: "/Orders/AirwayBills" }
    },
    logger
  });

  assert.equal(skippedJobs.length, 0);
  assert.equal(resultCalls, 2);
  assert.deepEqual(callSequence, [
    "getShippingDocumentParameter",
    "createShippingDocument",
    "getShippingDocumentResult:1",
    "getShippingDocumentResult:2",
    "downloadShippingDocument",
    "uploadFile"
  ]);
  assert.equal(fs.existsSync(result.localAwbPath), true);
  assert.equal(reportRows.length, 1);
});

test("isParcelAlreadyShippedTerminal detects only package_can_not_print shipped cases", () => {
  assert.equal(
    isParcelAlreadyShippedTerminal(
      "...package_can_not_print (The package can not print now. Detail: Failed to print the shipping document because the parcel has been shipped.)"
    ),
    true
  );
  assert.equal(
    isParcelAlreadyShippedTerminal("...package_can_not_print (Detail: not yet ready for printing)"),
    false
  );
  assert.equal(isParcelAlreadyShippedTerminal("...logistics.tracking_number_invalid..."), false);
  assert.equal(isParcelAlreadyShippedTerminal("shipped successfully"), false);
});

test("setLastError preserves previous error when overwritten", () => {
  const row = {
    job_key: "shopee:sp_shop_01:PKG_ERROR",
    last_error: null
  };
  const db = {
    prepare(sql) {
      if (sql.startsWith("SELECT * FROM shipment_jobs")) {
        return {
          get(jobKey) {
            return jobKey === row.job_key ? { ...row } : null;
          }
        };
      }
      if (sql.startsWith("UPDATE shipment_jobs SET last_error")) {
        return {
          run(lastError, _updatedAt, jobKey) {
            assert.equal(jobKey, row.job_key);
            row.last_error = lastError;
          }
        };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    }
  };

  setLastError(db, row.job_key, "old api error");
  setLastError(db, row.job_key, "new skip reason");

  assert.equal(row.last_error, "new skip reason (previous: old api error)");
});

test("prepareShopeeJob backfills courier from getOrderDetails when doc and job lack it", async () => {
  const logger = createNoopLogger();
  const awbTempDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipping-worker-shopee-awb-courier-"));
  const client = {
    async getShippingParameter() {
      return {
        response: {
          info_needed: { pickup: ["pickup_time_id"] },
          pickup: {
            address_list: [
              {
                address_id: 1,
                time_slot_list: [{ pickup_time_id: "TS-001" }]
              }
            ]
          }
        }
      };
    },
    async shipOrder() {
      return { response: {} };
    },
    async getShippingDocumentParameter() {
      return {
        response: {
          result_list: [{ shipping_document_type: "NORMAL_AIR_WAYBILL" }]
        }
      };
    },
    async createShippingDocument() {
      return { response: {} };
    },
    async getShippingDocumentResult() {
      return {
        response: {
          result_list: [
            {
              pdf_file: "https://example.com/awb.pdf",
              tracking_number: "TRACK_POS",
              status: "DOCUMENT_READY"
            }
          ]
        }
      };
    },
    async getTrackingNumber() {
      return { response: { tracking_number: "TRACK_POS" } };
    },
    async downloadShippingDocument() {
      return Buffer.from("%PDF-1.4 test content", "utf8");
    },
    async getOrderDetails() {
      return {
        response: {
          order_list: [
            {
              order_sn: "ORDER_POS",
              shipping_carrier: "Poslaju"
            }
          ]
        }
      };
    }
  };

  const dbApi = {
    updateJobState() {},
    upsertShipmentDocument() {},
    upsertReportRow() {}
  };

  const prepared = await prepareShopeeJob({
    job: {
      job_key: "shopee:sp_shop_pos:PKG_POS",
      platform: "shopee",
      shop_id: "sp_shop_pos",
      order_id: "ORDER_POS",
      package_key: "PKG_POS",
      state: JOB_STATES.DISCOVERED,
      marketplace_status_before: "READY_TO_SHIP",
      marketplace_status_after: null,
      buyer_name: null,
      courier: null,
      tracking_number: null
    },
    shop: { id: "sp_shop_pos" },
    client,
    db: {},
    dbApi,
    config: { awbTempDir },
    logger
  });

  assert.equal(prepared.courier, "Poslaju");
  assert.equal(prepared.groupKey, "Poslaju_pickup");
});

test("prepareShopeeJob persists resolved courier to DB when DB value is NULL", async () => {
  const logger = createNoopLogger();
  const awbTempDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipping-worker-shopee-awb-courier-persist-"));
  const job = {
    job_key: "shopee:sp_shop_pos:PKG_POS_DB",
    platform: "shopee",
    shop_id: "sp_shop_pos",
    order_id: "ORDER_POS_DB",
    package_key: "PKG_POS_DB",
    state: JOB_STATES.DISCOVERED,
    marketplace_status_before: "READY_TO_SHIP",
    marketplace_status_after: null,
    buyer_name: null,
    courier: null,
    tracking_number: null
  };
  const { dbApi, stateTransitions, currentJob } = createStatefulJobDbApi(job);
  const client = {
    async getShippingParameter() {
      return {
        response: {
          info_needed: { pickup: ["pickup_time_id"] },
          pickup: {
            address_list: [
              {
                address_id: 1,
                time_slot_list: [{ pickup_time_id: "TS-001" }]
              }
            ]
          }
        }
      };
    },
    async shipOrder() {
      return { response: {} };
    },
    async getShippingDocumentParameter() {
      return {
        response: {
          result_list: [{ shipping_document_type: "NORMAL_AIR_WAYBILL" }]
        }
      };
    },
    async createShippingDocument() {
      return { response: {} };
    },
    async getShippingDocumentResult() {
      return {
        response: {
          result_list: [
            {
              tracking_number: "TRACK_POS_DB",
              status: "DOCUMENT_READY"
            }
          ]
        }
      };
    },
    async getTrackingNumber() {
      return {
        response: {
          tracking_number: "TRACK_POS_DB"
        }
      };
    },
    async downloadShippingDocument() {
      return Buffer.from("%PDF-1.4 test content", "utf8");
    },
    async getOrderDetails() {
      return {
        response: {
          order_list: [
            {
              order_sn: "ORDER_POS_DB",
              order_status: "READY_TO_SHIP",
              shipping_carrier: "Poslaju"
            }
          ]
        }
      };
    }
  };

  const prepared = await prepareShopeeJob({
    job,
    shop: { id: "sp_shop_pos" },
    client,
    db: {},
    dbApi,
    config: { awbTempDir },
    logger
  });

  const courierPersistTransition = stateTransitions.find(
    (transition) =>
      transition.state === JOB_STATES.DOC_DOWNLOADED &&
      transition.patch.courier === "Poslaju"
  );

  assert.equal(prepared.courier, "Poslaju");
  assert.equal(job.courier, "Poslaju");
  assert.equal(currentJob.courier, "Poslaju");
  assert.ok(courierPersistTransition);
});

test("uploadMergedShopeeAwbs groups by courier+method and merges PDFs", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipping-worker-shopee-merged-awb-"));
  const awbTempDir = path.join(tempDir, "awb");
  const uploaded = [];
  const logger = createNoopLogger();

  const result = await uploadMergedShopeeAwbs({
    shop: {
      id: "sp_shop_01"
    },
    preparedJobs: [
      {
        job: {
          job_key: "job-1"
        },
        awbBuffer: await createPdfBuffer("AWB-1"),
        courier: "SPX Express 2DD",
        fulfillmentMethod: "dropoff"
      },
      {
        job: {
          job_key: "job-2"
        },
        awbBuffer: await createPdfBuffer("AWB-2"),
        courier: "SPX Express 2DD",
        fulfillmentMethod: "dropoff"
      },
      {
        job: {
          job_key: "job-3"
        },
        awbBuffer: await createPdfBuffer("AWB-3"),
        courier: "Ninja Van",
        fulfillmentMethod: "pickup"
      }
    ],
    oneDriveClient: {
      async uploadFile(payload) {
        uploaded.push(payload);
        return {
          id: `onedrive-${uploaded.length}`
        };
      }
    },
    config: {
      awbTempDir,
      oneDrive: {
        folderAwb: "/Orders/AirwayBills"
      }
    },
    logger,
    runId: "run-merged-1",
    cycleStartedAt: new Date("2026-08-01T05:00:00.000Z"),
    writtenMergedAwbPaths: new Set()
  });

  const dropoffKey = "SPX_Express_2DD_dropoff";
  const pickupKey = "Ninja_Van_pickup";
  const expectedDropoffFile = `20260801_${dropoffKey}_(1300).pdf`;
  const expectedPickupFile = `20260801_${pickupKey}_(1300).pdf`;

  assert.equal(result.size, 2);
  assert.ok(result.has(dropoffKey));
  assert.ok(result.has(pickupKey));
  assert.equal(uploaded.length, 2);
  assert.equal(path.basename(result.get(dropoffKey).localAwbPath), expectedDropoffFile);
  assert.equal(path.basename(result.get(pickupKey).localAwbPath), expectedPickupFile);
  assert.equal(result.get(dropoffKey).oneDrivePath, `/Orders/AirwayBills/sp_shop_01/${expectedDropoffFile}`);
  assert.equal(result.get(pickupKey).oneDrivePath, `/Orders/AirwayBills/sp_shop_01/${expectedPickupFile}`);
  assert.equal(result.get(dropoffKey).orderCount, 2);
  assert.equal(result.get(pickupKey).orderCount, 1);

  const mergedUpload = uploaded.find((entry) => entry.path.endsWith(expectedDropoffFile));
  const singleUpload = uploaded.find((entry) => entry.path.endsWith(expectedPickupFile));
  const mergedPdf = await PDFDocument.load(mergedUpload.content);
  const singlePdf = await PDFDocument.load(singleUpload.content);

  assert.equal(mergedPdf.getPageCount(), 2);
  assert.equal(singlePdf.getPageCount(), 1);
});

test("uploadMergedShopeeAwbs uses distinct cycle-start HHMM paths", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipping-worker-shopee-cycle-awb-"));
  const awbTempDir = path.join(tempDir, "awb");
  const writtenMergedAwbPaths = new Set();
  const uploadedPaths = [];
  const groupKey = "SPX_Express__West_Malaysia__pickup";
  const cases = [
    {
      label: "saturday-1300",
      cycleStartedAt: "2026-08-01T05:00:00.000Z",
      expectedFileName: `20260801_${groupKey}_(1300).pdf`
    },
    {
      label: "saturday-1400",
      cycleStartedAt: "2026-08-01T06:00:00.000Z",
      expectedFileName: `20260801_${groupKey}_(1400).pdf`
    },
    {
      label: "weekday-0900",
      cycleStartedAt: "2026-08-03T01:00:00.000Z",
      expectedFileName: `20260803_${groupKey}_(0900).pdf`
    },
    {
      label: "weekday-1400",
      cycleStartedAt: "2026-08-03T06:00:00.000Z",
      expectedFileName: `20260803_${groupKey}_(1400).pdf`
    }
  ];

  for (const testCase of cases) {
    const result = await uploadSingleMergedAwb({
      awbTempDir,
      cycleStartedAt: testCase.cycleStartedAt,
      writtenMergedAwbPaths,
      async uploadFile(payload) {
        uploadedPaths.push(payload.path);
        return {
          id: `onedrive-${testCase.label}`
        };
      },
      runId: testCase.label
    });
    const merged = result.get(groupKey);
    assert.ok(merged);
    assert.equal(path.basename(merged.localAwbPath), testCase.expectedFileName);
    assert.equal(
      merged.oneDrivePath,
      `/Orders/AirwayBills/sp_shop_01/${testCase.expectedFileName}`
    );
  }

  assert.deepEqual(
    uploadedPaths,
    cases.map(
      (testCase) => `/Orders/AirwayBills/sp_shop_01/${testCase.expectedFileName}`
    )
  );
});

test("uploadMergedShopeeAwbs rejects missing or invalid cycleStartedAt", async () => {
  const awbTempDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "shipping-worker-shopee-cycle-required-")
  );
  let uploadCalls = 0;

  for (const cycleStartedAt of [undefined, "not-a-date"]) {
    await assert.rejects(
      uploadSingleMergedAwb({
        awbTempDir,
        cycleStartedAt,
        writtenMergedAwbPaths: new Set(),
        async uploadFile() {
          uploadCalls += 1;
          return {
            id: "should-not-upload"
          };
        },
        runId: `invalid-${String(cycleStartedAt)}`
      }),
      /uploadMergedShopeeAwbs requires a valid cycleStartedAt/
    );
  }

  assert.equal(uploadCalls, 0);
});

test("uploadMergedShopeeAwbs rejects a duplicate target path in one run", async () => {
  const awbTempDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "shipping-worker-shopee-cycle-collision-")
  );
  const writtenMergedAwbPaths = new Set();
  let uploadCalls = 0;
  const uploadFile = async () => {
    uploadCalls += 1;
    return {
      id: `onedrive-${uploadCalls}`
    };
  };

  await uploadSingleMergedAwb({
    awbTempDir,
    cycleStartedAt: "2026-08-01T05:00:00.000Z",
    writtenMergedAwbPaths,
    uploadFile,
    runId: "collision-first"
  });

  await assert.rejects(
    uploadSingleMergedAwb({
      awbTempDir,
      cycleStartedAt: "2026-08-01T05:00:00.000Z",
      writtenMergedAwbPaths,
      uploadFile,
      runId: "collision-second"
    }),
    /Duplicate Shopee merged AWB target path in run/
  );
  assert.equal(uploadCalls, 1);
  assert.equal(writtenMergedAwbPaths.size, 1);
});

test("uploadMergedShopeeAwbs does not treat a physical upload retry as a collision", async () => {
  const awbTempDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "shipping-worker-shopee-cycle-retry-")
  );
  const writtenMergedAwbPaths = new Set();
  const originalSetTimeout = global.setTimeout;
  let uploadAttempts = 0;
  global.setTimeout = (fn, _ms, ...args) => {
    fn(...args);
    return 0;
  };

  try {
    await uploadSingleMergedAwb({
      awbTempDir,
      cycleStartedAt: "2026-08-01T05:00:00.000Z",
      writtenMergedAwbPaths,
      async uploadFile() {
        uploadAttempts += 1;
        if (uploadAttempts === 1) {
          const error = new Error("resource locked");
          error.status = 423;
          throw error;
        }
        return {
          id: "onedrive-after-retry"
        };
      },
      runId: "retry-success"
    });
  } finally {
    global.setTimeout = originalSetTimeout;
  }

  assert.equal(uploadAttempts, 2);
  assert.equal(writtenMergedAwbPaths.size, 1);
});

test("finalizeShopeeJobWithMergedAwb transitions through ONEDRIVE_DONE to DONE", async () => {
  const stateTransitions = [];
  const documents = [];
  const reportRows = [];

  const dbApi = {
    updateJobState(_db, jobKey, state, patch) {
      stateTransitions.push({
        jobKey,
        state,
        patch: patch || {}
      });
    },
    upsertShipmentDocument(_db, payload) {
      documents.push(payload);
    },
    upsertReportRow(_db, payload) {
      reportRows.push(payload);
    }
  };

  const result = await finalizeShopeeJobWithMergedAwb({
    prepared: {
      job: {
        job_key: "shopee:sp_shop_01:PKG_1",
        platform: "shopee",
        shop_id: "sp_shop_01",
        order_id: "ORDER_1",
        package_key: "PKG_1",
        marketplace_status_before: "READY_TO_SHIP",
        buyer_name: "Alice",
        courier: "SPX",
        tracking_number: "TRACK_1"
      },
      doc: {
        trackingNumber: "TRACK_1",
        courier: "SPX",
        status: "READY_TO_SHIP"
      },
      marketplaceStatusAfter: "ship_order_submitted",
      shippingMethod: {
        dropoff: {}
      }
    },
    mergedAwb: {
      localAwbPath: "/tmp/sp_shop_01/20260407_SPX_dropoff.pdf",
      oneDrivePath: "/Orders/AirwayBills/sp_shop_01/20260407_SPX_dropoff.pdf",
      oneDriveItemId: "onedrive-1"
    },
    shop: {
      id: "sp_shop_01"
    },
    client: {
      async getOrderDetails() {
        return {
          response: {
            order_list: [
              {
                order_sn: "ORDER_1",
                order_status: "READY_TO_SHIP",
                recipient_address: {
                  name: "Alice"
                },
                item_list: [
                  {
                    item_name: "Dog Food",
                    model_sku: "SKU-DF-1",
                    model_quantity_purchased: 2
                  }
                ]
              }
            ]
          }
        };
      }
    },
    db: {},
    dbApi,
    logger: createNoopLogger()
  });

  assert.equal(stateTransitions[0].state, JOB_STATES.ONEDRIVE_DONE);
  assert.ok(stateTransitions.some((transition) => transition.state === JOB_STATES.REPORTED));
  assert.equal(stateTransitions[stateTransitions.length - 1].state, JOB_STATES.DONE);
  assert.equal(documents.length, 1);
  assert.equal(documents[0].localPath, "/tmp/sp_shop_01/20260407_SPX_dropoff.pdf");
  assert.equal(
    documents[0].oneDrivePath,
    "/Orders/AirwayBills/sp_shop_01/20260407_SPX_dropoff.pdf"
  );
  assert.equal(reportRows.length, 1);
  assert.equal(reportRows[0].awbOneDrivePath, "/Orders/AirwayBills/sp_shop_01/20260407_SPX_dropoff.pdf");
  assert.equal(result.localAwbPath, "/tmp/sp_shop_01/20260407_SPX_dropoff.pdf");
  assert.equal(result.oneDrivePath, "/Orders/AirwayBills/sp_shop_01/20260407_SPX_dropoff.pdf");
});

test("processShopeeJob submits ship_order without package_number first for unsplit orders", async () => {
  const logger = createNoopLogger();
  const awbTempDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipping-worker-shopee-awb-"));
  let shipOrderPayload = null;
  let createShippingDocumentPayload = null;
  const shippingDocumentParameterPayloads = [];
  const shippingDocumentResultPayloads = [];
  const trackingNumberPayloads = [];
  const stateTransitions = [];
  const documents = [];
  const reportRows = [];

  const client = {
    async refreshAccessTokenIfNeeded() {
      return false;
    },
    async getShippingParameter() {
      return {
        response: {
          info_needed: { pickup: ["pickup_time_id"] },
          pickup: {
            address_list: [
              {
                address_id: 1,
                time_slot_list: [
                  {
                    pickup_time_id: "TS-001"
                  }
                ]
              }
            ]
          }
        }
      };
    },
    async shipOrder(payload) {
      shipOrderPayload = payload;
      return { response: {} };
    },
    async getShippingDocumentParameter(payload) {
      shippingDocumentParameterPayloads.push(payload);
      return {
        response: {
          result_list: [
            {
              shipping_document_type: "NORMAL_AIR_WAYBILL"
            }
          ]
        }
      };
    },
    async createShippingDocument(payload) {
      createShippingDocumentPayload = payload;
      return { response: {} };
    },
    async getShippingDocumentResult(payload) {
      shippingDocumentResultPayloads.push(payload);
      return {
        response: {
          result_list: [
            {
              pdf_file: "https://example.com/awb.pdf",
              tracking_number: null,
              logistics_channel: "SPX",
              status: "DOCUMENT_READY"
            }
          ]
        }
      };
    },
    async getTrackingNumber(payload) {
      trackingNumberPayloads.push(payload);
      return {
        response: {
          tracking_number: "TRACK_1"
        }
      };
    },
    async downloadShippingDocument() {
      return Buffer.from("%PDF-1.4 test content", "utf8");
    },
    async getOrderDetails() {
      return {
        response: {
          order_list: [
            {
              order_sn: "ORDER_1",
              order_status: "READY_TO_SHIP",
              recipient_address: {
                name: "Alice"
              },
              item_list: [
                {
                  item_name: "Dog Food",
                  model_sku: "SKU-DF-1",
                  model_quantity_purchased: 2
                }
              ]
            }
          ]
        }
      };
    }
  };

  const dbApi = {
    updateJobState(_db, jobKey, state, patch) {
      stateTransitions.push({
        jobKey,
        state,
        patch: patch || {}
      });
    },
    upsertShipmentDocument(_db, payload) {
      documents.push(payload);
    },
    upsertReportRow(_db, payload) {
      reportRows.push(payload);
    }
  };

  const result = await processShopeeJob({
    job: {
      job_key: "shopee:sp_shop_01:PKG_1",
      platform: "shopee",
      shop_id: "sp_shop_01",
      order_id: "ORDER_1",
      package_key: "PKG_1",
      state: JOB_STATES.DISCOVERED,
      marketplace_status_before: "READY_TO_SHIP",
      marketplace_status_after: null,
      buyer_name: null,
      courier: null,
      tracking_number: null
    },
    shop: {
      id: "sp_shop_01"
    },
    client,
    db: {},
    dbApi,
    oneDriveClient: {
      async uploadFile() {
        return {
          id: "onedrive-item-1"
        };
      }
    },
    config: {
      awbTempDir,
      oneDrive: {
        folderAwb: "/Orders/AirwayBills"
      }
    },
    logger
  });

  assert.deepEqual(shipOrderPayload, {
    order_sn: "ORDER_1",
    pickup: {
      address_id: 1,
      pickup_time_id: "TS-001"
    }
  });
  assert.equal(
    createShippingDocumentPayload.order_list[0].shipping_document_type,
    "NORMAL_AIR_WAYBILL"
  );
  assert.deepEqual(shippingDocumentParameterPayloads, [
    {
      order_list: [
        {
          order_sn: "ORDER_1"
        }
      ]
    }
  ]);
  assert.deepEqual(createShippingDocumentPayload, {
    order_list: [
      {
        order_sn: "ORDER_1",
        shipping_document_type: "NORMAL_AIR_WAYBILL",
        tracking_number: "TRACK_1"
      }
    ]
  });
  assert.deepEqual(shippingDocumentResultPayloads, [
    {
      order_list: [
        {
          order_sn: "ORDER_1",
          shipping_document_type: "NORMAL_AIR_WAYBILL"
        }
      ]
    }
  ]);
  assert.deepEqual(trackingNumberPayloads, [
    {
      orderSn: "ORDER_1",
      responseOptionalFields: []
    }
  ]);
  assert.equal(fs.existsSync(result.localAwbPath), true);
  assert.equal(reportRows.length, 1);
  assert.equal(reportRows[0].buyerName, "Alice");
  assert.equal(reportRows[0].itemSummary, "Dog Food");
  assert.equal(reportRows[0].skuSummary, "SKU-DF-1");
  assert.equal(reportRows[0].qtyTotal, 2);
  assert.equal(reportRows[0].trackingNumber, "TRACK_1");
  assert.equal(reportRows[0].statusAfter, "READY_TO_SHIP");
  assert.equal(documents.length, 1);
  assert.ok(
    stateTransitions.some((transition) => transition.state === JOB_STATES.MARKETPLACE_UPDATED)
  );
  const reportedTransition = stateTransitions.find(
    (transition) => transition.state === JOB_STATES.REPORTED
  );
  assert.ok(reportedTransition);
  assert.equal(reportedTransition.patch.buyerName, "Alice");
  assert.ok(stateTransitions.some((transition) => transition.state === JOB_STATES.DONE));
});

test("processShopeeJob submits ship_order with dropoff payload and omits package_number for unsplit orders", async () => {
  const logger = createNoopLogger();
  const awbTempDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipping-worker-shopee-awb-"));
  let shipOrderPayload = null;

  const client = {
    async refreshAccessTokenIfNeeded() {
      return false;
    },
    async getShippingParameter() {
      return {
        response: {
          info_needed: { dropoff: [] },
          dropoff: {
            branch_list: null
          }
        }
      };
    },
    async shipOrder(payload) {
      shipOrderPayload = payload;
      return { response: {} };
    },
    async getShippingDocumentParameter() {
      return {
        response: {
          result_list: [
            {
              shipping_document_type: "NORMAL_AIR_WAYBILL"
            }
          ]
        }
      };
    },
    async createShippingDocument() {
      return { response: {} };
    },
    async getShippingDocumentResult() {
      return {
        response: {
          result_list: [
            {
              pdf_file: "https://example.com/awb.pdf",
              tracking_number: "TRACK_1",
              logistics_channel: "SPX",
              status: "DOCUMENT_READY"
            }
          ]
        }
      };
    },
    async downloadShippingDocument() {
      return Buffer.from("%PDF-1.4 test content", "utf8");
    },
    async getOrderDetails() {
      return {
        response: {
          order_list: [
            {
              order_sn: "ORDER_1",
              order_status: "READY_TO_SHIP",
              recipient_address: {
                name: "Alice"
              },
              item_list: [
                {
                  item_name: "Dog Food",
                  model_sku: "SKU-DF-1",
                  model_quantity_purchased: 2
                }
              ]
            }
          ]
        }
      };
    }
  };

  const stateTransitions = [];
  const documents = [];
  const reportRows = [];

  const dbApi = {
    updateJobState(_db, jobKey, state, patch) {
      stateTransitions.push({
        jobKey,
        state,
        patch: patch || {}
      });
    },
    upsertShipmentDocument(_db, payload) {
      documents.push(payload);
    },
    upsertReportRow(_db, payload) {
      reportRows.push(payload);
    }
  };

  const result = await processShopeeJob({
    job: {
      job_key: "shopee:sp_shop_01:PKG_1",
      platform: "shopee",
      shop_id: "sp_shop_01",
      order_id: "ORDER_1",
      package_key: "ORDER_1",
      state: JOB_STATES.DISCOVERED,
      marketplace_status_before: "READY_TO_SHIP",
      marketplace_status_after: null,
      buyer_name: null,
      courier: null,
      tracking_number: null
    },
    shop: {
      id: "sp_shop_01"
    },
    client,
    db: {},
    dbApi,
    oneDriveClient: {
      async uploadFile() {
        return {
          id: "onedrive-item-1"
        };
      }
    },
    config: {
      awbTempDir,
      oneDrive: {
        folderAwb: "/Orders/AirwayBills"
      }
    },
    logger
  });

  assert.deepEqual(shipOrderPayload, {
    order_sn: "ORDER_1",
    dropoff: {}
  });
  assert.equal(fs.existsSync(result.localAwbPath), true);
  assert.equal(reportRows.length, 1);
  assert.equal(documents.length, 1);
  assert.ok(
    stateTransitions.some((transition) => transition.state === JOB_STATES.MARKETPLACE_UPDATED)
  );
  assert.ok(stateTransitions.some((transition) => transition.state === JOB_STATES.DONE));
});

test("processShopeeJob continues polling when createShippingDocument already exists", async () => {
  const warns = [];
  const logger = {
    info() {},
    warn(message, meta) {
      warns.push({ message, meta });
    },
    error() {}
  };
  const awbTempDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipping-worker-shopee-awb-"));
  let createShippingDocumentPayload = null;
  const callSequence = [];
  const stateTransitions = [];
  const reportRows = [];

  const client = {
    async refreshAccessTokenIfNeeded() {
      return false;
    },
    async getShippingParameter() {
      throw new Error("getShippingParameter should not be called");
    },
    async shipOrder() {
      throw new Error("shipOrder should not be called");
    },
    async getShippingDocumentParameter() {
      callSequence.push("getShippingDocumentParameter");
      return {
        response: {
          result_list: [
            {
              shipping_document_type: "NORMAL_AIR_WAYBILL"
            }
          ]
        }
      };
    },
    async createShippingDocument(payload) {
      createShippingDocumentPayload = payload;
      callSequence.push("createShippingDocument");
      throw new Error("tracking_number_invalid");
    },
    async getShippingDocumentResult(payload) {
      callSequence.push("getShippingDocumentResult");
      return {
        response: {
          result_list: [
            {
              ...payload.order_list[0],
              pdf_file: "https://example.com/awb.pdf",
              tracking_number: "TRACK_1",
              logistics_channel: "SPX",
              status: "DOCUMENT_READY"
            }
          ]
        }
      };
    },
    async downloadShippingDocument() {
      callSequence.push("downloadShippingDocument");
      return Buffer.from("%PDF-1.4 test content", "utf8");
    },
    async getOrderDetails() {
      return {
        response: {
          order_list: [
            {
              order_sn: "ORDER_1",
              order_status: "PROCESSED",
              recipient_address: {
                name: "Alice"
              },
              item_list: [
                {
                  item_name: "Dog Food",
                  model_sku: "SKU-DF-1",
                  model_quantity_purchased: 2
                }
              ]
            }
          ]
        }
      };
    }
  };

  const dbApi = {
    updateJobState(_db, jobKey, state, patch) {
      stateTransitions.push({
        jobKey,
        state,
        patch: patch || {}
      });
    },
    upsertShipmentDocument() {},
    upsertReportRow(_db, payload) {
      reportRows.push(payload);
    }
  };

  const result = await processShopeeJob({
    job: {
      job_key: "shopee:sp_shop_01:PKG_1",
      platform: "shopee",
      shop_id: "sp_shop_01",
      order_id: "ORDER_1",
      package_key: "PKG_1",
      state: JOB_STATES.DISCOVERED,
      marketplace_status_before: "READY_TO_SHIP",
      marketplace_status_after: null,
      buyer_name: null,
      courier: null,
      tracking_number: null
    },
    shop: {
      id: "sp_shop_01"
    },
    client,
    db: {},
    dbApi,
    oneDriveClient: {
      async uploadFile() {
        callSequence.push("uploadFile");
        return {
          id: "onedrive-item-1"
        };
      }
    },
    config: {
      awbTempDir,
      oneDrive: {
        folderAwb: "/Orders/AirwayBills"
      }
    },
    logger
  });

  assert.deepEqual(createShippingDocumentPayload, {
    order_list: [
      {
        order_sn: "ORDER_1",
        shipping_document_type: "NORMAL_AIR_WAYBILL"
      }
    ]
  });
  assert.deepEqual(callSequence, [
    "getShippingDocumentParameter",
    "createShippingDocument",
    "getShippingDocumentResult",
    "downloadShippingDocument",
    "uploadFile"
  ]);
  assert.equal(warns.length, 1);
  assert.equal(
    warns[0].message,
    "Shopee createShippingDocument failed, will probe for an existing document task"
  );
  assert.match(warns[0].meta.error, /tracking_number_invalid/);
  assert.equal(fs.existsSync(result.localAwbPath), true);
  assert.equal(reportRows.length, 1);
  assert.ok(stateTransitions.some((transition) => transition.state === JOB_STATES.DOC_DOWNLOADED));
  assert.ok(stateTransitions.some((transition) => transition.state === JOB_STATES.DONE));
});

test("processShopeeJob retries createShippingDocument with tracking number when required", async () => {
  const logger = createNoopLogger();
  const awbTempDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipping-worker-shopee-awb-"));
  const createShippingDocumentPayloads = [];
  const trackingNumberPayloads = [];
  const callSequence = [];
  const stateTransitions = [];

  const client = {
    async refreshAccessTokenIfNeeded() {
      return false;
    },
    async getShippingParameter() {
      throw new Error("getShippingParameter should not be called");
    },
    async shipOrder() {
      throw new Error("shipOrder should not be called");
    },
    async getShippingDocumentParameter() {
      callSequence.push("getShippingDocumentParameter");
      return {
        response: {
          result_list: [
            {
              shipping_document_type: "NORMAL_AIR_WAYBILL"
            }
          ]
        }
      };
    },
    async createShippingDocument(payload) {
      createShippingDocumentPayloads.push(payload);
      callSequence.push(`createShippingDocument:${createShippingDocumentPayloads.length}`);
      if (createShippingDocumentPayloads.length === 1) {
        throw new Error("tracking_number_invalid");
      }
      return { response: {} };
    },
    async getShippingDocumentResult() {
      callSequence.push("getShippingDocumentResult");
      if (callSequence.filter((item) => item === "getShippingDocumentResult").length === 1) {
        return {
          response: {
            result_list: [
              {
                order_sn: "ORDER_1",
                fail_error: "logistics.shipping_document_should_print_first",
                fail_message: "shipping_document_should_print_first"
              }
            ]
          }
        };
      }
      return {
        response: {
          result_list: [
            {
              tracking_number: "TRACK_1",
              logistics_channel: "SPX",
              status: "DOCUMENT_READY"
            }
          ]
        }
      };
    },
    async getTrackingNumber(payload) {
      trackingNumberPayloads.push(payload);
      callSequence.push("getTrackingNumber");
      return {
        response: {
          tracking_number: "TRACK_1"
        }
      };
    },
    async downloadShippingDocument() {
      callSequence.push("downloadShippingDocument");
      return Buffer.from("%PDF-1.4 test content", "utf8");
    },
    async getOrderDetails() {
      return {
        response: {
          order_list: [
            {
              order_sn: "ORDER_1",
              order_status: "PROCESSED",
              recipient_address: {
                name: "Alice"
              },
              item_list: [
                {
                  item_name: "Dog Food",
                  model_sku: "SKU-DF-1",
                  model_quantity_purchased: 2
                }
              ]
            }
          ]
        }
      };
    }
  };

  const dbApi = {
    updateJobState(_db, jobKey, state, patch) {
      stateTransitions.push({
        jobKey,
        state,
        patch: patch || {}
      });
    },
    upsertShipmentDocument() {},
    upsertReportRow() {}
  };

  await processShopeeJob({
    job: {
      job_key: "shopee:sp_shop_01:PKG_1",
      platform: "shopee",
      shop_id: "sp_shop_01",
      order_id: "ORDER_1",
      package_key: "PKG_1",
      state: JOB_STATES.DISCOVERED,
      marketplace_status_before: "READY_TO_SHIP",
      marketplace_status_after: null,
      buyer_name: null,
      courier: null,
      tracking_number: null
    },
    shop: {
      id: "sp_shop_01"
    },
    client,
    db: {},
    dbApi,
    oneDriveClient: {
      async uploadFile() {
        callSequence.push("uploadFile");
        return {
          id: "onedrive-item-1"
        };
      }
    },
    config: {
      awbTempDir,
      oneDrive: {
        folderAwb: "/Orders/AirwayBills"
      }
    },
    logger
  });

  assert.deepEqual(createShippingDocumentPayloads, [
    {
      order_list: [
        {
          order_sn: "ORDER_1",
          shipping_document_type: "NORMAL_AIR_WAYBILL"
        }
      ]
    },
    {
      order_list: [
        {
          order_sn: "ORDER_1",
          shipping_document_type: "NORMAL_AIR_WAYBILL",
          tracking_number: "TRACK_1"
        }
      ]
    }
  ]);
  assert.deepEqual(trackingNumberPayloads, [
    {
      orderSn: "ORDER_1",
      responseOptionalFields: []
    }
  ]);
  assert.deepEqual(callSequence, [
    "getShippingDocumentParameter",
    "createShippingDocument:1",
    "getShippingDocumentResult",
    "getTrackingNumber",
    "createShippingDocument:2",
    "getShippingDocumentResult",
    "downloadShippingDocument",
    "uploadFile"
  ]);
  assert.ok(stateTransitions.some((transition) => transition.state === JOB_STATES.DOC_DOWNLOADED));
  assert.ok(stateTransitions.some((transition) => transition.state === JOB_STATES.DONE));
});

test("createDocumentTask uses trackingNumber on first attempt when provided", async () => {
  const createShippingDocumentPayloads = [];
  const result = await createDocumentTask(
    {
      async createShippingDocument(payload) {
        createShippingDocumentPayloads.push(payload);
        return { response: {} };
      }
    },
    {
      packageKey: "PKG_DIRECT",
      orderId: "ORDER_DIRECT",
      shippingDocumentType: "NORMAL_AIR_WAYBILL",
      logger: createNoopLogger(),
      jobKey: "shopee:sp_shop_01:PKG_DIRECT",
      trackingNumber: "TRACK_DIRECT"
    }
  );

  assert.deepEqual(createShippingDocumentPayloads, [
    {
      order_list: [
        {
          order_sn: "ORDER_DIRECT",
          shipping_document_type: "NORMAL_AIR_WAYBILL",
          tracking_number: "TRACK_DIRECT"
        }
      ]
    }
  ]);
  assert.deepEqual(result, {
    initialResult: null,
    trackingNumber: "TRACK_DIRECT"
  });
});

test("extractShippingMethod prefers fulfillable pickup when dropoff has no branches but both methods listed", () => {
  const payload = {
    response: {
      info_needed: {
        dropoff: ["branch_id"],
        pickup: ["pickup_time_id"]
      },
      dropoff: { branch_list: null },
      pickup: {
        address_list: [
          {
            address_id: 22727,
            time_slot_list: [{ pickup_time_id: "1775203200_1" }]
          }
        ]
      }
    }
  };
  const method = extractShippingMethod(payload, {
    id: "sp_shop_01",
    shippingMethodPreference: "dropoff"
  });
  assert.ok(method.pickup);
  assert.equal(method.pickup.address_id, 22727);
  assert.equal(method.pickup.pickup_time_id, "1775203200_1");
});

test("extractShippingMethod defaults to pickup when both methods fulfillable and no preference set", () => {
  const payload = {
    response: {
      info_needed: {
        dropoff: [],
        pickup: ["address_id", "pickup_time_id"]
      },
      dropoff: { branch_list: [] },
      pickup: {
        address_list: [
          {
            address_id: 1001,
            time_slot_list: [{ pickup_time_id: "SLOT-1" }]
          }
        ]
      }
    }
  };
  const shop = { id: "sp_test" };
  const result = extractShippingMethod(payload, shop);
  assert.equal(
    Object.keys(result)[0],
    "pickup",
    "Expected pickup to win when both methods fulfillable and no preference set"
  );
});

test("extractShippingMethod respects explicit dropoff preference even with pickup-first default", () => {
  const payload = {
    response: {
      info_needed: {
        dropoff: [],
        pickup: ["address_id", "pickup_time_id"]
      },
      dropoff: { branch_list: [] },
      pickup: {
        address_list: [
          {
            address_id: 1001,
            time_slot_list: [{ pickup_time_id: "SLOT-1" }]
          }
        ]
      }
    }
  };
  const shop = { id: "sp_test", shippingMethodPreference: "dropoff" };
  const result = extractShippingMethod(payload, shop);
  assert.equal(
    Object.keys(result)[0],
    "dropoff",
    "Explicit shop.shippingMethodPreference='dropoff' must override pickup-first default"
  );
});

test("extractShippingMethod falls back to dropoff when pickup lacks address even with pickup-first default", () => {
  const payload = {
    response: {
      info_needed: {
        dropoff: [],
        pickup: ["address_id", "pickup_time_id"]
      },
      dropoff: { branch_list: [] },
      pickup: { address_list: [] }
    }
  };
  const shop = { id: "sp_test" };
  const result = extractShippingMethod(payload, shop);
  assert.equal(
    Object.keys(result)[0],
    "dropoff",
    "Must fall back to dropoff when pickup is not fulfillable"
  );
});

test("extractShippingMethod uses dropoff when API only offers dropoff (dropoff-only shop case)", () => {
  const payload = {
    response: {
      info_needed: {
        dropoff: []
      },
      dropoff: { branch_list: null }
    }
  };
  const shop = { id: "sp_test" };
  const result = extractShippingMethod(payload, shop);
  assert.equal(
    Object.keys(result)[0],
    "dropoff",
    "When API returns only dropoff in info_needed, must use dropoff regardless of preference"
  );
});

test("processShopeeJob attempts ship_order before document polling for dropoff orders", async () => {
  const logger = createNoopLogger();
  const awbTempDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipping-worker-shopee-awb-"));
  const shipOrderPayloads = [];
  const callSequence = [];
  const stateTransitions = [];
  const documents = [];
  const reportRows = [];

  const client = {
    async refreshAccessTokenIfNeeded() {
      return false;
    },
    async getShippingParameter() {
      return {
        response: {
          info_needed: { dropoff: [] },
          dropoff: {
            branch_list: null
          }
        }
      };
    },
    async shipOrder(payload) {
      shipOrderPayloads.push(payload);
      callSequence.push(`shipOrder:${shipOrderPayloads.length}`);
      return { response: {} };
    },
    async getShippingDocumentParameter() {
      callSequence.push("getShippingDocumentParameter");
      return {
        response: {
          result_list: [
            {
              shipping_document_type: "NORMAL_AIR_WAYBILL"
            }
          ]
        }
      };
    },
    async createShippingDocument() {
      callSequence.push("createShippingDocument");
      return { response: {} };
    },
    async getShippingDocumentResult() {
      callSequence.push("getShippingDocumentResult");
      return {
        response: {
          result_list: [
            {
              pdf_file: "https://example.com/awb.pdf",
              tracking_number: "TRACK_1",
              logistics_channel: "SPX",
              status: "DOCUMENT_READY"
            }
          ]
        }
      };
    },
    async downloadShippingDocument() {
      callSequence.push("downloadShippingDocument");
      return Buffer.from("%PDF-1.4 test content", "utf8");
    },
    async getOrderDetails() {
      return {
        response: {
          order_list: [
            {
              order_sn: "ORDER_1",
              order_status: "READY_TO_SHIP",
              recipient_address: {
                name: "Alice"
              },
              item_list: [
                {
                  item_name: "Dog Food",
                  model_sku: "SKU-DF-1",
                  model_quantity_purchased: 2
                }
              ]
            }
          ]
        }
      };
    }
  };

  const dbApi = {
    updateJobState(_db, jobKey, state, patch) {
      stateTransitions.push({
        jobKey,
        state,
        patch: patch || {}
      });
    },
    upsertShipmentDocument(_db, payload) {
      documents.push(payload);
    },
    upsertReportRow(_db, payload) {
      reportRows.push(payload);
    }
  };

  const result = await processShopeeJob({
    job: {
      job_key: "shopee:sp_shop_01:ORDER_1",
      platform: "shopee",
      shop_id: "sp_shop_01",
      order_id: "ORDER_1",
      package_key: "ORDER_1",
      state: JOB_STATES.DISCOVERED,
      marketplace_status_before: "READY_TO_SHIP",
      marketplace_status_after: null,
      buyer_name: null,
      courier: null,
      tracking_number: null
    },
    shop: {
      id: "sp_shop_01"
    },
    client,
    db: {},
    dbApi,
    oneDriveClient: {
      async uploadFile() {
        callSequence.push("uploadFile");
        return {
          id: "onedrive-item-1"
        };
      }
    },
    config: {
      awbTempDir,
      oneDrive: {
        folderAwb: "/Orders/AirwayBills"
      }
    },
    logger
  });

  assert.deepEqual(shipOrderPayloads, [
    {
      order_sn: "ORDER_1",
      dropoff: {}
    }
  ]);
  assert.deepEqual(callSequence, [
    "shipOrder:1",
    "getShippingDocumentParameter",
    "createShippingDocument",
    "getShippingDocumentResult",
    "downloadShippingDocument",
    "uploadFile"
  ]);
  const docDownloadedIndex = stateTransitions.findIndex(
    (transition) => transition.state === JOB_STATES.DOC_DOWNLOADED
  );
  const marketplaceUpdatedIndex = stateTransitions.findIndex(
    (transition) => transition.state === JOB_STATES.MARKETPLACE_UPDATED
  );
  assert.notEqual(docDownloadedIndex, -1);
  assert.notEqual(marketplaceUpdatedIndex, -1);
  assert.ok(marketplaceUpdatedIndex < docDownloadedIndex);
  assert.equal(
    stateTransitions[marketplaceUpdatedIndex].patch.marketplaceStatusAfter,
    "ship_order_submitted"
  );
  assert.equal(fs.existsSync(result.localAwbPath), true);
  assert.equal(reportRows.length, 1);
  assert.equal(documents.length, 1);
});

test("processShopeeJob retries ship_order after document when dropoff ship_order requires print first", async () => {
  const logger = createNoopLogger();
  const awbTempDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipping-worker-shopee-awb-"));
  const shipOrderPayloads = [];
  const callSequence = [];
  let documentDownloaded = false;

  const client = {
    async refreshAccessTokenIfNeeded() {
      return false;
    },
    async getShippingParameter() {
      return {
        response: {
          info_needed: { dropoff: [] },
          dropoff: {
            branch_list: null
          }
        }
      };
    },
    async shipOrder(payload) {
      shipOrderPayloads.push(payload);
      callSequence.push(`shipOrder:${shipOrderPayloads.length}`);
      if (!documentDownloaded) {
        throw new Error("logistics.shipping_document_should_print_first");
      }
      return { response: {} };
    },
    async getShippingDocumentParameter() {
      callSequence.push("getShippingDocumentParameter");
      return {
        response: {
          result_list: [
            {
              shipping_document_type: "NORMAL_AIR_WAYBILL"
            }
          ]
        }
      };
    },
    async createShippingDocument() {
      callSequence.push("createShippingDocument");
      return { response: {} };
    },
    async getShippingDocumentResult() {
      callSequence.push("getShippingDocumentResult");
      return {
        response: {
          result_list: [
            {
              pdf_file: "https://example.com/awb.pdf",
              tracking_number: "TRACK_1",
              logistics_channel: "SPX",
              status: "DOCUMENT_READY"
            }
          ]
        }
      };
    },
    async downloadShippingDocument() {
      callSequence.push("downloadShippingDocument");
      documentDownloaded = true;
      return Buffer.from("%PDF-1.4 test content", "utf8");
    },
    async getOrderDetails() {
      return {
        response: {
          order_list: [
            {
              order_sn: "ORDER_1",
              order_status: "READY_TO_SHIP",
              recipient_address: { name: "Alice" },
              item_list: [
                {
                  item_name: "Dog Food",
                  model_sku: "SKU-DF-1",
                  model_quantity_purchased: 2
                }
              ]
            }
          ]
        }
      };
    }
  };

  const stateTransitions = [];
  const dbApi = {
    updateJobState(_db, jobKey, state, patch) {
      stateTransitions.push({ jobKey, state, patch: patch || {} });
    },
    upsertShipmentDocument() {},
    upsertReportRow() {}
  };

  await processShopeeJob({
    job: {
      job_key: "shopee:sp_shop_01:ORDER_1",
      platform: "shopee",
      shop_id: "sp_shop_01",
      order_id: "ORDER_1",
      package_key: "ORDER_1",
      state: JOB_STATES.DISCOVERED,
      marketplace_status_before: "READY_TO_SHIP",
      marketplace_status_after: null,
      buyer_name: null,
      courier: null,
      tracking_number: null
    },
    shop: { id: "sp_shop_01" },
    client,
    db: {},
    dbApi,
    oneDriveClient: {
      async uploadFile() {
        callSequence.push("uploadFile");
        return { id: "onedrive-item-1" };
      }
    },
    config: {
      awbTempDir,
      oneDrive: { folderAwb: "/Orders/AirwayBills" }
    },
    logger
  });

  const expectedDropoffPayload = { order_sn: "ORDER_1", dropoff: {} };
  assert.deepEqual(shipOrderPayloads, [expectedDropoffPayload, expectedDropoffPayload]);
  assert.deepEqual(callSequence, [
    "shipOrder:1",
    "getShippingDocumentParameter",
    "createShippingDocument",
    "getShippingDocumentResult",
    "downloadShippingDocument",
    "uploadFile",
    "shipOrder:2"
  ]);
  const docDownloadedIndex = stateTransitions.findIndex(
    (transition) => transition.state === JOB_STATES.DOC_DOWNLOADED
  );
  const marketplaceUpdatedIndex = stateTransitions.findIndex(
    (transition) => transition.state === JOB_STATES.MARKETPLACE_UPDATED
  );
  assert.notEqual(docDownloadedIndex, -1);
  assert.notEqual(marketplaceUpdatedIndex, -1);
  assert.ok(docDownloadedIndex < marketplaceUpdatedIndex);
});

test("processShopeeJob retries ship_order with package_number when split-order error is returned", async () => {
  const logger = createNoopLogger();
  const awbTempDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipping-worker-shopee-awb-"));
  const shippingParameterCalls = [];
  const shipOrderPayloads = [];

  const client = {
    async refreshAccessTokenIfNeeded() {
      return false;
    },
    async getShippingParameter(payload) {
      shippingParameterCalls.push(payload);
      if (shippingParameterCalls.length === 1) {
        throw new Error("package_number required for split order");
      }
      return {
        response: {
          info_needed: { pickup: ["pickup_time_id"] },
          pickup: {
            address_list: [
              {
                address_id: 1,
                time_slot_list: [
                  {
                    pickup_time_id: "TS-001"
                  }
                ]
              }
            ]
          }
        }
      };
    },
    async shipOrder(payload) {
      shipOrderPayloads.push(payload);
      if (shipOrderPayloads.length === 1) {
        throw new Error("ship_order_not_need_pacakge_number package_number required for split order");
      }
      return { response: {} };
    },
    async getShippingDocumentParameter() {
      return {
        response: {
          result_list: [
            {
              shipping_document_type: "NORMAL_AIR_WAYBILL"
            }
          ]
        }
      };
    },
    async createShippingDocument() {
      return { response: {} };
    },
    async getShippingDocumentResult() {
      return {
        response: {
          result_list: [
            {
              pdf_file: "https://example.com/awb.pdf",
              tracking_number: "TRACK_1",
              logistics_channel: "SPX",
              status: "DOCUMENT_READY"
            }
          ]
        }
      };
    },
    async downloadShippingDocument() {
      return Buffer.from("%PDF-1.4 test content", "utf8");
    },
    async getOrderDetails() {
      return {
        response: {
          order_list: [
            {
              order_sn: "ORDER_1",
              order_status: "READY_TO_SHIP",
              recipient_address: {
                name: "Alice"
              },
              item_list: [
                {
                  item_name: "Dog Food",
                  model_sku: "SKU-DF-1",
                  model_quantity_purchased: 2
                }
              ]
            }
          ]
        }
      };
    }
  };

  const dbApi = {
    updateJobState() {},
    upsertShipmentDocument() {},
    upsertReportRow() {}
  };

  await processShopeeJob({
    job: {
      job_key: "shopee:sp_shop_01:PKG_1",
      platform: "shopee",
      shop_id: "sp_shop_01",
      order_id: "ORDER_1",
      package_key: "PKG_1",
      state: JOB_STATES.DISCOVERED,
      marketplace_status_before: "READY_TO_SHIP",
      marketplace_status_after: null,
      buyer_name: null,
      courier: null,
      tracking_number: null
    },
    shop: {
      id: "sp_shop_01"
    },
    client,
    db: {},
    dbApi,
    oneDriveClient: {
      async uploadFile() {
        return {
          id: "onedrive-item-1"
        };
      }
    },
    config: {
      awbTempDir,
      oneDrive: {
        folderAwb: "/Orders/AirwayBills"
      }
    },
    logger
  });

  assert.deepEqual(shippingParameterCalls, [
    {
      orderSn: "ORDER_1"
    },
    {
      orderSn: "ORDER_1",
      packageNumber: "PKG_1"
    }
  ]);
  assert.equal(shipOrderPayloads.length, 2);
  assert.deepEqual(shipOrderPayloads[0], {
    order_sn: "ORDER_1",
    pickup: {
      address_id: 1,
      pickup_time_id: "TS-001"
    }
  });
  assert.deepEqual(shipOrderPayloads[1], {
    order_sn: "ORDER_1",
    package_number: "PKG_1",
    pickup: {
      address_id: 1,
      pickup_time_id: "TS-001"
    }
  });
});

test("processShopeeJob handles direct should_print_first from split retry catch", async () => {
  const logger = createNoopLogger();
  const awbTempDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipping-worker-shopee-awb-"));
  const shipOrderPayloads = [];
  const callSequence = [];
  const stateTransitions = [];

  const client = {
    async refreshAccessTokenIfNeeded() {
      return false;
    },
    async getShippingParameter() {
      return {
        response: {
          info_needed: { pickup: ["pickup_time_id"] },
          pickup: {
            address_list: [
              {
                address_id: 1,
                time_slot_list: [{ pickup_time_id: "TS-001" }]
              }
            ]
          }
        }
      };
    },
    async shipOrder(payload) {
      shipOrderPayloads.push(payload);
      callSequence.push(`shipOrder:${shipOrderPayloads.length}`);
      if (shipOrderPayloads.length === 1) {
        throw new Error("package_number required for split order");
      }
      if (shipOrderPayloads.length === 2) {
        throw new Error("logistics.shipping_document_should_print_first");
      }
      return { response: {} };
    },
    async getShippingDocumentParameter() {
      callSequence.push("getShippingDocumentParameter");
      return {
        response: {
          result_list: [
            {
              shipping_document_type: "NORMAL_AIR_WAYBILL"
            }
          ]
        }
      };
    },
    async createShippingDocument() {
      callSequence.push("createShippingDocument");
      return { response: {} };
    },
    async getShippingDocumentResult() {
      callSequence.push("getShippingDocumentResult");
      return {
        response: {
          result_list: [
            {
              pdf_file: "https://example.com/awb.pdf",
              tracking_number: "TRACK_1",
              logistics_channel: "SPX",
              status: "DOCUMENT_READY"
            }
          ]
        }
      };
    },
    async downloadShippingDocument() {
      callSequence.push("downloadShippingDocument");
      return Buffer.from("%PDF-1.4 test content", "utf8");
    },
    async getOrderDetails() {
      return {
        response: {
          order_list: [
            {
              order_sn: "ORDER_1",
              order_status: "READY_TO_SHIP",
              recipient_address: { name: "Alice" },
              item_list: [
                {
                  item_name: "Dog Food",
                  model_sku: "SKU-DF-1",
                  model_quantity_purchased: 2
                }
              ]
            }
          ]
        }
      };
    }
  };

  const dbApi = {
    updateJobState(_db, jobKey, state, patch) {
      stateTransitions.push({ jobKey, state, patch: patch || {} });
    },
    upsertShipmentDocument() {},
    upsertReportRow() {}
  };

  await processShopeeJob({
    job: {
      job_key: "shopee:sp_shop_01:PKG_1",
      platform: "shopee",
      shop_id: "sp_shop_01",
      order_id: "ORDER_1",
      package_key: "PKG_1",
      state: JOB_STATES.DISCOVERED,
      marketplace_status_before: "READY_TO_SHIP",
      marketplace_status_after: null,
      buyer_name: null,
      courier: null,
      tracking_number: null
    },
    shop: { id: "sp_shop_01" },
    client,
    db: {},
    dbApi,
    oneDriveClient: {
      async uploadFile() {
        callSequence.push("uploadFile");
        return { id: "onedrive-item-1" };
      }
    },
    config: {
      awbTempDir,
      oneDrive: { folderAwb: "/Orders/AirwayBills" }
    },
    logger
  });

  assert.deepEqual(shipOrderPayloads, [
    {
      order_sn: "ORDER_1",
      pickup: {
        address_id: 1,
        pickup_time_id: "TS-001"
      }
    },
    {
      order_sn: "ORDER_1",
      package_number: "PKG_1",
      pickup: {
        address_id: 1,
        pickup_time_id: "TS-001"
      }
    },
    {
      order_sn: "ORDER_1",
      pickup: {
        address_id: 1,
        pickup_time_id: "TS-001"
      }
    }
  ]);
  assert.deepEqual(callSequence, [
    "shipOrder:1",
    "shipOrder:2",
    "getShippingDocumentParameter",
    "createShippingDocument",
    "getShippingDocumentResult",
    "downloadShippingDocument",
    "uploadFile",
    "shipOrder:3"
  ]);
  const marketplaceUpdated = stateTransitions.find(
    (transition) => transition.state === JOB_STATES.MARKETPLACE_UPDATED
  );
  assert.ok(marketplaceUpdated);
  assert.equal(marketplaceUpdated.patch.marketplaceStatusAfter, "ship_order_submitted");
});

test("processShopeeJob retries shipping document APIs with package_number for split orders", async () => {
  const logger = createNoopLogger();
  const awbTempDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipping-worker-shopee-awb-"));
  const shippingDocumentParameterPayloads = [];
  const createShippingDocumentPayloads = [];
  const shippingDocumentResultPayloads = [];
  const trackingNumberPayloads = [];

  const client = {
    async refreshAccessTokenIfNeeded() {
      return false;
    },
    async getShippingParameter() {
      return {
        response: {
          info_needed: { pickup: ["pickup_time_id"] },
          pickup: {
            address_list: [
              {
                address_id: 1,
                time_slot_list: [
                  {
                    pickup_time_id: "TS-001"
                  }
                ]
              }
            ]
          }
        }
      };
    },
    async shipOrder() {
      return { response: {} };
    },
    async getShippingDocumentParameter(payload) {
      shippingDocumentParameterPayloads.push(payload);
      if (!payload.order_list[0].package_number) {
        throw new Error("package_number required for split order");
      }
      return {
        response: {
          result_list: [
            {
              shipping_document_type: "NORMAL_AIR_WAYBILL"
            }
          ]
        }
      };
    },
    async createShippingDocument(payload) {
      createShippingDocumentPayloads.push(payload);
      if (!payload.order_list[0].package_number) {
        throw new Error("split order requires package_number");
      }
      return { response: {} };
    },
    async getShippingDocumentResult(payload) {
      shippingDocumentResultPayloads.push(payload);
      if (!payload.order_list[0].package_number) {
        throw new Error("package_number required for split order");
      }
      return {
        response: {
          result_list: [
            {
              pdf_file: "https://example.com/awb.pdf",
              tracking_number: null,
              logistics_channel: "SPX",
              status: "DOCUMENT_READY"
            }
          ]
        }
      };
    },
    async getTrackingNumber(payload) {
      trackingNumberPayloads.push(payload);
      if (!payload.packageNumber) {
        throw new Error("package_number required for split order");
      }
      return {
        response: {
          tracking_number: "TRACK_1"
        }
      };
    },
    async downloadShippingDocument() {
      return Buffer.from("%PDF-1.4 test content", "utf8");
    },
    async getOrderDetails() {
      return {
        response: {
          order_list: [
            {
              order_sn: "ORDER_1",
              order_status: "READY_TO_SHIP",
              recipient_address: {
                name: "Alice"
              },
              item_list: [
                {
                  item_name: "Dog Food",
                  model_sku: "SKU-DF-1",
                  model_quantity_purchased: 2
                }
              ]
            }
          ]
        }
      };
    }
  };

  const dbApi = {
    updateJobState() {},
    upsertShipmentDocument() {},
    upsertReportRow() {}
  };

  await processShopeeJob({
    job: {
      job_key: "shopee:sp_shop_01:PKG_1",
      platform: "shopee",
      shop_id: "sp_shop_01",
      order_id: "ORDER_1",
      package_key: "PKG_1",
      state: JOB_STATES.DISCOVERED,
      marketplace_status_before: "READY_TO_SHIP",
      marketplace_status_after: null,
      buyer_name: null,
      courier: null,
      tracking_number: null
    },
    shop: {
      id: "sp_shop_01"
    },
    client,
    db: {},
    dbApi,
    oneDriveClient: {
      async uploadFile() {
        return {
          id: "onedrive-item-1"
        };
      }
    },
    config: {
      awbTempDir,
      oneDrive: {
        folderAwb: "/Orders/AirwayBills"
      }
    },
    logger
  });

  assert.deepEqual(shippingDocumentParameterPayloads, [
    {
      order_list: [
        {
          order_sn: "ORDER_1"
        }
      ]
    },
    {
      order_list: [
        {
          order_sn: "ORDER_1",
          package_number: "PKG_1"
        }
      ]
    }
  ]);
  assert.deepEqual(createShippingDocumentPayloads, [
    {
      order_list: [
        {
          order_sn: "ORDER_1",
          shipping_document_type: "NORMAL_AIR_WAYBILL",
          tracking_number: "TRACK_1"
        }
      ]
    },
    {
      order_list: [
        {
          order_sn: "ORDER_1",
          package_number: "PKG_1",
          shipping_document_type: "NORMAL_AIR_WAYBILL",
          tracking_number: "TRACK_1"
        }
      ]
    }
  ]);
  assert.deepEqual(shippingDocumentResultPayloads, [
    {
      order_list: [
        {
          order_sn: "ORDER_1",
          shipping_document_type: "NORMAL_AIR_WAYBILL"
        }
      ]
    },
    {
      order_list: [
        {
          order_sn: "ORDER_1",
          package_number: "PKG_1",
          shipping_document_type: "NORMAL_AIR_WAYBILL"
        }
      ]
    }
  ]);
  assert.deepEqual(trackingNumberPayloads, [
    {
      orderSn: "ORDER_1",
      responseOptionalFields: []
    },
    {
      orderSn: "ORDER_1",
      packageNumber: "PKG_1",
      responseOptionalFields: []
    }
  ]);
});

test("processShopeeJob continues when ship_order reports already shipped on first attempt", async () => {
  const logger = createNoopLogger();
  const awbTempDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipping-worker-shopee-awb-"));
  const shipOrderPayloads = [];
  const stateTransitions = [];

  const client = {
    async refreshAccessTokenIfNeeded() {
      return false;
    },
    async getShippingParameter() {
      return {
        response: {
          info_needed: { dropoff: [] },
          dropoff: { branch_list: null }
        }
      };
    },
    async shipOrder(payload) {
      shipOrderPayloads.push(payload);
      throw new Error("package_already_shipped");
    },
    async getShippingDocumentParameter() {
      return {
        response: {
          result_list: [
            {
              shipping_document_type: "NORMAL_AIR_WAYBILL"
            }
          ]
        }
      };
    },
    async createShippingDocument() {
      return { response: {} };
    },
    async getShippingDocumentResult() {
      return {
        response: {
          result_list: [
            {
              pdf_file: "https://example.com/awb.pdf",
              tracking_number: "TRACK_1",
              logistics_channel: "SPX",
              status: "DOCUMENT_READY"
            }
          ]
        }
      };
    },
    async downloadShippingDocument() {
      return Buffer.from("%PDF-1.4 test content", "utf8");
    },
    async getOrderDetails() {
      return {
        response: {
          order_list: [
            {
              order_sn: "ORDER_1",
              order_status: "READY_TO_SHIP",
              recipient_address: { name: "Alice" },
              item_list: [
                {
                  item_name: "Dog Food",
                  model_sku: "SKU-DF-1",
                  model_quantity_purchased: 2
                }
              ]
            }
          ]
        }
      };
    }
  };

  const dbApi = {
    updateJobState(_db, jobKey, state, patch) {
      stateTransitions.push({ jobKey, state, patch: patch || {} });
    },
    upsertShipmentDocument() {},
    upsertReportRow() {}
  };

  await processShopeeJob({
    job: {
      job_key: "shopee:sp_shop_01:PKG_1",
      platform: "shopee",
      shop_id: "sp_shop_01",
      order_id: "ORDER_1",
      package_key: "PKG_1",
      state: JOB_STATES.DISCOVERED,
      marketplace_status_before: "READY_TO_SHIP",
      marketplace_status_after: null,
      buyer_name: null,
      courier: null,
      tracking_number: null
    },
    shop: { id: "sp_shop_01" },
    client,
    db: {},
    dbApi,
    oneDriveClient: {
      async uploadFile() {
        return { id: "onedrive-item-1" };
      }
    },
    config: {
      awbTempDir,
      oneDrive: { folderAwb: "/Orders/AirwayBills" }
    },
    logger
  });

  assert.equal(shipOrderPayloads.length, 1);
  assert.deepEqual(shipOrderPayloads[0], {
    order_sn: "ORDER_1",
    dropoff: {}
  });
  const marketplaceUpdated = stateTransitions.find(
    (transition) => transition.state === JOB_STATES.MARKETPLACE_UPDATED
  );
  assert.ok(marketplaceUpdated);
  assert.equal(marketplaceUpdated.patch.marketplaceStatusAfter, "ship_order_already_completed");
});

test("processShopeeJob skips ship_order when get_shipping_parameter says not eligible for rescheduling", async () => {
  const logger = createNoopLogger();
  const awbTempDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipping-worker-shopee-awb-"));
  let shipOrderCalled = false;
  const stateTransitions = [];

  const client = {
    async refreshAccessTokenIfNeeded() {
      return false;
    },
    async getShippingParameter() {
      throw new Error("Shopee API error logistics.not_eligible_for_rescheduling: not eligible for rescheduling");
    },
    async shipOrder() {
      shipOrderCalled = true;
      throw new Error("shipOrder should not be called");
    },
    async getShippingDocumentParameter() {
      return {
        response: {
          result_list: [
            {
              shipping_document_type: "NORMAL_AIR_WAYBILL"
            }
          ]
        }
      };
    },
    async createShippingDocument() {
      return { response: {} };
    },
    async getShippingDocumentResult() {
      return {
        response: {
          result_list: [
            {
              pdf_file: "https://example.com/awb.pdf",
              tracking_number: "TRACK_1",
              logistics_channel: "SPX",
              status: "DOCUMENT_READY"
            }
          ]
        }
      };
    },
    async downloadShippingDocument() {
      return Buffer.from("%PDF-1.4 test content", "utf8");
    },
    async getOrderDetails() {
      return {
        response: {
          order_list: [
            {
              order_sn: "ORDER_1",
              order_status: "READY_TO_SHIP",
              recipient_address: { name: "Alice" },
              item_list: [
                {
                  item_name: "Dog Food",
                  model_sku: "SKU-DF-1",
                  model_quantity_purchased: 2
                }
              ]
            }
          ]
        }
      };
    }
  };

  const dbApi = {
    updateJobState(_db, jobKey, state, patch) {
      stateTransitions.push({ jobKey, state, patch: patch || {} });
    },
    upsertShipmentDocument() {},
    upsertReportRow() {}
  };

  await processShopeeJob({
    job: {
      job_key: "shopee:sp_shop_01:PKG_1",
      platform: "shopee",
      shop_id: "sp_shop_01",
      order_id: "ORDER_1",
      package_key: "PKG_1",
      state: JOB_STATES.DISCOVERED,
      marketplace_status_before: "READY_TO_SHIP",
      marketplace_status_after: null,
      buyer_name: null,
      courier: null,
      tracking_number: null
    },
    shop: { id: "sp_shop_01" },
    client,
    db: {},
    dbApi,
    oneDriveClient: {
      async uploadFile() {
        return { id: "onedrive-item-1" };
      }
    },
    config: {
      awbTempDir,
      oneDrive: { folderAwb: "/Orders/AirwayBills" }
    },
    logger
  });

  assert.equal(shipOrderCalled, false);
  const marketplaceUpdated = stateTransitions.find(
    (transition) => transition.state === JOB_STATES.MARKETPLACE_UPDATED
  );
  assert.ok(marketplaceUpdated);
  assert.equal(marketplaceUpdated.patch.marketplaceStatusAfter, "ship_order_already_completed");
});

test("processShopeeJob continues when split retry returns already shipped error", async () => {
  const logger = createNoopLogger();
  const awbTempDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipping-worker-shopee-awb-"));
  const shipOrderPayloads = [];
  const stateTransitions = [];

  const client = {
    async refreshAccessTokenIfNeeded() {
      return false;
    },
    async getShippingParameter() {
      return {
        response: {
          info_needed: { pickup: ["pickup_time_id"] },
          pickup: {
            address_list: [
              {
                address_id: 1,
                time_slot_list: [{ pickup_time_id: "TS-001" }]
              }
            ]
          }
        }
      };
    },
    async shipOrder(payload) {
      shipOrderPayloads.push(payload);
      if (shipOrderPayloads.length === 1) {
        throw new Error("package_number is required for split order");
      }
      throw new Error("already been shipped");
    },
    async getShippingDocumentParameter() {
      return {
        response: {
          result_list: [
            {
              shipping_document_type: "NORMAL_AIR_WAYBILL"
            }
          ]
        }
      };
    },
    async createShippingDocument() {
      return { response: {} };
    },
    async getShippingDocumentResult() {
      return {
        response: {
          result_list: [
            {
              pdf_file: "https://example.com/awb.pdf",
              tracking_number: "TRACK_1",
              logistics_channel: "SPX",
              status: "DOCUMENT_READY"
            }
          ]
        }
      };
    },
    async downloadShippingDocument() {
      return Buffer.from("%PDF-1.4 test content", "utf8");
    },
    async getOrderDetails() {
      return {
        response: {
          order_list: [
            {
              order_sn: "ORDER_1",
              order_status: "READY_TO_SHIP",
              recipient_address: { name: "Alice" },
              item_list: [
                {
                  item_name: "Dog Food",
                  model_sku: "SKU-DF-1",
                  model_quantity_purchased: 2
                }
              ]
            }
          ]
        }
      };
    }
  };

  const dbApi = {
    updateJobState(_db, jobKey, state, patch) {
      stateTransitions.push({ jobKey, state, patch: patch || {} });
    },
    upsertShipmentDocument() {},
    upsertReportRow() {}
  };

  await processShopeeJob({
    job: {
      job_key: "shopee:sp_shop_01:PKG_1",
      platform: "shopee",
      shop_id: "sp_shop_01",
      order_id: "ORDER_1",
      package_key: "PKG_1",
      state: JOB_STATES.DISCOVERED,
      marketplace_status_before: "READY_TO_SHIP",
      marketplace_status_after: null,
      buyer_name: null,
      courier: null,
      tracking_number: null
    },
    shop: { id: "sp_shop_01" },
    client,
    db: {},
    dbApi,
    oneDriveClient: {
      async uploadFile() {
        return { id: "onedrive-item-1" };
      }
    },
    config: {
      awbTempDir,
      oneDrive: { folderAwb: "/Orders/AirwayBills" }
    },
    logger
  });

  assert.equal(shipOrderPayloads.length, 2);
  assert.deepEqual(shipOrderPayloads[0], {
    order_sn: "ORDER_1",
    pickup: {
      address_id: 1,
      pickup_time_id: "TS-001"
    }
  });
  assert.deepEqual(shipOrderPayloads[1], {
    order_sn: "ORDER_1",
    package_number: "PKG_1",
    pickup: {
      address_id: 1,
      pickup_time_id: "TS-001"
    }
  });
  const marketplaceUpdated = stateTransitions.find(
    (transition) => transition.state === JOB_STATES.MARKETPLACE_UPDATED
  );
  assert.ok(marketplaceUpdated);
  assert.equal(marketplaceUpdated.patch.marketplaceStatusAfter, "ship_order_already_completed");
});

test("buildSyntheticDiscovery matches discovery shape and unwraps escrow", () => {
  const job = {
    job_key: "shopee:SHOP1:PKG1",
    shop_id: "SHOP1",
    order_id: "ORDER_SN_1",
    package_key: "PKG1",
    marketplace_status_before: "READY_TO_SHIP",
    buyer_name: "Buyer",
    courier: "J&T",
    tracking_number: "TRACK1"
  };
  const shop = { id: "SHOP1", shopName: "My Shop", region: "SG" };
  const orderDetail = {
    order_sn: "ORDER_SN_1",
    create_time: 1700000000,
    recipient_address: { name: "Addr Name" },
    item_list: [{ item_name: "Widget", model_quantity_purchased: 2 }],
    shipping_carrier: "J&T Express"
  };
  const row = buildSyntheticDiscovery({
    job,
    shop,
    orderDetail,
    escrowPayload: { response: { order_sn: "ORDER_SN_1", escrow: true } }
  });
  assert.equal(row.platform, "shopee");
  assert.equal(row.orderId, "ORDER_SN_1");
  assert.equal(row.packageKey, "PKG1");
  assert.equal(row._synthetic, true);
  assert.equal(row.buyerName, "Addr Name");
  assert.ok(row.itemSummary.includes("Widget"));
  assert.equal(row.qtyTotal, 2);
  assert.ok(row.rawEscrow && row.rawEscrow.escrow);
});

function createPostShipDocumentFailureFixture({ retryCount = 0 } = {}) {
  const orderNotExist = new Error(
    "Shopee API error logistics.order_not_exist: The order_sn 260917DEMO0006 is not exist."
  );
  const stateTransitions = [];
  const skippedJobs = [];
  return {
    orderNotExist,
    stateTransitions,
    skippedJobs,
    args: {
      job: {
        job_key: "shopee:sp_demo_a:260917DEMO0006",
        platform: "shopee",
        shop_id: "sp_demo_a",
        order_id: "260917DEMO0006",
        package_key: "OFG000000000000002",
        state: JOB_STATES.DISCOVERED,
        marketplace_status_before: "READY_TO_SHIP",
        marketplace_status_after: null,
        buyer_name: null,
        courier: null,
        tracking_number: "SPXMY000000000001",
        retry_count: retryCount
      },
      shop: { id: "sp_demo_a" },
      client: {
        async getOrderDetails() {
          return {
            response: {
              order_list: [{ order_sn: "260917DEMO0006", order_status: "PROCESSED" }]
            }
          };
        },
        async getShippingDocumentParameter() {
          return {
            response: {
              result_list: [{ shipping_document_type: "NORMAL_AIR_WAYBILL" }]
            }
          };
        },
        async createShippingDocument() {
          throw orderNotExist;
        },
        async getShippingDocumentResult() {
          throw orderNotExist;
        }
      },
      db: {},
      dbApi: {
        updateJobState(_db, jobKey, state, patch) {
          stateTransitions.push({ jobKey, state, patch: patch || {} });
        },
        markJobSkipped(_db, jobKey, reason, skipState) {
          skippedJobs.push({ jobKey, reason, skipState });
        }
      },
      config: {
        awbTempDir: fs.mkdtempSync(path.join(os.tmpdir(), "shipping-worker-shopee-post-ship-"))
      },
      logger: createNoopLogger()
    }
  };
}

test("prepareShopeeJob keeps post-ship AWB failures retryable so the AWB is not orphaned", async () => {
  const fixture = createPostShipDocumentFailureFixture();
  assert.equal(classifyError(fixture.orderNotExist).retryable, false);

  let thrown = null;
  try {
    await prepareShopeeJob(fixture.args);
  } catch (error) {
    thrown = error;
  }

  assert.ok(thrown, "prepareShopeeJob should throw");
  assert.equal(thrown.code, "SHOPEE_POST_SHIP_DOC_FAILED");
  assert.equal(thrown.resumeState, undefined);
  assert.match(thrown.message, /order already shipped, AWB not generated yet/);
  assert.match(thrown.message, /logistics\.order_not_exist/);
  assert.equal(classifyError(thrown).retryable, true);
  assert.deepEqual(fixture.skippedJobs, []);
  assert.ok(
    fixture.stateTransitions.some((transition) => transition.state === JOB_STATES.MARKETPLACE_UPDATED)
  );
});

test("prepareShopeeJob gives up on post-ship AWB failures after the retry cap", async () => {
  const fixture = createPostShipDocumentFailureFixture({
    retryCount: SHOPEE_POST_SHIP_DOC_MAX_RETRIES
  });

  let thrown = null;
  try {
    await prepareShopeeJob(fixture.args);
  } catch (error) {
    thrown = error;
  }

  assert.ok(thrown, "prepareShopeeJob should throw");
  assert.equal(thrown.code, "SHOPEE_POST_SHIP_DOC_FAILED");
  assert.match(
    thrown.message,
    new RegExp(`AWB still missing after ${SHOPEE_POST_SHIP_DOC_MAX_RETRIES} retries`)
  );
  assert.match(thrown.message, /logistics\.order_not_exist/);
  assert.equal(classifyError(thrown).retryable, false);
});

test("prepareShopeeJob leaves pre-ship failures unchanged", async () => {
  const preShipError = new Error("Shopee API error logistics.invalid_param: address is invalid");
  const shipOrderCalls = [];
  let thrown = null;
  try {
    await prepareShopeeJob({
      job: {
        job_key: "shopee:sp_shop_01:ORDER_PRE",
        platform: "shopee",
        shop_id: "sp_shop_01",
        order_id: "ORDER_PRE",
        package_key: "ORDER_PRE",
        state: JOB_STATES.DISCOVERED,
        marketplace_status_before: "READY_TO_SHIP",
        marketplace_status_after: null,
        tracking_number: null,
        retry_count: 0
      },
      shop: { id: "sp_shop_01" },
      client: {
        async getOrderDetails() {
          return {
            response: {
              order_list: [{ order_sn: "ORDER_PRE", order_status: "READY_TO_SHIP" }]
            }
          };
        },
        async getShippingParameter() {
          throw preShipError;
        },
        async shipOrder(payload) {
          shipOrderCalls.push(payload);
          return { response: {} };
        }
      },
      db: {},
      dbApi: {
        updateJobState() {},
        markJobSkipped() {}
      },
      config: {
        awbTempDir: fs.mkdtempSync(path.join(os.tmpdir(), "shipping-worker-shopee-pre-ship-"))
      },
      logger: createNoopLogger()
    });
  } catch (error) {
    thrown = error;
  }

  assert.equal(thrown, preShipError);
  assert.equal(classifyError(thrown).retryable, false);
  assert.deepEqual(shipOrderCalls, []);
});
