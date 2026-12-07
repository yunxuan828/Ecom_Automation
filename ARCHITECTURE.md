# Architecture

## System Shape

`shipping-worker` is a scheduled Node.js CLI worker.

It is designed to run in one of these modes:

- manual command
- Windows Task Scheduler
- Linux `systemd` timer
- optional infinite loop via `run --loop`

The default production shape in this repo now uses `run --loop` with scheduled processing windows:

- start
- stay resident in loop mode
- check schedule windows (`PROCESSING_SCHEDULE`)
- run one cycle when a window is reached
- sleep/poll between windows
- allow file-based webhook wake checks during sleep

This is important because the worker is not modeled as a permanent app server.
The dashboard Express server is a separate permanent process (typically its own PM2 process).

## Top-Level Runtime Flow

```mermaid
flowchart TD
  S[Scheduler or CLI] --> I[src/index.js]
  I --> C[src/config.js]
  I --> SCH[src/utils/schedule.js]
  I --> WT[data/webhook-trigger]
  I --> D[src/db.js]
  I --> L[src/lock.js]
  L --> R[src/runner.js runCycle]
  SCH --> G{schedule window reached}
  WT --> IS[interruptibleSleep/consume trigger]
  G -->|yes| R
  G -->|no| IS
  WH[src/dashboard/routes/webhook.js] --> WT
  WH --> J
  R --> A[merge persisted auth + Lazada reauth checks]
  R --> X[discover enabled shops]
  X --> J[shipment_jobs upsert]
  R --> DR[build discovery artifacts]
  R --> P[process processable jobs]
  P --> LF[src/platforms/lazadaFlow.js]
  P --> SF[src/platforms/shopeeFlow.js]
  LF --> O[src/onedriveClient.js]
  SF --> O
  LF --> DB[(SQLite)]
  SF --> DB
  R --> RR[upload daily report]
  R --> N[src/notifications.js]
  R --> DB
```

## Module Ownership

### `src/index.js`

Owns the CLI surface:

- `run --once`
- `run --loop`
- `retry-job`
- `skip-job`
- `list-runs`
- `auth:lazada-local`
- `auth:shopee-callback`
- `verify:shopee-sandbox`

It also prints the human-readable summary block after each cycle.

`run --loop` has two runtime sub-modes:

- scheduled mode (when `PROCESSING_SCHEDULE` is set):
  - polls every `WEBHOOK_CHECK_INTERVAL_MS` (default 10s)
  - runs cycle only when `getTriggeredScheduleEntry()` returns a ready window
  - consumes webhook trigger file and logs if trigger arrives outside schedule window
- legacy loop mode (no processing schedule):
  - runs cycle immediately
  - then sleeps `SLEEP_BETWEEN_LOOPS_MS` via `interruptibleSleep()`
  - checks trigger file every `WEBHOOK_CHECK_INTERVAL_MS` and wakes early if present

Internal helpers here:

- `consumeWebhookTrigger()`
- `interruptibleSleep()`

### `src/config.js`

Loads and normalizes runtime config from:

- `.env`
- `config/shops.json`

It also creates directories for:

- DB path
- lock path
- report output
- AWB temp output
- discovery report output

Important newer keys exposed from env include:

- `processingSchedule`
- `processingTimezone`
- `webhookTriggerPath`
- `webhookCheckIntervalMs`
- `shopeeJobConcurrency`

### `src/db.js`

Owns SQLite schema and persistence helpers.

Main tables:

- `shops`
  - persisted config plus live auth state
- `shipment_jobs`
  - package-level state machine
  - includes `fulfillment_method` ("pickup"/"dropoff") column, persisted from Shopee `get_shipping_parameter` API response; applied via additive idempotent migration on startup
- `shipment_documents`
  - AWB metadata and storage paths
- `report_rows`
  - canonical final rows for report generation
- `run_logs`
  - one row per worker cycle

### `src/runner.js`

Owns one full worker cycle:

- merge persisted auth over config
- trigger Lazada reauth alerts
- discover shipments
- upsert jobs
- write discovery artifacts
- process jobs
- upload final reports
- complete/fail run logs
- persist refreshed auth in `finally`

This is the orchestration file. If you want to know "what happens in what order", start here.

Shopee processing in this file is now parallelized:

- groups jobs by shop
- refreshes Shopee token once per shop batch
- runs `prepareShopeeJob()` in parallel with `p-limit` (CommonJS `p-limit@3.1.0`)
- uses `SHOPEE_JOB_CONCURRENCY` (default 5)
- waits via `Promise.allSettled()` before merged AWB finalization

