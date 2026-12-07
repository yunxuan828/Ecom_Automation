# OneDrive Reauthorization

Use this playbook when the worker reports `invalid_grant`, `AADSTS700082`, or directs the operator to `docs/onedrive-reauth.md`.

The worker normally persists every rotated Microsoft refresh token in SQLite. `ONEDRIVE_REFRESH_TOKEN` is the initial seed and emergency self-heal fallback. Manual reauthorization is needed only when neither the stored token nor the environment token can refresh.

## 1. Check the Azure app secret

1. Open Azure Portal.
2. Go to the app registration you created for this worker (the one whose client ID is in `ONEDRIVE_CLIENT_ID`).
3. Open **Certificates & secrets**.
4. If the current client secret is expired or unavailable, create a new client secret and keep its value temporarily. Azure shows the value only once.

Do not put a real client secret, authorization code, access token, or refresh token in a committed file, ticket, chat, or screenshot.

## 2. Authorize in a fresh browser session

Open a fresh incognito/private browser window and visit this URL:

```text
https://login.microsoftonline.com/<YOUR_TENANT_ID>/oauth2/v2.0/authorize?client_id=<YOUR_CLIENT_ID>&response_type=code&redirect_uri=http%3A%2F%2Flocalhost%3A53682%2Fcallback&response_mode=query&scope=offline_access%20https%3A%2F%2Fgraph.microsoft.com%2F.default&prompt=consent
```

Replace `<YOUR_TENANT_ID>` and `<YOUR_CLIENT_ID>` with your own values (the redirect URI must be registered on the app). Sign in as the account that owns the target OneDrive and approve access.

The browser will fail to connect to `localhost:53682`; that is expected. Copy only the `code` query value from the address bar, between `code=` and `&session_state`. URL-decode it if the browser copied encoded characters.

The code is single-use, valid for roughly 10 minutes, and should be exchanged within one minute.

## 3. Exchange the authorization code

Use a private shell and disable history before entering any credential:

```bash
set +o history
umask 077

TENANT_ID='<YOUR_TENANT_ID>'
CLIENT_ID='<YOUR_CLIENT_ID>'
REDIRECT_URI='http://localhost:53682/callback'
TOKEN_URL="https://login.microsoftonline.com/${TENANT_ID}/oauth2/v2.0/token"

read -rsp 'Client secret: ' CLIENT_SECRET; printf '\n'
read -rsp 'Authorization code: ' AUTH_CODE; printf '\n'

AUTH_RESPONSE="$(mktemp /tmp/onedrive-auth-response.XXXXXX)"
curl --silent --show-error \
  --request POST "${TOKEN_URL}" \
  --header 'Content-Type: application/x-www-form-urlencoded' \
  --data-urlencode "client_id=${CLIENT_ID}" \
  --data-urlencode "client_secret=${CLIENT_SECRET}" \
  --data-urlencode "code=${AUTH_CODE}" \
  --data-urlencode "redirect_uri=${REDIRECT_URI}" \
  --data-urlencode 'grant_type=authorization_code' \
  --data-urlencode 'scope=offline_access https://graph.microsoft.com/.default' \
  --output "${AUTH_RESPONSE}"
```

Inspect the response locally. It must contain both `access_token` and `refresh_token`; do not paste the response anywhere.

## 4. Smoke-test the refresh token

Copy the new refresh token into a hidden shell variable, then make one refresh request:

```bash
read -rsp 'New refresh token: ' NEW_REFRESH_TOKEN; printf '\n'

SMOKE_RESPONSE="$(mktemp /tmp/onedrive-smoke-response.XXXXXX)"
curl --silent --show-error \
  --request POST "${TOKEN_URL}" \
  --header 'Content-Type: application/x-www-form-urlencoded' \
  --data-urlencode "client_id=${CLIENT_ID}" \
  --data-urlencode "client_secret=${CLIENT_SECRET}" \
  --data-urlencode "refresh_token=${NEW_REFRESH_TOKEN}" \
  --data-urlencode 'grant_type=refresh_token' \
  --data-urlencode 'scope=offline_access https://graph.microsoft.com/.default' \
  --output "${SMOKE_RESPONSE}"
```

The smoke response must contain an `access_token`. Microsoft may rotate the refresh token during this smoke test. If `SMOKE_RESPONSE` contains a new `refresh_token`, that value is the latest token and is the one that must go into `.env`; otherwise use `NEW_REFRESH_TOKEN`.

## 5. Update the environment and restart the worker

Edit the `.env` file in the project root:

```dotenv
ONEDRIVE_REFRESH_TOKEN=<latest refresh token from step 4, on one unwrapped line>
ONEDRIVE_CLIENT_SECRET=<new client secret, only if step 1 rotated it>
```

Then restart the worker so it re-reads `.env`. With PM2, for example:

```bash
cd /path/to/ecom-automation
pm2 delete shipping-worker && pm2 start ecosystem.config.js --only shipping-worker
```

Verify fresh log entries newer than the start time:

```bash
pm2 logs shipping-worker --lines 200 --nostream
```

Confirm:

- `Database ready`
- `OneDrive refresh token source selected` with `environment` on first seed or `database` after it has already been persisted
- `Processing schedule active` when a schedule is configured

A process manager reporting "online" is not sufficient evidence of a healthy start; check the log lines above.

## 6. Remove temporary credential traces

Delete the response files, unset variables, and clear the shell history after verification:

```bash
rm -f "${AUTH_RESPONSE}" "${SMOKE_RESPONSE}"
unset AUTH_CODE CLIENT_SECRET NEW_REFRESH_TOKEN TENANT_ID CLIENT_ID REDIRECT_URI TOKEN_URL
history -c
history -w
```

Close the incognito/private browser window.
