# Marketplace Reauth Playbook

This doc covers what to do when a Lazada or Shopee shop's refresh token is about to expire or has already expired.

**Short version**: In production, just click the Connect button in the dashboard Shops page. The rest of this document explains when that happens, how email alerts work, and the fallback options if the UI path is unavailable.

---

## TL;DR

- **Access tokens** refresh automatically while the refresh token is still valid. No operator action needed.
- **Refresh tokens** eventually expire — Lazada ~6 months, Shopee ~30 days — and need a fresh seller OAuth approval.
- **Lazada**: the worker emails a reauth link before expiry (~7 days warning by default). Operator can also trigger reauth anytime from the dashboard UI.
- **Shopee**: no auto email yet (on roadmap) — operator must notice token expiry in dashboard and click Connect.
- Both platforms converge on the **same production callback**: `https://your-domain.example.com/{lazada|shopee}/auth/callback` → handled by dashboard Express → writes refreshed tokens into SQLite.

---

## Two Paths, One Destination (Dual-Safety Design)

Reauth can be triggered two different ways, both ending at the same place:
┌─────────────────────────────────┐      ┌──────────────────────────────────┐
│ Path A — Email Alert            │      │ Path B — Dashboard UI            │
│                                 │      │                                  │
│ Worker cycle checks token       │      │ Operator opens Shops page,       │
│ expiry → builds authorize URL   │      │ clicks 🔗 Connect button         │
│ → sends via SMTP                │      │ → dashboard builds authorize URL │
│                                 │      │ → opens new tab                  │
│ Operator clicks link in email   │      │                                  │
└───────────────┬─────────────────┘      └──────────────┬───────────────────┘
│                                       │
└───────────────┬───────────────────────┘
▼
Operator logs in to Lazada/Shopee
and approves OAuth access
│
▼
Lazada/Shopee redirects back to:
https://your-domain.example.com/
{lazada|shopee}/auth/callback
│
▼
Dashboard Express route
(src/dashboard/routes/authCallback.js)
verifies signed state, exchanges code
for new tokens, writes into SQLite
│
▼
"Authorization Completed" page
shown in browser tab
│
▼
Next worker cycle reads refreshed
tokens from SQLite automatically

### Why both paths

- **Email path** — operator might not be logged into dashboard when a token is near expiry. The email gives proactive notice even if nobody is watching.
- **UI path** — operator already in dashboard doesn't have to dig through email to re-authorize.
- **Dashboard outage** — if the dashboard UI is broken but the Express callback route is still served, email path still works.
- **SMTP misconfigured** — if email delivery fails, UI path still works.

The two paths are genuinely independent up to the Lazada/Shopee login step, but share the same backend callback handler and SQLite write logic. **There is no separate "dev" vs "prod" callback** — production traffic for both paths lands at the same Express route.

---

## Lazada Reauth

### Automatic email alert

`src/runner.js` runs `maybeTriggerLazadaReauth()` at the start of every cycle:

- Checks each enabled Lazada shop's `refreshExpiryEpochSec`
- If within `LAZADA_REAUTH_WARNING_DAYS` (default 7) of expiry:
  - Sets `reauthStatus = "pending"` on the shop
  - Builds a Lazada authorize URL with signed `state`
  - Sends email via SMTP to `SMTP_REAUTH_TO` recipients
- Respects `LAZADA_REAUTH_EMAIL_COOLDOWN_HOURS` (default 24) — one email per cooldown window per shop

### How operator reauths (preferred: UI)

1. Go to `https://your-domain.example.com/` → log into dashboard
2. Navigate to **Shops** page
3. Find the shop whose refresh token is expiring (visible in "Refresh Token" column)
4. Click the 🔗 **Connect / Authorize** button next to it
5. New tab opens → redirects to Lazada login
6. Log in with the seller account for this shop
7. Approve the OAuth permissions
8. Lazada redirects back to `https://your-domain.example.com/lazada/auth/callback` → "Authorization Completed" page appears
9. Next worker cycle uses the refreshed tokens

### How operator reauths (from email)

1. Receive email titled `[Shipping Worker] Lazada reauth required ({shopId})`
2. Click the URL in the email body
3. Steps 6–9 same as above

### Required env vars for Lazada (production)

