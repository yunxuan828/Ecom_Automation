# n8n Wiring (Shell-only role)

Keep n8n only for:
- run summary notifications
- manual retry/skip triggers
- monitoring dashboards

## 1) Run Summary Notifications

Set in worker `.env`:

```txt
N8N_NOTIFY_WEBHOOK_URL=https://<your-n8n-host>/webhook/shipping-worker-summary
N8N_NOTIFY_WEBHOOK_TOKEN=<long-random-shared-token>
```

The worker sends one JSON summary per run, only when `N8N_NOTIFY_WEBHOOK_URL` is
set. When `N8N_NOTIFY_WEBHOOK_TOKEN` is set, each request carries
`Authorization: Bearer <token>`.

### The receiver requires authentication

`Shipping Worker - Summary Receiver.json` ships with the webhook node set to
**Authentication: Header Auth**. Without it anyone who learns the webhook URL
could post fake run summaries. The credential reference inside the JSON
(`REPLACE_WITH_YOUR_CREDENTIAL_ID`) is a placeholder, not a real credential, so
after importing the workflow:

1. Generate a token, for example
   `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`,
   and put it in the worker `.env` as `N8N_NOTIFY_WEBHOOK_TOKEN`.
2. In n8n create a credential of type **Header Auth** with
   - Name: `Authorization`
   - Value: `Bearer <the same token>`
3. Open the "Summary Webhook" node, keep Authentication on "Header Auth" and
   select that credential. Save, then activate the workflow.
4. Restart the worker and check the next run: a request with a missing or wrong
   token is rejected by n8n with HTTP 403 and never reaches the workflow, and
   the worker logs `Failed to send n8n summary notification`.

Do not switch the node back to "None", and do not leave
`N8N_NOTIFY_WEBHOOK_TOKEN` empty while the receiver is active (every summary
would be rejected). Keep the token out of the workflow JSON; it belongs only in
the n8n credential store and the worker `.env`. Worker logs record only the
webhook hostname, never the full URL.

## 2) Manual Retry Button

> **Security warning — command injection.** The Execute Command / SSH node runs
> a shell. Never put `{{$json.jobKey}}`, a skip reason or any other workflow
> value straight into the command string: a value such as `x; rm -rf ~` would be
> executed. Always validate first against a strict allowlist and reject anything
> else, as the bundled `Shipping Worker - Manual Controls.json` does in its
> "Build Shell Command" node:
>
> - `jobKey` must match `^[A-Za-z0-9_.:-]{1,200}$` and must not start with `-`
> - skip reason must match `^[A-Za-z0-9 _.,:-]{1,200}$`
> - validated values are then passed single-quoted
>
> Keep these workflows on a manual trigger. Do not wire them to a public
> webhook or to any input an untrusted party can influence, and restrict who can
> edit or run workflows on the n8n instance.

In n8n, create a manual trigger, a Code node that validates the input, and an
Execute Command (or SSH) node. Validation (Code node):

```js
const JOB_KEY_PATTERN = /^[A-Za-z0-9_.:-]{1,200}$/;
const jobKey = $input.first().json.jobKey;
if (typeof jobKey !== 'string' || !JOB_KEY_PATTERN.test(jobKey) || jobKey.startsWith('-')) {
  throw new Error('Rejected jobKey');
}
return [{ json: { command: `cd /opt/shipping-worker && npm run retry-job -- '${jobKey}'` } }];
```

The Execute Command node then runs only the validated `{{$json.command}}`.

## 3) Manual Skip Button

Same pattern: validate `jobKey` as above, and either hard-code the reason or
validate it against `^[A-Za-z0-9 _.,:-]{1,200}$` before building:

```bash
cd /opt/shipping-worker && npm run skip-job -- '<validated-jobKey>' 'manual skip from n8n'
```

## 4) Optional “Run Now” Button

```bash
cd /opt/shipping-worker && npm run run:once
```

Do not place marketplace pack/RTS/AWB state logic back into n8n.