It also deduplicates webhook/discovery overlap using `findJobsByOrderId()` before upsert.

### `src/platforms/lazadaClient.js`

Thin Lazada API wrapper.

Owns:

- request signing
- token refresh
- auth code exchange
- order fetch
- pack / ready-to-ship calls
- document fetch

### `src/platforms/lazadaFlow.js`

Owns Lazada business flow.

Key traits:

- discovery is order-item grouping by package
- pack step may happen before final ready-to-ship
- AWB handling is batch-oriented per shop
- HTML labels may be rendered to PDF via optional Playwright

### `src/platforms/shopeeClient.js`

Thin Shopee API wrapper.

Owns:

- request signing
- token refresh
- shipment list / order detail calls
- shipping transition calls
- shipping document creation / polling

### `src/platforms/shopeeFlow.js`

Owns Shopee business flow.

Key traits:

- two-phase pattern:
  - `prepareShopeeJob()` handles ship transition + doc creation/polling + local AWB prep
  - finalization (`finalizeShopeeJobWithMergedAwb()`) handles report row write and completion state
- tracking number poll skip:
  - if webhook already populated `tracking_number`, `waitForTrackingNumber()` is bypassed

### `src/utils/schedule.js`

Owns processing schedule parsing/checks.

Owns:

- parsing `PROCESSING_SCHEDULE` (for example `mon-sat:08:30,mon-sat:14:00`)
- `getTriggeredScheduleEntry()` runtime schedule-window check
- `formatScheduleEntry()` log-friendly rendering

Used by loop mode in `src/index.js`.

### `src/dashboard/routes/webhook.js`

Shopee push webhook receiver mounted on dashboard server (default path `/shopee/webhook`).

Owns:

- push code 3 (`order_status_push`):
  - upserts `DISCOVERED` jobs directly into SQLite when status is `READY_TO_SHIP`
- push code 4 (`order_trackingno_push`):
  - updates `tracking_number` for existing jobs
- HMAC-SHA256 signature verification using Live Push Partner Key
- writing `data/webhook-trigger` signal file to wake/notify worker loop

It uses a dedicated read-write DB connection (`webhookDb`) with WAL mode.

### `src/dashboard/routes/authCallback.js`

Owns dashboard OAuth callback routes for Shopee/Lazada.

These callback routes are mounted on the dashboard server outside session auth.

### `src/auth/*`

Owns OAuth state signing/verification (used by both production and laptop dev flows) and laptop-only CLI callback helpers.

Current files:

- `lazadaReauthState.js` — sign/verify signed OAuth `state` payload (used by BOTH production dashboard callback AND laptop dev helper)
- `shopeeAuthState.js` — same, for Shopee
- `lazadaLocalCallback.js` — **laptop dev only** — one-shot CLI listener for local OAuth testing; NOT used in production
- `shopeeCallbackServer.js` — **laptop dev only** — same, for Shopee

Production OAuth callbacks are handled by `src/dashboard/routes/authCallback.js`, not these files. See `docs/reauth-playbook.md` for the production flow.

### `src/reporting.js`

Owns Excel generation:

- discovery report
- per-shop Lazada seller exports
- final daily report from `report_rows`

### `src/onedriveClient.js`

Owns OneDrive upload behavior.

Supports:

- static access token mode
- refresh-token mode via Microsoft OAuth token endpoint

### `src/notifications.js`

Owns outbound notifications:

- run summary webhook to `n8n`: one POST per cycle, only when `N8N_NOTIFY_WEBHOOK_URL` is set (skipped silently otherwise). Sends `Authorization: Bearer <N8N_NOTIFY_WEBHOOK_TOKEN>` when the token is set. Delivery failures are logged, never thrown, and logs carry only the webhook hostname.
- Lazada reauth email (when refresh token within warning window, respects cooldown)
- Worker cycle failure email (when all `CYCLE_RETRY_MAX` retries fail in scheduled mode)
- Shopee partner key expired email (Shopee rejects API calls with `error_partner_key_expired`; lists the affected shops, repeats every processing window until the key is replaced)
- Shopee partner key expiry reminder email (once per day per partner ID, starting 7 days before the recorded expiry)
- Shopee `RETRY_SHIP` email (courier pickup failed, shipment must be re-arranged by hand): sent immediately from the dashboard webhook on an `order_status_push`, and again by the worker every processing window while discovery still sees the order
- Lazada repacked email (orders set to `repacked` need Pack & Print in Seller Center; repeats every processing window)