SMTP_HOST                           (SMTP server)
SMTP_PORT
SMTP_SECURE
SMTP_USER
SMTP_PASS
SMTP_FROM                           (sender address)
SMTP_REAUTH_TO                      (comma-separated recipient list)
SMTP_REAUTH_SUBJECT_PREFIX          (default "[Shipping Worker]")
LAZADA_AUTH_HOST                    (default https://auth.lazada.com)
LAZADA_AUTH_CALLBACK_BASE_URL       (must be https://your-domain.example.com)
LAZADA_AUTH_STATE_SECRET            (HMAC key for signed state; critical)
LAZADA_AUTH_STATE_MAX_AGE_MS        (default 30 min)
LAZADA_REAUTH_WARNING_DAYS          (default 7)
LAZADA_REAUTH_EMAIL_COOLDOWN_HOURS  (default 24)

> **Important**: `LAZADA_AUTH_CALLBACK_BASE_URL` must exactly match the redirect URI registered in Lazada Open Platform. Any mismatch causes Lazada to reject the callback.

---

## Shopee Reauth

### No automatic email alert yet (on roadmap)

Shopee refresh tokens live ~30 days. The worker does not currently send proactive emails for Shopee — operators notice token expiry in the dashboard Shops page (the "Refresh Token" column turns red).

Adding automatic Shopee email alerts is on the roadmap but not yet implemented.

### How operator reauths (UI)

Exactly the same pattern as Lazada — click the 🔗 Connect button. The dashboard handles Shopee via the same flow:

1. Dashboard → Shops → find Shopee shop
2. Click 🔗 Connect
3. New tab → Shopee login → approve → redirects back to `https://your-domain.example.com/shopee/auth/callback`
4. Callback handler writes new tokens
5. Next cycle uses new tokens

### Required env vars for Shopee (production)

SHOPEE_AUTH_HOST                    (must be https://partner.shopeemobile.com for live)
SHOPEE_AUTH_CALLBACK_BASE_URL       (must be https://your-domain.example.com)
SHOPEE_AUTH_STATE_SECRET            (HMAC key for signed state)
SHOPEE_AUTH_STATE_MAX_AGE_MS        (default 30 min)

> Shopee Open Platform also requires the server's public IP to be on the **IP Whitelist** (see `docs/shop-onboarding.md` Part 2.1).

---

## Code References

| Concern | File |
|---|---|
| Check refresh expiry + send email | `src/runner.js` → `maybeTriggerLazadaReauth()` |
| Build Lazada authorize URL | `src/platforms/lazadaClient.js` → `buildAuthorizeUrl()` |
| Build Shopee authorize URL | `src/platforms/shopeeClient.js` → `buildAuthorizeUrl()` |
| Sign / verify OAuth state | `src/auth/lazadaReauthState.js`, `src/auth/shopeeAuthState.js` |
| Send reauth email | `src/notifications.js` → `sendLazadaReauthEmail()` |
| Send cycle failure email | `src/notifications.js` → `sendCycleFailureEmail()` |
| **Production callback handler (Lazada + Shopee)** | `src/dashboard/routes/authCallback.js` |
| Dashboard UI auth-url endpoint | Backend API `/api/shops/config/{shopId}/auth-url` |
| Dashboard UI Connect button | `src/dashboard/public/app.js` → `.btn-connect-shop` handler |
| Persist refreshed tokens | `src/db.js` → `updateShopAuthForReauth()`, `upsertShops()` |

---

## Laptop Development Flow (NOT production)

The following CLI helpers are for **local development only** (testing the OAuth flow on a laptop without touching the production host). **Do not use these in production** — the dashboard UI handles production reauth.

### Lazada (laptop dev)

```bash
npm run auth:lazada-local              # starts local callback listener on 127.0.0.1:17888
cloudflared tunnel --url http://127.0.0.1:17888   # exposes it via public HTTPS
```

Then open the authorize URL, log in, approve. The local helper receives the callback and writes the new tokens to a local SQLite file.

### Shopee (laptop dev)

```bash
npm run auth:shopee-callback -- --shop-id sp_yourshop
```

Starts a one-shot local callback listener for a specific Shopee shop.

### Additional env vars only for laptop dev

LAZADA_AUTH_CALLBACK_SCHEME=http
LAZADA_AUTH_CALLBACK_HOST=127.0.0.1
LAZADA_AUTH_CALLBACK_PORT=17888
LAZADA_AUTH_CALLBACK_PATH=/lazada/auth/callback
SHOPEE_AUTH_CALLBACK_SCHEME=http
SHOPEE_AUTH_CALLBACK_HOST=127.0.0.1
SHOPEE_AUTH_CALLBACK_PORT=17988
SHOPEE_AUTH_CALLBACK_PATH=/shopee/auth/callback

In production these aren't needed because the callback is served by the dashboard Express server on port 3080 behind your reverse proxy at the standard `https://your-domain.example.com/...` URL.

### Helper files for laptop dev

- `src/auth/lazadaLocalCallback.js` — one-shot local Lazada callback server (dev only)
- `src/auth/shopeeCallbackServer.js` — one-shot local Shopee callback server (dev only)

These files are NOT used by production reauth. Do not confuse them with `src/dashboard/routes/authCallback.js` which handles production.

---

## Manual Recovery Fallback

If both the UI path and the email path fail (complete dashboard outage + SMTP broken), last-resort manual reauth:

1. Reauthorize the shop by going directly to Lazada/Shopee Open Platform → generate new tokens for the seller app
2. Update the persisted SQLite shop config using one of:
   - On the server, use the `sqlite3` CLI to update `shops.config_json` directly for the shop row
   - Or edit `config/shops.json` with new tokens and delete the matching row from `shops` table — next worker cycle will re-seed from file
3. Verify next cycle loads new tokens by checking the worker logs for successful Lazada/Shopee API calls

**This path is discouraged** — the dashboard UI is supposed to be the recovery tool. If you find yourself manually editing SQLite, file an issue to investigate why the UI path didn't work.

---

## Not Solved

- **Silent token minting without seller approval** — not possible. Lazada/Shopee both require seller OAuth approval to mint new refresh token chains. No amount of backend engineering bypasses this.
- **Automatic Shopee email alerts** — on roadmap, not yet implemented.
- **Multi-shop batch reauth** — each shop must be reauthorized one by one.

---

## Correct Mental Model

- `accessToken` auto-refresh: **automatic, server-side, invisible**
- `refreshToken` replacement: **requires human seller approval** (one-time per ~30 days or ~6 months)
- UI Connect button = UI path for human approval
- Email link = email path for human approval
- Both paths = same backend callback handler = same token update logic
