# Lazada & Shopee Credential Handbook

> **Audience:** operators setting up new seller accounts in the dashboard.

---

## How Credentials Work — The Big Picture

Each marketplace has two layers of credentials:

| Layer | Lazada | Shopee | Who creates it? | Shared across shops? |
|-------|--------|--------|-----------------|---------------------|
| **App credentials** (developer/partner) | App Key + App Secret | Partner ID + Partner Key | IT admin, once | Yes — same for all shops |
| **Shop credentials** (seller account) | Seller ID, Short Code, OAuth tokens | Shop ID, OAuth tokens | Per seller account | No — unique per shop |

**What this means in practice:**
- App credentials are created once and reused across every shop on that platform. You still type them into the Add Shop form for each shop — the dashboard does not copy them from existing shops.
- Shop credentials are obtained per seller account, mostly via an OAuth login flow (the seller logs in and approves access).

---

## Part 1 — Lazada

### 1.1 App Credentials (one-time setup)

These are your Lazada Open Platform developer app credentials. They are the **same** for every Lazada shop.

| Field | Where to find it | Example |
|-------|-----------------|---------|
| **App Key** | Lazada Open Platform → My Apps → your app → App Key | `123456` |
| **App Secret** | Same page → App Secret (click "Show") | `a1B2c3D4...` |

**How to create (if starting from scratch):**