Recipients: reauth, cycle failure and both partner key emails go to `SMTP_REAUTH_TO`. The `RETRY_SHIP` and repacked emails go to `SMTP_RETRY_SHIP_TO`, falling back to `SMTP_REAUTH_TO`. Every email is skipped with a warning log when SMTP is not fully configured (`SMTP_HOST`, `SMTP_FROM` and a recipient list).

## Persistence Model

There are four different persistence layers in this repo.

### 1. File config

- `.env`
- `config/shops.json`

This is startup config, not the only runtime truth.

### 2. SQLite runtime state

`data/shipping-worker.db`

This is where the worker remembers:

- refreshed marketplace tokens
- reauth metadata
- discovered jobs
- document paths
- report rows
- run summaries

### 3. Local filesystem outputs

- `out/awb`
- `out/reports`
- discovery workbook output directory
- `data/webhook-trigger` (ephemeral webhook wake signal file)

These are operator-visible artifacts and staging outputs.

### 4. OneDrive

Final uploaded destination for:

- AWB PDFs
- Excel reports

## Important Persistence Rule

`config/shops.json` is not the final auth source of truth after the worker has already run.

At the start of each cycle:

- `config.shops` is loaded from file
- `dbApi.mergeShopsWithPersistedAuth()` overlays SQLite auth over those shops

The SQLite overlay is narrow on purpose. It currently overrides auth-related fields such as:

- `accessToken`
- `refreshToken`
- `tokenExpiryEpochSec`
- `refreshExpiryEpochSec`
- reauth metadata

It does not replace the whole shop object, so settings like `enabled`, `statusFilter`, `shopName`, and host config still come from the file config.

At the end of each cycle:

- `dbApi.upsertShops(db, runtimeShops)` persists the latest in-memory auth state back into SQLite

So:

- manual token refresh
- Lazada reauth callback
- Shopee callback

all end up changing the DB-backed shop config that future runs use.

## Run Cycle In Actual Order

`runCycle()` in `src/runner.js` does this:

1. Build `runtimeShops` by merging persisted auth over config.
2. Call `maybeTriggerLazadaReauth()`.
3. Persist any updated reauth metadata into `shops`.
4. Filter enabled shops.
5. Create a `run_logs` row.
6. Create OneDrive client.
7. Discover shipments for each enabled shop.
8. Upsert one `shipment_job` per package.
9. Write the discovery workbook.
10. Write per-shop Lazada seller export workbooks.
11. If `MARKETPLACE_WRITE_ENABLED=false`, stop here after logging/sending summary.
12. List processable jobs.
13. Process each job through the platform-specific flow.
14. For Lazada only, batch prepared jobs by shop and finalize them after merged AWB upload.
15. Generate/upload the daily final report from `report_rows`.
16. Mark the run complete and send summary notification.
17. In `finally`, persist the latest runtime shop auth state.

## Job State Machine

Defined in `src/constants.js`:

- `DISCOVERED`
- `MARKETPLACE_UPDATED`
- `DOC_REQUESTED`
- `DOC_READY`
- `DOC_DOWNLOADED`
- `ONEDRIVE_DONE`
- `REPORTED`
- `DONE`
- `FAILED_RETRYABLE`
- `FAILED_MANUAL`
- `SKIPPED`

### Retry model

`src/runner.js` classifies job errors as retryable vs manual.

Retryable failures:

- increment `retry_count`
- store `next_retry_at`
- optionally move the job back to a resume state instead of restarting from zero

Manual failures:

- move the job to `FAILED_MANUAL`
- require operator decision or code fix

## Lazada Pipeline

Lazada has the more unusual flow in this repo.

### Discovery

`discoverLazadaPackages()`:

1. Refresh token if needed.
2. Call Lazada order list API.
3. Fetch order items for each order.
4. Group order items by package.
5. Emit one discovered shipment per package.

### Prepare phase

`processLazadaJob()`:

1. Refresh token if needed.
2. Reload order items for the target order/package.
3. If package is not already packed/tracked, call `packOrder()`.
4. Poll order items until tracking context exists.
5. Move job to `DOC_REQUESTED`.
6. Poll AWB document until URL/base64 is available.
7. Move job to `DOC_READY`.
8. Return a prepared payload instead of finishing the job immediately.

