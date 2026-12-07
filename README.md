# Ecom_Automation

Order-fulfillment automation for marketplace sellers. A Node.js worker polls the **Lazada** and **Shopee** seller APIs, moves new orders to ready-to-ship, fetches the airway bills (AWB shipping labels), packages them into PDFs and Excel reports, uploads everything to **OneDrive**, and exposes a small web dashboard for operators.

Originally built by **YunXuan Lee** ([@yunxuan828](https://github.com/yunxuan828)). This repository is a sanitized public release: all credentials, shop identifiers and business data have been replaced with placeholders, and the test fixtures are synthetic.

---

## What it does

For each enabled shop, one worker cycle:

1. **Discovers** orders that are ready to be shipped (Lazada `pending`, Shopee `READY_TO_SHIP`).
2. **Arranges shipment** through the marketplace API (Lazada pack + ready-to-ship, Shopee `ship_order`).
3. **Fetches the AWB** for every parcel and merges them into one PDF per shop / courier group.
4. **Uploads** the merged AWB PDFs and Excel reports to OneDrive via Microsoft Graph.
5. **Records** every step in a SQLite job state machine, so a crashed or retried cycle resumes where it stopped instead of shipping twice.

## Features

- Two marketplaces behind one job state machine (`DISCOVERED → … → DONE`, with retryable / manual failure states and a `SKIPPED*` family).
- Scheduled processing windows (`PROCESSING_SCHEDULE`, e.g. `mon-fri:09:00,mon-fri:14:00`) or a plain polling loop, protected by a process lock.
- Per-shop failure isolation: one shop with an expired token does not block the others.
- Shopee push webhooks (order status, tracking number, shipping document ready) with HMAC verification, to skip slow polling.
- Parallel Shopee job preparation with a concurrency limit; batch AWB handling for Lazada.
- Excel outputs with ExcelJS: discovery report, daily "shipped" report, and per-shop seller exports that mirror the marketplace Seller Centre layout.
- OneDrive upload with refresh-token rotation persisted in the database.
- OAuth (re)authorization for both marketplaces from the dashboard, with signed `state` and email reminders before tokens or partner keys expire.
- SMTP alerts for cycle failures and orders needing manual attention; optional run-summary webhook for n8n.
- Express dashboard: jobs, runs, documents, shop configuration, schedule and pause controls, health warnings.

## Architecture overview

```text
 scheduler / CLI ──► src/index.js ──► src/runner.js (runCycle)
                                         │
              ┌──────────────────────────┼───────────────────────────┐
              ▼                          ▼                           ▼
   platforms/lazadaFlow.js     platforms/shopeeFlow.js        src/reporting.js
   platforms/lazadaClient.js   platforms/shopeeClient.js      (Excel workbooks)
              │                          │                           │
              └────────────┬─────────────┴──────────────┬────────────┘
                           ▼                            ▼
                    src/db.js (SQLite)        src/onedriveClient.js (Graph)

 src/dashboard/server.js (separate process)
   ├─ REST API + static SPA for operators
   ├─ /shopee/webhook  → writes jobs + wakes the worker
   └─ /{lazada|shopee}/auth/callback → stores refreshed tokens
```

The worker and the dashboard are two processes sharing one SQLite database (WAL mode). See [`ARCHITECTURE.md`](./ARCHITECTURE.md) for the module map, the run-cycle order and both marketplace pipelines.

## Tech stack

- Node.js (CommonJS), built-in `node:test` runner
- SQLite via `better-sqlite3`
- Express + `express-session` for the dashboard
- ExcelJS, pdf-lib, nodemailer, p-limit
- Microsoft Graph (OneDrive), Lazada Open Platform, Shopee Open Platform
- Optional: Playwright (rendering HTML labels to PDF), PM2 / systemd / cron for process management, n8n for notifications

## Prerequisites

- Node.js **>= 20.10**
- A C++ toolchain for `npm install`: `better-sqlite3` is a native module and is compiled when no prebuilt binary matches your platform (build-essential / Xcode Command Line Tools / MSVC Build Tools, plus Python 3).
- Your own marketplace developer apps (Lazada Open Platform, Shopee Open Platform) and, for uploads, a Microsoft Entra app registration with access to the target OneDrive.

## Setup

```bash
git clone https://github.com/yunxuan828/Ecom_Automation.git
cd Ecom_Automation
npm install

cp .env.example .env
cp config/shops.example.json config/shops.json
```

Then fill in the placeholders:

- `.env` — paths, schedule, OneDrive credentials, SMTP, OAuth callback settings, dashboard login and session secret.
- `config/shops.json` — one entry per shop with your app key / partner ID and secrets. Access and refresh tokens are obtained through the OAuth flow and are kept in SQLite. The dashboard's OAuth callbacks (and its shop add / delete actions) also **mirror the full shop config, including live tokens, back to `config/shops.json`**, keeping the previous copy as `config/shops.json.bak` and writing through `config/shops.json.tmp`. All three files hold credentials, are git-ignored and must never be committed.

`MARKETPLACE_WRITE_ENABLED` defaults to `false`: the worker runs discovery only (it reports what it would process and never packs, ships or otherwise changes an order). Set `MARKETPLACE_WRITE_ENABLED=true` explicitly once you are ready for it to modify real orders.

The dashboard has no built-in credentials. `DASHBOARD_PASS` and `DASHBOARD_SESSION_SECRET` (32+ random characters) must be set or `npm run dashboard` exits immediately with an error. It listens on `127.0.0.1` unless `DASHBOARD_HOST` says otherwise. With a non-loopback `DASHBOARD_HOST` it also refuses to start unless `DASHBOARD_COOKIE_SECURE=true` (serve it over HTTPS) or you explicitly opt out with `DASHBOARD_ALLOW_INSECURE_COOKIE=true`. Failed logins are throttled: after 5 failures from one IP within 15 minutes, `/login` answers HTTP 429 until the window passes.

More detail: [`docs/shop-onboarding.md`](./docs/shop-onboarding.md), [`docs/reauth-playbook.md`](./docs/reauth-playbook.md), [`docs/onedrive-reauth.md`](./docs/onedrive-reauth.md).

## Running

| Command | Purpose |
|---|---|
| `npm run run:once` | Run a single cycle and exit |
| `npm run run:loop` | Stay resident and run on the processing schedule |
| `npm run dashboard` | Start the dashboard / webhook / OAuth callback server (`DASHBOARD_HOST`:`DASHBOARD_PORT`, default `127.0.0.1:3080`) |
| `npm run retry-job -- <jobKey>` | Put a failed job back in the queue |
| `npm run skip-job -- <jobKey> "<reason>"` | Mark a job as manually skipped |
| `npm run auth:lazada-local` | Local one-shot Lazada OAuth callback helper (development) |
| `npm run auth:shopee-callback -- --shop-id <id>` | Local one-shot Shopee OAuth callback helper (development) |
| `npm run verify:shopee-sandbox -- --shop-id <shop-config-id>` | End-to-end check against the Shopee sandbox |
| `npm run verify:lazada-readonly -- --shop-id <id>` | Read-only Lazada rehearsal: shows what would be packed, changes nothing |
| `npm run drills` | Local stability drills |

`ecosystem.config.js` defines both processes for PM2 (`pm2 start ecosystem.config.js`). `deploy/` contains systemd, cron, Windows Task Scheduler and n8n templates.

## Testing

```bash
npm test
```

The suite uses Node's built-in test runner. Database tests create temporary SQLite files and the flow tests mock the marketplace clients, so no network access or real credentials are needed.

## Project structure

```text
.
├── src/
│   ├── index.js            # CLI entry point and loop / schedule handling
│   ├── runner.js           # runCycle() orchestration
│   ├── db.js               # SQLite schema, migrations, persistence helpers
│   ├── config.js           # .env + shops.json loading
│   ├── reporting.js        # Excel report builders
│   ├── onedriveClient.js   # Microsoft Graph upload client
│   ├── notifications.js    # SMTP alerts and n8n summary webhook
│   ├── lock.js             # process lock
│   ├── auth/               # OAuth state signing, local callback helpers
│   ├── platforms/          # Lazada / Shopee clients, flows, seller exports
│   ├── dashboard/          # Express server, API routes, webhook, static SPA
│   ├── browser/            # optional browser helpers
│   └── utils/              # schedule, time, retry, http, fs
├── scripts/                # diagnostic scripts
├── config/shops.example.json
├── deploy/                 # systemd, cron, Windows, n8n templates
├── docs/                   # onboarding, reauthorization, export field reference
├── test/                   # node:test suite and synthetic fixtures
├── ecosystem.config.js     # PM2 process definitions
├── ARCHITECTURE.md
└── .env.example
```

## Security notes

- **Never commit `.env`, `config/shops.json`, tokens, partner keys or app secrets.** They are covered by `.gitignore`; keep it that way.
- The dashboard process is not read-only: OAuth callbacks write tokens to SQLite and mirror the token-bearing shop config to `config/shops.json`, `config/shops.json.bak` and `config/shops.json.tmp`. Treat all three as secrets and never commit them. The dashboard writes them with owner-only permissions (`0600`) and tightens existing copies on the next write.
- Runtime data (`data/`, `out/`, `logs/`, generated `.xlsx` / `.pdf` files) contains buyer personal data. It is git-ignored and must not be published.
- The dashboard has no default password or session secret: it refuses to start until `DASHBOARD_PASS` and `DASHBOARD_SESSION_SECRET` (32+ random characters) are set, and it rejects the old placeholder values. It binds to `127.0.0.1` by default; only set `DASHBOARD_HOST=0.0.0.0` behind a firewall or HTTPS reverse proxy. A non-loopback bind requires `DASHBOARD_COOKIE_SECURE=true`; the only way around that is the explicit `DASHBOARD_ALLOW_INSECURE_COOKIE=true` opt-out, which sends the session cookie over plain HTTP.
- Dashboard logins are throttled in memory: 5 failed attempts per client IP within 15 minutes are answered with HTTP 429. The counter is per process and resets on restart, so it slows guessing but does not replace a strong `DASHBOARD_PASS`.
- Use long random values for `LAZADA_AUTH_STATE_SECRET` and `SHOPEE_AUTH_STATE_SECRET`; they sign the OAuth `state` parameter.
- The Shopee webhook is verified with the push partner key (`SHOPEE_WEBHOOK_PARTNER_KEY`), which is different from the API partner key. It fails closed: if `SHOPEE_WEBHOOK_PARTNER_KEY` or `SHOPEE_WEBHOOK_CALLBACK_URL` is missing, every push is rejected with HTTP 503 and nothing is processed; pushes with a bad signature are ignored.
- This software changes real orders when `MARKETPLACE_WRITE_ENABLED=true`. The default is `false` (discovery only); try a sandbox or a discovery-only run before enabling writes.
- The n8n manual-control template builds shell commands. Keep its input allowlist validation in place and never feed it untrusted input (see `deploy/n8n/README.md`).
- The n8n summary receiver template requires header authentication. Set `N8N_NOTIFY_WEBHOOK_TOKEN` and create the matching n8n credential before activating it; worker logs record only the webhook hostname, never the full URL.

## License

[MIT](./LICENSE) © 2026 YunXuan Lee

---

## 中文简介

**Ecom_Automation** 是一个面向电商卖家的订单履约自动化工具，由 **YunXuan Lee**（GitHub：[yunxuan828](https://github.com/yunxuan828)）最初开发。

- **功能**：定时轮询 Lazada 与 Shopee 卖家 API，自动安排发货、获取面单（AWB），合并为 PDF，并生成 Excel 报表，通过 Microsoft Graph 上传到 OneDrive。
- **可靠性**：使用 SQLite 状态机记录每个订单任务，支持失败重试、断点续跑与店铺级故障隔离，避免重复发货。
- **管理面板**：基于 Express 的仪表盘，可查看任务与运行记录、管理店铺配置与授权、调整处理时间表；同时接收 Shopee Webhook 与 OAuth 回调。
- **通知**：SMTP 邮件提醒（运行失败、授权即将过期等），并可选接入 n8n。
- **技术栈**：Node.js（CommonJS，>= 20.10）、better-sqlite3、Express、ExcelJS、pdf-lib、nodemailer。

快速开始：

```bash
npm install            # better-sqlite3 为原生模块，需要 C++ 编译工具链
cp .env.example .env
cp config/shops.example.json config/shops.json
npm test
npm run run:once
```

请勿提交 `.env`、`config/shops.json` 或任何令牌与密钥。本仓库为脱敏后的公开版本，所有凭证、店铺标识与业务数据均为占位符或虚构数据。