1. Go to [open.lazada.com](https://open.lazada.com)
2. Log in with the Lazada developer account
3. Go to **My Apps** → **Create App**
4. Fill in: App Name, Category (Seller Tools), Description
5. After approval, your App Key and App Secret appear on the app detail page
6. Set the **Callback URL** to `https://your-domain.example.com/lazada/auth/callback`


### 1.2 Per-Shop Credentials

Each Lazada seller account needs these values:

| Field | Where to find it | Notes |
|-------|-----------------|-------|
| **Seller ID** | Lazada Seller Centre → Settings → My Profile → at the top near your shop name, or in the URL bar (the numeric ID) | A number like `1001234567` |
| **Short Code** | Lazada Seller Centre → Settings → My Profile → look for "Short Code" or "Seller Short Code" | A short string like `MY-ABC123` |
| **Access Token** | *Obtained automatically via OAuth flow* | Do not fill manually |
| **Refresh Token** | *Obtained automatically via OAuth flow* | Do not fill manually |

**How to find Seller ID — step by step:**

1. Log in to [sellercenter.lazada.com.my](https://sellercenter.lazada.com.my) using the **seller account** (not the developer account)
2. Click your shop name or avatar in the top-right corner
3. Go to **Settings** → **My Profile**
4. The Seller ID is displayed near the top of the page
5. Alternatively, look at the URL — it often contains the seller ID as a numeric parameter

**How to find Short Code:**

1. On the same **My Profile** page in Seller Centre
2. Look for the field labelled "Short Code" or "Seller Code"
3. This is a short alphanumeric identifier assigned by Lazada
4. If you cannot find it, check **Settings** → **Manage Account** → **Seller Information**

### 1.3 Connecting a Lazada Shop (OAuth Flow)

After adding the shop in the dashboard with App Key, App Secret, Seller ID, and Short Code:

1. On the dashboard **Shops** page, find the new shop row
2. Click the 🔗 **Connect / Authorize** button on the right
3. A new tab opens → redirects to Lazada login
4. Log in with the **seller account** for that specific shop (e.g., the "Shop A" seller account)
5. Approve the permissions when Lazada asks
6. Lazada redirects back to `https://your-domain.example.com/lazada/auth/callback` → "Authorization Completed" appears
7. The shop now has valid Access Token and Refresh Token — the worker will auto-refresh them going forward

> For laptop development (not production), you can alternatively use `npm run auth:lazada-local` + a cloudflared tunnel. See `docs/reauth-playbook.md` → "Laptop Development Flow" for that case.

> **Token lifecycle:**
> - Access Token expires in ~7 days → worker auto-refreshes using Refresh Token
> - Refresh Token expires in ~6 months → worker sends a reauth email when it's about to expire
> - When the Refresh Token expires, someone needs to repeat the OAuth login (step 2–4 above)

---

## Part 2 — Shopee

### 2.1 App Credentials (one-time setup)

These are your Shopee Open Platform partner app credentials. Same for every Shopee shop.

| Field | Where to find it | Example |
|-------|-----------------|---------|
| **Partner ID** | Shopee Open Platform → My Apps → your app → Partner ID | `1234567` |
| **Partner Key** | Same page → API Partner Key (the long hex string starting with `shpk...`) | `shpk1234567890abcdef...` (example format only — not a real prefix) |

**How to create (if starting from scratch):**

1. Go to [open.shopee.com](https://open.shopee.com)
2. Register as a developer if you haven't
3. Go to **My Apps** → **Create App**
4. Fill in: App Name (`My Order System`), Category (`Seller In House System`), Description
5. Submit for review — Shopee will approve (takes a few days)
6. After approval, your Partner ID and API Partner Key appear on the app detail page
7. Set the **Redirect URL** to `https://your-domain.example.com/shopee/auth/callback`
8. Add your server's public IP to the IP Whitelist


### 2.2 Per-Shop Credentials

| Field | Where to find it | Notes |
|-------|-----------------|-------|
| **Shop ID** | *Obtained automatically via OAuth callback* | Do not fill manually — the OAuth flow returns it |
| **Access Token** | *Obtained automatically via OAuth flow* | Do not fill manually |
| **Refresh Token** | *Obtained automatically via OAuth flow* | Do not fill manually |

Unlike Lazada, Shopee shops do not need any manually-entered per-shop credentials. You just need to know which seller account to log in with during the OAuth step.

### 2.3 Connecting a Shopee Shop (OAuth Flow)

After adding the shop in the dashboard with your Partner ID and Partner Key (you enter these yourself — the form does not fill them in):

1. On the dashboard **Shops** page, find the new shop row
2. Click the 🔗 **Connect / Authorize** button on the right
3. A new tab opens → redirects to Shopee login
4. Log in with the **Shopee seller account** for that specific shop
5. Approve the permissions when Shopee asks
6. Shopee redirects back to `https://your-domain.example.com/shopee/auth/callback` → "Authorization Completed" appears; Shop ID is populated in DB automatically

> For laptop development (not production), you can alternatively use `npm run auth:shopee-callback -- --shop-id sp_yourshop`. See `docs/reauth-playbook.md` → "Laptop Development Flow" for that case.

> **Token lifecycle:**
> - Access Token expires in ~4 hours → worker auto-refreshes using Refresh Token
> - Refresh Token expires in ~30 days → need to repeat the OAuth login when it expires
> - Shopee tokens expire much faster than Lazada — this is normal

---

## Part 3 — Adding a New Shop (Step-by-Step Checklist)

### Adding a new Lazada shop

- [ ] **Step 1:** Get the Seller ID and Short Code from Lazada Seller Centre (see Section 1.2)
- [ ] **Step 2:** Go to the dashboard → Shops → **+ Add Shop**
- [ ] **Step 3:** Fill in:
  - Platform: **Lazada**
  - Shop ID: e.g. `lz_shop_a` (lowercase, descriptive)
  - Shop Name: e.g. `Shop A`
  - App Key: *(required — enter your Lazada app's key; see Section 1.1)*
  - App Secret: *(required — enter your Lazada app's secret; see Section 1.1)*
  - Seller ID: *(from Step 1)*
  - Short Code: *(from Step 1)*
  - Enabled: **No** — the Add Shop form fixes this to No for a new shop and shows "Automatically enabled after authorization."
  > The form opens with App Key and App Secret blank and does not copy them from existing shops; saving without them is rejected. If this shop uses the same Lazada app as your other Lazada shops, enter the same App Key and App Secret again.
- [ ] **Step 4:** Save → run the Lazada OAuth flow (see Section 1.3)
- [ ] **Step 5:** After OAuth completes, the shop is enabled automatically — the authorization callback sets Enabled to **Yes**, so no manual edit is needed. Check the Enabled column on the **Shops** page to confirm.

### Adding a new Shopee shop

- [ ] **Step 1:** Know which Shopee seller account you want to connect (the login credentials for Shopee Seller Centre)
- [ ] **Step 2:** Go to the dashboard → Shops → **+ Add Shop**
- [ ] **Step 3:** Fill in:
  - Platform: **Shopee**
  - Shop ID (config): e.g. `sp_shop_a` (lowercase, descriptive)
  - Shop Name: e.g. `Shop A`
  - Partner ID: *(required — enter your Shopee app's Partner ID; see Section 2.1)*
  - Partner Key: *(required — enter your Shopee app's Live API Partner Key; see Section 2.1)*
  - Shop ID (Shopee): *(leave blank — filled after OAuth)*
  - Enabled: **No** — the Add Shop form fixes this to No for a new shop and shows "Automatically enabled after authorization."
  > The form opens with Partner ID and Partner Key blank and does not copy them from existing shops; saving without them is rejected. If this shop uses the same Shopee app as your other Shopee shops, enter the same Partner ID and Partner Key again.
- [ ] **Step 4:** Save → run the Shopee OAuth flow (see Section 2.3)
- [ ] **Step 5:** After OAuth completes, the shop is enabled automatically — the authorization callback sets Enabled to **Yes**, so no manual edit is needed. Check the Enabled column on the **Shops** page to confirm.
- [ ] **Step 6:** Tell whoever operates the seller account to **stop manually arranging shipping** for this shop in Shopee Seller Centre — otherwise orders get processed twice

New Shopee shops follow the pickup-first default automatically, so no extra config is needed if pickup is acceptable. If the shop averages fewer than 10 paid orders/day, Shopee API will not return pickup at all, so the preference is effectively irrelevant until the shop becomes eligible.

**Preferring dropoff for one Shopee shop.** This is a preference, not a hard override: it only decides the choice when Shopee offers more than one method the worker can fulfil for that order. If dropoff is not offered or not fulfillable, the worker still uses another available method (for example pickup). The dashboard Add/Edit Shop form has no field for this; set it in the config file:

1. Add `"shippingMethodPreference": "dropoff"` to that shop's object in `config/shops.json`.
2. Restart the worker. On startup it loads `config/shops.json`, overlays the saved auth tokens, Shopee shop ID and enabled state from the database, and writes the merged shop (including this field) to the shop's `config_json` in the database.
3. From then on, dashboard edits of other fields keep the preference, because a save starts from the existing stored config.

Do not edit `config/shops.json` while someone is about to save a shop in the dashboard: a dashboard save exports the database copy back to the file and can overwrite your edit with the older stored config. Make the edit, then restart the worker before any dashboard shop save.

Editing only the shop's `config_json` in the SQLite database does not work: the worker starts from `config/shops.json` and takes only the auth tokens, Shopee shop ID and enabled state from the database, so a preference that is not also in `config/shops.json` is overwritten on the next startup.

---

## Part 4 — Quick Reference: Where Is Each Credential?

### Lazada

| Credential | Source | URL |
|-----------|--------|-----|
| App Key | Lazada Open Platform → My Apps | [open.lazada.com](https://open.lazada.com) |
| App Secret | Lazada Open Platform → My Apps | [open.lazada.com](https://open.lazada.com) |
| Seller ID | Lazada Seller Centre → Settings → My Profile | [sellercenter.lazada.com.my](https://sellercenter.lazada.com.my) |
| Short Code | Lazada Seller Centre → Settings → My Profile | [sellercenter.lazada.com.my](https://sellercenter.lazada.com.my) |
| Access/Refresh Token | OAuth flow (automatic) | N/A |

### Shopee

| Credential | Source | URL |
|-----------|--------|-----|
| Partner ID | Shopee Open Platform → My Apps | [open.shopee.com](https://open.shopee.com) |
| Partner Key | Shopee Open Platform → My Apps | [open.shopee.com](https://open.shopee.com) |
| Shop ID | OAuth flow (automatic) | N/A |
| Access/Refresh Token | OAuth flow (automatic) | N/A |

---

## Part 5 — Troubleshooting

### "Access Token expired" or "Not set" in dashboard
→ Run the OAuth flow for that shop again (Section 1.3 for Lazada, Section 2.3 for Shopee).

### "Refresh Token expired" (Lazada)
→ The worker sends a reauth email automatically when the token is within 7 days of expiry. Click the link in the email, or go to dashboard **Shops** page and click the 🔗 Connect button for that shop. Both paths work. See `docs/reauth-playbook.md` for details.

### "Refresh Token expired" (Shopee)
→ There is no automatic email alert for Shopee yet (on roadmap). Go to dashboard **Shops** page and click the 🔗 Connect button for that shop. Shopee refresh tokens only last ~30 days, so this is a regular operational task.

### Added a shop but it doesn't appear in the dashboard table
→ The worker needs to run at least once to sync `shops.json` into the database. Either wait for the next scheduled run or restart the worker process.

### "Missing Lazada app credentials" error
→ The App Key or App Secret is empty or still contains the `__YOUR_...` placeholder. Edit the shop in the dashboard and fill in the real values.

### Shopee IP Whitelist error
→ Your server's public IP must be in the Shopee Open Platform IP Whitelist. If the IP changed, update it at [open.shopee.com](https://open.shopee.com) → App Settings → IP Whitelist.