That returned payload includes:

- `orderItemIds`
- `packageId`
- final tracking number
- final shipment provider
- item summary
- marketplace document id

### Batch finalize phase

Lazada prepared jobs are grouped by shop in `runCycle()`.

`uploadMergedAwbForShop()` then:

1. Builds one batch package list for the shop.
2. Requests a merged AWB payload from Lazada.
3. Converts HTML to PDF when necessary.
4. Writes one local merged PDF under `out/awb/<shopId>/`.
5. Uploads that merged PDF to OneDrive.

`finalizePreparedLazadaJob()` then finishes each job:

1. `DOC_DOWNLOADED`
2. `ONEDRIVE_DONE`
3. upsert `shipment_documents`
4. call Lazada `readyToShip()`
5. `MARKETPLACE_UPDATED`
6. upsert `report_rows`
7. `REPORTED`
8. `DONE`

### Lazada state path

Typical Lazada path:

`DISCOVERED -> DOC_REQUESTED -> DOC_READY -> DOC_DOWNLOADED -> ONEDRIVE_DONE -> MARKETPLACE_UPDATED -> REPORTED -> DONE`

Important nuance:

- the `packOrder()` step happens before `DOC_REQUESTED`
- the final marketplace `readyToShip()` update happens after AWB upload during finalize

## Shopee Pipeline

Shopee now follows a prepare/finalize pattern and runs prepare in parallel per shop.

### Discovery

`discoverShopeeShipments()`:

1. Refresh token if needed.
2. Call shipment list API.
3. Fetch order details for enrichment.
4. Emit one discovered shipment per order/package entry.

### Prepare phase

`prepareShopeeJob()`:

1. Refresh token if needed.
2. If not already advanced, submit shipping transition:
   - `shipOrder()` first
   - fallback to `massShipOrder()`
3. Move job to `MARKETPLACE_UPDATED`.
4. If `tracking_number` is already present on the job (for example from webhook), skip `waitForTrackingNumber` polling.
5. Request and poll shipping document.
6. Move job to `DOC_REQUESTED`, then `DOC_READY`.
7. Download AWB PDF locally.
8. Move job to `DOC_DOWNLOADED`.
9. Persist API-derived `fulfillmentMethod` to `shipment_jobs` row (only when Shopee returned a real `shippingMethod` — null / already-shipped paths do NOT pollute the DB).
10. Return prepared payload for merged upload/finalize path.

### Shipping method selection

`extractShippingMethod()` in `src/platforms/shopeeFlow.js` chooses the shipping method for each package from the `get_shipping_parameter` response.

Decision order is first-match-wins:

1. `SHOPEE_DEBUG_FORCE_SHIPPING_METHOD` env override
2. `shop.shippingMethodPreference`
3. `supportedMethods[0]`

The default is pickup-first because `supportedMethods` is ordered as `["pickup", "dropoff", "non_integrated"]`.

`pickFulfillableShippingMethod()` removes methods that are present in `info_needed` but are not actually usable from the returned data plus shop config. Examples:

- pickup needs `address_id`, and sometimes a pickup time slot
- dropoff may need `branch_id`
- some methods require configured tracking / sender fields

If pickup is listed but not fulfillable, the code falls back to dropoff automatically without error.

Operational note: Shopee only exposes pickup in `info_needed` for West Malaysia sellers on SPX Express that average at least 10 paid orders/day. Shops below that threshold will never see pickup from the API even if a preference is set.

### Finalize phase

In `runCycle()`, prepared Shopee jobs are grouped and processed in parallel by shop:

- per-shop prep uses `p-limit` with `SHOPEE_JOB_CONCURRENCY`
- prep promises are collected with `Promise.allSettled()`
- `uploadMergedShopeeAwbs()` uploads grouped merged PDFs to OneDrive
- `finalizeShopeeJobWithMergedAwb()` then:
  1. moves job to `ONEDRIVE_DONE`
  2. upserts `shipment_documents`
  3. upserts `report_rows`
  4. moves job to `REPORTED`, then `DONE`

### Shopee state path

Typical Shopee path:

`DISCOVERED -> MARKETPLACE_UPDATED -> DOC_REQUESTED -> DOC_READY -> DOC_DOWNLOADED -> ONEDRIVE_DONE -> REPORTED -> DONE`

## Auth Architecture

### Lazada

Files:

- `src/platforms/lazadaClient.js`
- `src/auth/lazadaReauthState.js`
- `src/auth/lazadaLocalCallback.js`
- `src/runner.js`
- `src/notifications.js`

Current model:

- access token refresh is automatic
- refresh-token-chain expiry is tracked
- warning window triggers assisted reauth email
- helper validates signed `state`, exchanges `code`, and updates SQLite

### Shopee

Files:

- `src/platforms/shopeeClient.js`
- `src/auth/shopeeAuthState.js`
- `src/auth/shopeeCallbackServer.js`

Current model:

- callback helper is shop-specific
- callback writes live auth into SQLite
- sandbox verification command exists to test one shop end to end

## Reporting Architecture

There are three distinct Excel outputs.

### 1. Discovery report

Built from discovered shipments, before job processing.

Purpose:

- show what the worker saw in the current discovery window
- debug filters and missing orders

### 2. Lazada seller export

Built per Lazada shop from discovered shipments.

Purpose:

- produce a seller-center-like workbook
- keep a local per-shop discovery artifact

### 3. Daily report

Built from `report_rows`.

Purpose:

- final processed output only
- reflects jobs that actually made it through reporting

### Shopee seller export — platform-specific rules

Unlike the Lazada seller export, the Shopee export has several display transformations applied at write time:

- **"Order Status" column**: maps API `PROCESSED` → `completed` (lowercase). All other statuses pass through unchanged with original casing preserved. Input matching is case-insensitive.
- **"Shipment Method" column**: reads `job.fulfillment_method` (API truth, persisted by `prepareShopeeJob()`) first. Falls back to `shop.shippingMethodPreference` only when the job column is NULL.
- **Auto-filter disabled**: the header row has no filter dropdown arrows — only on the Shopee export sheet. Lazada seller export and discovery report sheets keep their auto-filter.

Implementation: `src/platforms/shopeeSellerExport.js` for the column resolvers; `src/reporting.js` `applySheetChrome({ withAutoFilter })` for the filter toggle.

## External Integrations

### Lazada

- auth
- discovery
- pack / ready-to-ship
- AWB document retrieval

### Shopee

- auth
- discovery
- ship transition
- shipping document generation

### OneDrive / Microsoft Graph

- AWB upload
- report upload

### SMTP

Outbound email notifications (all built in `src/notifications.js`). Triggered in these cases:
- Lazada assisted reauth emails (refresh token within `LAZADA_REAUTH_WARNING_DAYS`)
- Worker cycle failure alerts (all retries exhausted in scheduled mode)
- Shopee partner key alerts: key already expired (every processing window) and expiry reminder (daily from 7 days before expiry)
- Shopee shipment `RETRY_SHIP` alerts (from the webhook push and from worker discovery)
- Lazada repack alerts (orders in `repacked` status)

Individual job failures, OneDrive errors, and Shopee access/refresh token issues do NOT trigger emails by design.

### `n8n`

- run summary receiver (optional: summaries are only sent when `N8N_NOTIFY_WEBHOOK_URL` is configured; the bundled receiver template requires header authentication)
- manual retry / skip / run-now shell wrappers

## Safety And Failure Boundaries

### Process lock

`src/lock.js` prevents overlapping worker runs with a lock file and stale-lock cleanup.

### Discovery-only mode

This is the default: `MARKETPLACE_WRITE_ENABLED` is `false` unless explicitly set to `true`.

If `MARKETPLACE_WRITE_ENABLED=false`, the worker still:

- discovers shipments
- writes discovery artifacts
- logs the run

but it skips live marketplace updates and final job processing.

### File-open / upload-busy behavior

Reporting code is defensive about:

- local Excel file locked by another process
- OneDrive upload session conflict

In those cases, the run can continue with a skipped report write instead of crashing the whole cycle.

## If You Need To Extend The System

### Add a new command

- start in `src/index.js`

### Change scheduling or cycle behavior

- start in `src/runner.js`
- then check `deploy/`

### Change persistence

- start in `src/db.js`

### Change platform business logic

- Lazada: `src/platforms/lazadaFlow.js`
- Shopee: `src/platforms/shopeeFlow.js`

### Add a new platform

Minimum pieces:

1. client wrapper
2. discovery function
3. process function
4. auth persistence strategy if tokens rotate
5. reporting fields that map into `report_rows`

The easiest way to understand the expected contract is to compare:

- `discoverLazadaPackages()` vs `discoverShopeeShipments()`
- `processLazadaJob()` vs `processShopeeJob()`
