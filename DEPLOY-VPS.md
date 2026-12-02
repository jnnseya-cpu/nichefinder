# Deploy Niche Finder on a Hostinger VPS (no new vendors)

The whole OS runs as **one Node process** on your VPS: it serves the frontend,
the shared modules, and the `/v1` API. Caddy sits in front for automatic HTTPS
(Let's Encrypt). Your Hostinger domain points at the VPS. Firebase/Vercel are
not needed for launch.

Prerequisites on the VPS: Ubuntu/Debian, root or sudo, ports 80 + 443 open, and
your domain's DNS **A record** pointing at the VPS IP (set in Hostinger → DNS).

---

## 1. Install Node 22 + Caddy (one time)

> Node 20 is end-of-life and did **not** get the 2026-10-21 security fixes
> (one is a high-severity RCE). Install Node 22 (≥ 22.23.4). Already on Node 20?
> Jump to **§ Upgrading Node** below — it's a one-command NodeSource bump.

```bash
# Node 22 LTS (NodeSource)
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs git

# Caddy (auto-HTTPS reverse proxy)
sudo apt-get install -y debian-keyring debian-archive-keyring apt-transport-https curl
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list
sudo apt-get update && sudo apt-get install -y caddy
```

## 2. Get the code and install dependencies

```bash
sudo git clone https://github.com/jnnseya-cpu/nichefinder.git /opt/nichefinder
cd /opt/nichefinder
sudo git checkout claude/niche-finder-overview-mj1rmw
cd backend/gateway
sudo npm ci --omit=dev
```
The full repo must be present (frontend/ and shared/ sit next to backend/gateway/ —
the gateway serves them by relative path).

## 3. Create the secrets file (never in the repo)

```bash
sudo nano /etc/nichefinder.env
```
Paste, filling in your own values:
```
PORT=8080
NODE_ENV=production
PUBLIC_ORIGIN=https://app.yourdomain.com
ANTHROPIC_API_KEY=sk-ant-...
# optional failover
GEMINI_API_KEY=
OPENAI_API_KEY=
# payments — start with sk_test_ / whsec_ from Stripe test mode
STRIPE_SECRET_KEY=sk_test_...
STRIPE_WEBHOOK_SECRET=whsec_...
# money data encryption at rest — MUST be exactly 64 hex chars:
#   run:  openssl rand -hex 32
WALLET_STORE_KEY=REPLACE_WITH_64_HEX
# admin/support credit path — any long random string:
#   run:  openssl rand -hex 24
# MANDATORY: if unset, every admin/credit/grant/diag route is CLOSED (returns 403)
# and the gateway logs a startup warning. Send it only in the x-admin-key HEADER,
# never as a ?key= URL param (URLs leak into proxy logs, history and Referer).
ADMIN_API_KEY=REPLACE_WITH_RANDOM
# admin ACCOUNT (seeds the operator login for /admin-console.html on first boot).
# The account is created with this email+password if it doesn't exist; an
# account signing up with ADMIN_EMAIL is also granted the admin role.
ADMIN_EMAIL=you@yourdomain.com
ADMIN_PASSWORD=REPLACE_WITH_A_STRONG_PASSWORD
# email (operator's own mail host — e.g. Hostinger; no new vendor). Powers
# password-reset emails and contact-form notifications. Implicit TLS on 465.
SMTP_HOST=smtp.hostinger.com
SMTP_PORT=465
SMTP_USER=contact@nichefinderhq.com
SMTP_PASS=REPLACE_WITH_MAILBOX_PASSWORD
SMTP_FROM=Niche Finder <contact@nichefinderhq.com>
# where contact-form submissions are emailed (defaults to SMTP_USER)
CONTACT_INBOX=contact@nichefinderhq.com
# 3JN Fund connection — let founders whose raise reached its goal connect it.
#   NICHEFINDER_API_KEY is the SHARED SECRET: generate ONCE and set the SAME value
#   here AND on 3JN Fund (their NICHEFINDER_API_KEY). Server-only — never in the
#   browser, a URL, or logs.   generate:  openssl rand -base64 48
NICHEFINDER_API_KEY=REPLACE_WITH_SHARED_SECRET
# 3JN Fund base URL (default is production; override only for staging/testing)
THREEJN_API_URL=https://www.3jncrowdfunding.com
# Public origin used to build the OAuth-style return_to (must be https on
# nichefinderhq.com or a subdomain, or 3JN Fund refuses it). Defaults to
# https://nichefinderhq.com if unset.
PUBLIC_BASE_URL=https://nichefinderhq.com
# marketing / measurement (all optional — features stay inert until set)
#   Meta Conversions API (server-side pixel): Events Manager → Conversions API
META_CAPI_TOKEN=
#   route CAPI to Test Events while validating, then remove:
META_TEST_EVENT_CODE=
#   Google Search Console (real impressions/clicks/position on the SEO console):
#   add the service-account email as a user in Search Console → Settings → Users.
GSC_SITE_URL=sc-domain:nichefinderhq.com
GSC_SA_EMAIL=
GSC_SA_PRIVATE_KEY=
# persistent stores (survive restarts)
WALLET_STORE=/opt/nichefinder/backend/gateway/data/wallets.json
AUTH_STORE=/opt/nichefinder/backend/gateway/data/auth.json
LEADS_STORE=/opt/nichefinder/backend/gateway/data/leads.jsonl
```
The admin login has no mailbox, so `ADMIN_PASSWORD` in this file is the admin
password and its recovery path: change it and restart to reset the admin login.
```bash
sudo chmod 600 /etc/nichefinder.env   # readable only by root
sudo mkdir -p /opt/nichefinder/backend/gateway/data
```

### Setting the other API keys from the admin console (no SSH needed)

Only four things **must** live in this env file, because they bootstrap
everything else and so cannot be stored in the app: `WALLET_STORE_KEY` (the
master encryption key), `ADMIN_EMAIL` + `ADMIN_PASSWORD` (the admin login), and
`PUBLIC_ORIGIN`. Everything else — the **AI provider keys** (Anthropic / Gemini /
OpenAI), **Stripe**, **KODA**, **SMTP**, **Search Console** and **Meta** — can be
set from **Admin Console → API Keys** once the gateway is running, and you never
have to touch the env file again for them.

How it works: values entered there are **encrypted at rest** (AES-256-GCM under
`WALLET_STORE_KEY`) in `data/secrets.json`, and loaded into the environment on
each start. They are never shown back in full — only a masked preview.
**A key set in this env file always wins** (the console shows it as *locked*), so
env stays authoritative wherever you prefer it. **AI-provider keys apply
immediately**; payment/email/SEO keys are read at boot, so after setting them use
the console's **"Restart gateway to apply"** button (systemd restarts it in
seconds). Security note: this keeps provider secrets encrypted, but a stored
secret is reachable by anyone who holds BOTH the admin login and the box's
`WALLET_STORE_KEY` + data dir — so protect the admin account and keep
`WALLET_STORE_KEY` only in the env file.

## 4. Run it as a service (systemd — auto-restart, survives reboot)

```bash
sudo nano /etc/systemd/system/nichefinder.service
```
```ini
[Unit]
Description=Niche Finder OS gateway
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/nichefinder/backend/gateway
EnvironmentFile=/etc/nichefinder.env
ExecStart=/usr/bin/node src/server.js
Restart=always
RestartSec=3
# GRACEFUL DRAIN: on stop/restart the gateway finishes in-flight generations
# (which can run minutes) before exiting, instead of killing them — this is what
# stops "no results after a deploy". systemd must wait for that drain, so give it
# a stop timeout at least as long as SHUTDOWN_DRAIN_MS (default 300s). Without
# this, systemd SIGKILLs the drain at its 90s default and a long doc still dies.
KillSignal=SIGTERM
TimeoutStopSec=310
# harden a little
NoNewPrivileges=true
ProtectSystem=full

[Install]
WantedBy=multi-user.target
```

> **Apply this to an existing install:** add the `KillSignal` and
> `TimeoutStopSec` lines above to `/etc/systemd/system/nichefinder.service`, then
> `sudo systemctl daemon-reload`. No restart is needed for the setting to take
> effect on the *next* stop/restart. (Optionally tune `SHUTDOWN_DRAIN_MS` in
> `/etc/nichefinder.env`; keep `TimeoutStopSec` a little above it.)
```bash
sudo systemctl daemon-reload
sudo systemctl enable --now nichefinder
sudo systemctl status nichefinder      # should be "active (running)"
curl -s localhost:8080/v1/health        # {"status":"ok",...}
```

## 5. Put HTTPS in front (Caddy — automatic Let's Encrypt cert)

```bash
sudo nano /etc/caddy/Caddyfile
```
```
app.yourdomain.com {
    reverse_proxy localhost:8080
    encode gzip
}
```
```bash
sudo systemctl reload caddy
```
Caddy fetches a TLS certificate automatically once DNS points at the VPS. Your
site is now live at `https://app.yourdomain.com`.

### If the site shows `ERR_SSL_PROTOCOL_ERROR` (and webhooks fail 100%)

Something is answering on 443 but not with valid HTTPS — so browsers, Stripe, and
KODA all fail at the TLS handshake before reaching the app. Work through this:

```bash
sudo systemctl status caddy                 # is Caddy running?
cat /etc/caddy/Caddyfile                     # does it list your REAL domain, not app.yourdomain.com?
sudo journalctl -u caddy -n 60 --no-pager    # cert / Let's Encrypt errors show here
sudo ss -tlnp | grep -E ':(80|443|8080)\b'   # Caddy should own 80+443; the app is on 8080
dig +short yourdomain.com; curl -s ifconfig.me  # DNS must resolve to THIS box's IP
```

Caddy can only obtain a cert when ALL of these hold:
1. **DNS** A-record for the domain points at the VPS public IP.
2. **Ports 80 AND 443 open** to the internet (VPS firewall + cloud security group).
   Port 80 is required — Let's Encrypt validates the domain over it.
3. **Nothing else on 443** — stop any stale nginx (`sudo systemctl stop nginx`);
   Caddy must own 80/443 and the gateway stays on 8080 (never bind the app to 443).

Fix, then `sudo systemctl reload caddy` and watch `sudo journalctl -u caddy -f`
until it logs "certificate obtained". Once `https://yourdomain.com` loads with a
padlock, hit **Resend** on a failed Stripe/KODA event — it returns 200 and goes
green. Webhooks CANNOT work until HTTPS does.

### Running behind an existing Dockerized Caddy (multi-site host)

If this VPS already serves other sites through a **Caddy container** that owns
80/443 (common when one box hosts several apps), do NOT run a second host Caddy —
it can't bind the ports and will fail with "address already in use". Instead add
Niche Finder as a site block in the *Docker* Caddy's Caddyfile and point it at
the gateway, which runs on the host at `:8080`:

```
nichefinderhq.com {
    encode zstd gzip
    reverse_proxy host.docker.internal:8080
}
```

**Use `host.docker.internal`, not a hardcoded bridge IP** (e.g. `172.19.0.1`): the
IP is the Docker network's gateway and can change if the compose network is ever
recreated (`docker compose down && up`), silently breaking the site. For the
container to resolve `host.docker.internal` on Linux, the Caddy service needs a
host-gateway mapping. Add it **without editing the base compose** via an override
file next to it (`compose.override.yaml` or `docker-compose.override.yml`):

```yaml
services:
  caddy:
    extra_hosts:
      - "host.docker.internal:host-gateway"
```

Then `docker compose up -d caddy` (recreates only Caddy, ~2s blip), confirm the
app is reachable — `docker exec <caddy> wget -qO- http://host.docker.internal:8080/v1/health`
should print `{"status":"ok",...}` — and `docker exec <caddy> caddy reload
--config /etc/caddy/Caddyfile`. The gateway itself must keep listening on all
interfaces (`0.0.0.0:8080`) so the container can reach it; firewall port 8080
from the public internet so only the proxy talks to it.

## 6. Point the front end at itself

Since the gateway serves the frontend, its API is same-origin — set the switch
so the browser uses it:
```bash
sudo nano /opt/nichefinder/frontend/nf-config.js
# set:  window.NF_GATEWAY_URL = 'https://app.yourdomain.com';
sudo systemctl restart nichefinder
```

## 7. Stripe webhook + rehearsal (test keys first)

- Stripe → Developers → Webhooks → add `https://app.yourdomain.com/v1/payments/stripe-webhook`. Subscribe to **all of these events** (not just the first — the rest protect you from paying for refunded/charged-back value):
  - `checkout.session.completed` — credits a one-time package / starts a subscription.
  - `invoice.paid` (and/or `invoice.payment_succeeded`) — credits each subscription cycle.
  - `customer.subscription.deleted` — marks a plan ended.
  - `charge.refunded` — **claws the credited ACU back** when you refund a payment (clamped so the wallet never goes negative; whatever was already spent is recorded as a shortfall in the ledger).
  - `charge.dispute.created` — a **chargeback**: claws the package back **and freezes the wallet** so the customer can't refund-then-spend a fresh top-up while the case is open. (Optionally also add `charge.dispute.funds_withdrawn`.)
  - Refund/dispute claw-back reads the buyer's id from the PaymentIntent, so it needs the live secret key set (it already is) — no extra config.
- **ONE endpoint per URL, Snapshot payload.** Create a single endpoint for `…/v1/payments/stripe-webhook` and leave the API version as **Snapshot** (the default) — the handler needs the full event object. Do NOT add a second/"Thin" endpoint to the same URL: Thin payloads carry only an id the handler can't process, and a second endpoint brings a second signing secret that won't match, so those deliveries show **100% failed**.
- **The signing secret is per-endpoint and must match the server.** Open the endpoint → reveal its **Signing secret** (`whsec_…`) → put that exact value in `STRIPE_WEBHOOK_SECRET`. A mismatch makes every delivery fail signature verification (100% errors). If you genuinely run more than one endpoint to this URL (e.g. mid-rotation), set `STRIPE_WEBHOOK_SECRET` to a **comma-separated** list of their secrets — a delivery signed by any of them verifies.
- Put the `whsec_` into `/etc/nichefinder.env`, then `sudo systemctl restart nichefinder`.
- **If deliveries fail, click a failed event in Stripe and read the response** — it names the cause: `payment_not_configured` (503 → `STRIPE_SECRET_KEY`/`STRIPE_WEBHOOK_SECRET` not set on the box, restart after setting), `invalid_signature` (400 → the secret doesn't match this endpoint), a 404 (gateway not deployed at that path / old build), or a 5xx (check `journalctl -u nichefinder`). The server log prints the same reason on each refusal.
- Open the site → free niche score → one real search → Buy ACU → Stripe test card `4242 4242 4242 4242` → confirm ACUs land. Then refund that test payment in the Stripe dashboard and confirm the ACUs are removed. That proves checkout → webhook → credit → refund claw-back.

### Money-safety levers (optional env)

- `TRUSTED_PROXY_HOPS` — how many reverse proxies sit in front of the gateway, so the real client IP is read from the correct `X-Forwarded-For` position (rate limiting, Sentinel bans, and the human-challenge binding all key off it). **Default `1`** — correct for the standard Caddy-in-front setup in this guide. Set to `0` only if the Node service is exposed directly with no proxy (then the socket address is used). Never leave the gateway trusting a client-supplied XFF, or every IP-keyed control can be reset with a spoofed header.
- `REFERRAL_LIFETIME_CAP_ACU` — max referral commission any one referrer can ever earn, in ACU (default `50000` = £500 of commission). Bounds a "refer myself with two accounts" scheme. `0` disables the cap.
- **Denial-of-wallet guard (free previews).** A fresh guest wallet is minted with welcome ACU that can fund a Quick Preview — a real provider call. To stop a script rotating guest wallet ids from farming unlimited free AI at your cost, free (welcome-funded) previews are capped per client IP and globally per rolling window; **paid previews bypass the cap**, and real users never hit it. Tune: `NF_FREE_PREVIEW_IP_MAX` (default `15`), `NF_FREE_PREVIEW_GLOBAL_MAX` (default `1000`, the catastrophic circuit breaker even under IP rotation), `NF_FREE_PREVIEW_WINDOW_MS` (default `3600000` = 1h). Current usage shows in `/v1/admin/diag` under `abuseGuards`.
- `REQUIRE_WALLET_SESSION` — set to `1` to bind account wallets to their owner's login session: reading or spending an account wallet then requires that account's bearer token, not just its id. **Default OFF** (the id is the bearer credential, like a guest wallet). **Strongly recommended ON for a public launch:** with it off, anyone who learns an account's `op_` id (it travels in `?user=` query strings, so it can land in logs or a shared link) can read or spend that balance — the enforcement code is present, it just needs switching on. The current frontend already sends the bearer on every billed call, so the safe time to enable it is once that frontend is live everywhere and old service-worker caches have cycled — enabling it while a **stale** page is in flight hard-fails that page's billed calls with `403 not_wallet_owner` (which shows as "temporarily unavailable"). Guests are unaffected either way. While billing is enforced and this is off, the gateway logs a startup warning to this effect.
- `KODA_MINOR_UNITS=1` — set **only if** your KODA account bills 2-decimal currencies (GBP/USD/EUR) in the smallest unit (pence/cents). Default is whole units. Getting this wrong under/over-charges the payer by 100× — the amount + currency is logged on every intent (`[koda] intent created: … amount=… CUR`), so check the first live payment.

### AI generation depth — how long / how large a run can go

The goal: AI functions run **until they produce the complete, expected result** —
never cut off by an artificial time or token limit. The **only** thing that stops
an AI run is ACU balance: **enough ACU → it runs to completion; no ACU → no AI**
(a `402`). **ACU charges are unchanged** — the pricing multiplier and the default
per-action charge are exactly what they were; these knobs lift artificial ceilings
only, they do not change what a user is charged for the same work.

Three honest facts, because "no limit at all" isn't physically or financially real:

1. **The model has a hard max output per response.** No setting exceeds it; if a
   budget is set above it, the provider clamps and retries (no crash). Book-length
   output would need multi-call continuation (not enabled — these venture
   documents fit in one response).
2. **A single HTTP request can't run forever** — the browser/Caddy drop the socket
   after minutes. Streaming (always on) keeps long runs alive.
3. **Cost is gated by ACU, not by an artificial cap.** The user pays the same
   multiplier as always; a longer result on the metered path costs proportionally
   more ACU (which the user must hold), and a fixed-price document costs the same
   regardless of depth. The paid-ACU gate stays ON — it IS the limit ("no ACU → no
   AI"), and it stops a bot burning your provider bill.

Knobs (defaults leave charges exactly as before; raise only to allow deeper runs):
- `DOC_MAX_TOKENS` / `DOC_MAX_TOKENS_GTM` (default `32000`) — output ceiling for
  generated documents. Documents are **fixed-price**, so this changes only your
  provider cost (absorbed by the markup), never the user's charge. It is a
  **ceiling, not a target**: the model stops when the document is complete, so it
  only helps complex docs finish in full and never slows simple ones.
- `MAX_GEN_OUTPUT` (default `32000`) — the hard ceiling for the metered
  `/v1/generate` path, so a deep search is never artificially cut off. The
  **default** reserve/charge is unchanged (`STRUCTURED_DEFAULT_OUTPUT`, default
  `12000`); a request only reserves/charges more if it explicitly asks for more,
  at the same rate, and only if the balance covers the worst-case hold.
- `STRUCTURED_DEFAULT_OUTPUT` (default `12000`) — default reserved output for a
  structured search when the caller gives no budget. This sets the default
  per-search charge — leave it to keep charges as they are.
- `AI_MAX_TOKENS` (default `16000`) — provider-call fallback budget.
- `CLAUDE_TIMEOUT_MS` (default `600000` = 10 min) — how long one deep call may run
  before failing over. Raise for very large batch work.

A failed or interrupted run **always releases its ACU hold**, so the user is never
charged for an incomplete result.

## 8. Go live

Swap `STRIPE_SECRET_KEY`/`STRIPE_WEBHOOK_SECRET` in `/etc/nichefinder.env` to the
live `sk_live_`/`whsec_` values, `sudo systemctl restart nichefinder`, and buy the
£5 Starter yourself with a real card. Money settles to your Stripe balance → your
bank.

---

## Updating later
```bash
cd /opt/nichefinder && sudo git pull
cd backend/gateway && sudo npm ci --omit=dev
sudo systemctl restart nichefinder
```

## Upgrading Node (security patches)

The gateway runs on the **system Node** (`/usr/bin/node`, installed from
NodeSource). Node ships security releases that the OS auto-updater does **not**
pull, so patch Node by hand when an advisory lands (e.g. the 2026-10-21 fixes:
Node 22 → **22.23.4+**, Node 24 → **24.22.1+**). Node 20 and older are EOL and
never get these fixes — move off them.

```bash
node -v                                   # what you're on now
# Install/upgrade to the Node 22 LTS line (idempotent; re-adds the repo + upgrades):
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs
node -v                                   # confirm ≥ 22.23.4
sudo systemctl restart nichefinder        # running process keeps the OLD node until restarted
curl -s https://app.yourdomain.com/v1/health
```

> A running app holds the old Node binary in memory until it is restarted — the
> `systemctl restart` above is what actually puts the patched runtime live.

**If you run the Docker image instead** (`Dockerfile` → `node:22-alpine`): rebuild
so the base image is re-pulled, then recreate the container:
```bash
cd /opt/nichefinder
docker build --pull -t nichefinder:latest .
docker compose up -d        # or: docker run … (recreate the container)
```

## Health & logs
```bash
sudo journalctl -u nichefinder -f      # live gateway logs
sudo systemctl restart nichefinder     # restart
curl -s https://app.yourdomain.com/v1/health
```

## Optional: frontend on Vercel instead
If you prefer Vercel's CDN for the static pages: deploy the `frontend/` +
`shared/` folders to Vercel, and set `window.NF_GATEWAY_URL` in `nf-config.js`
to your VPS API origin (`https://app.yourdomain.com`). The gateway already sends
permissive CORS headers, so cross-origin calls work. This adds a second thing to
manage; serving the frontend from the VPS (default above) is simpler and needs
no extra step.

---

## Automatic deployment (self-hosted, no new vendor)

A systemd timer on the VPS polls the deploy branch every ~2 minutes; on a new
commit it fast-forwards, installs deps only if the lockfile changed, runs the
full test suite, and restarts the gateway **only if tests pass** (a failed build
keeps the current version live). No GitHub secrets, no inbound ports, no external
CI. The gateway injects `PUBLIC_ORIGIN` into `nf-config.js` at serve time, so the
committed file is never edited on the box and pulls never conflict.

**One-time setup on the VPS:**
```bash
# 1. Ensure PUBLIC_ORIGIN is set in /etc/nichefinder.env (e.g. https://nichefinderhq.com)
#    and remove any manual edit to the tracked config so pulls stay clean:
cd /opt/nichefinder
sudo git checkout -- frontend/nf-config.js
sudo git pull origin claude/niche-finder-overview-mj1rmw   # get the auto-deploy scripts

# 2. Install the systemd units and enable the timer:
sudo cp scripts/nf-deploy.service /etc/systemd/system/
sudo cp scripts/nf-deploy.timer   /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now nf-deploy.timer
```

**Watch / manage it:**
```bash
systemctl status nf-deploy.timer          # next scheduled run
sudo systemctl start nf-deploy.service     # deploy right now (don't wait for the timer)
journalctl -u nf-deploy.service -f         # live deploy log
cat /var/log/nf-deploy-test.log            # test output from the last deploy
```
From now on, every push to the deploy branch goes live automatically within a
couple of minutes — only if it's green.

### Two deploy gates + auto-rollback

`vps-autodeploy.sh` protects the live service with two gates, so a bad push can
never stay live:

1. **Tests (pre-restart).** The full suite runs under MOCK_AI on isolated ports.
   Fail → the working tree is reset to the last good commit, the running service
   is never touched, and you get an alert.
2. **Smoke (post-restart).** After restarting onto the new code it runs
   `scripts/nf-smoke.sh` against the REAL service (`/v1/health`). Unit tests can
   pass while the live service is broken (bad env, crash-loop, a runtime-only
   regression) — this catches that. If the live service doesn't come up healthy,
   it **auto-rolls-back** to the previous commit, restarts, re-smokes, and alerts.
   If even the rollback won't come up, it fires a 🆘 "manual intervention" alert.

Set `NF_ALERT_WEBHOOK` in `/etc/nichefinder.env` (same Slack/Discord webhook as
the watchdog) to receive DEPLOYED / BLOCKED / ROLLED-BACK notifications. The
smoke and rollback logic is covered by `test/smoke-gate.js`.

### Instant search-engine pings (IndexNow — Bing/Yandex/Seznam/Naver)

New and changed pages normally wait to be rediscovered. **IndexNow** tells
participating engines to recrawl within hours. It covers Bing, Yandex, Seznam
and Naver — **not** Google (Google uses Search Console + its own signals; submit
the sitemap there separately).

It is already wired in — **no vendor, no key to buy**:

- A key file lives at the site root: `frontend/<key>.txt` (its contents are the
  key). Engines fetch it to verify domain ownership, so it must be publicly
  reachable at `https://nichefinderhq.com/<key>.txt` — it deploys automatically
  as a static file.
- After every successful deploy, `vps-autodeploy.sh` calls
  `scripts/indexnow-submit.mjs` with the public `.html` pages that changed in
  that commit (robots-disallowed pages are skipped). It is best-effort and can
  never fail or delay a deploy.

Submit manually any time (e.g. right after the first go-live, so the flagship
article is pinged immediately):

```
cd /opt/nichefinder
node scripts/indexnow-submit.mjs                     # default key pages
node scripts/indexnow-submit.mjs what-are-ai-agents.html   # one page
node scripts/indexnow-submit.mjs --dry-run           # show what would be sent
```

A `403` means the key file isn't live at its URL yet — deploy the site first,
then re-run. The script auto-discovers the key from `frontend/<key>.txt`; set
`INDEXNOW_KEY` only if you host the key file elsewhere, and `NF_SITE_HOST` if the
domain ever changes. **Google:** add the property in Google Search Console and
submit `https://nichefinderhq.com/sitemap.xml` once — that is the Google-side
equivalent of this ping.

## Backups (data survival) and monitoring (outage detection)

The system of record is flat JSON in `data/` (wallets, accounts, documents,
articles, referrals). These two subsystems make it survivable and observable.
Both are zero-dependency (bash + systemd) and configured from `/etc/nichefinder.env`.

### Backups — `scripts/nf-backup.*`

```bash
sudo cp scripts/nf-backup.service scripts/nf-backup.timer /etc/systemd/system/
# In /etc/nichefinder.env:
#   NF_DATA_DIR=/srv/nichefinder/data          # where wallets.json etc. live
#   NF_BACKUP_DIR=/var/backups/nichefinder
#   NF_BACKUP_KEEP=168                          # ~7 days hourly
#   NF_BACKUP_KEY_FILE=/etc/nf-backup.key       # 1 line passphrase; chmod 600. AES-256.
#   NF_BACKUP_REMOTE=user@backup-host:/nf       # optional off-box copy (rsync/scp)
sudo systemctl daemon-reload && sudo systemctl enable --now nf-backup.timer
```

Encrypt (money + auth must never sit unencrypted off-box) and copy off the
machine — a backup on the same disk as the data does not survive a disk loss.

**Prove the restore** (an untested backup is not a backup):
```bash
NF_BACKUP_KEY_FILE=/etc/nf-backup.key \
  ./scripts/nf-restore.sh /var/backups/nichefinder/nf-data-<latest>.tar.gz.enc /tmp/nf-verify
# extracts into an ISOLATED dir and validates every store parses + prints record counts.
```
The round-trip (backup → restore → verify, plaintext and encrypted) is covered by
`test/backup.js` in the gateway suite.

### Monitoring — `scripts/nf-monitor.*`

An external watchdog so an outage is caught by an alert, not a customer (both the
recent TLS outage and a generation failure were found by hand — this closes that).

```bash
sudo cp scripts/nf-monitor.service scripts/nf-monitor.timer /etc/systemd/system/
# In /etc/nichefinder.env:
#   NF_HEALTH_URL=https://nichefinderhq.com/v1/health
#   NF_ALERT_WEBHOOK=https://hooks.slack.com/services/...   # Slack/Discord/Teams incoming webhook
#   NF_METRICS_URL=https://nichefinderhq.com/v1/admin/metrics   # optional (silent-failure detection)
#   NF_ADMIN_KEY=<ADMIN_API_KEY>                                # required for the metrics check
sudo systemctl daemon-reload && sudo systemctl enable --now nf-monitor.timer
```

Checks every 2 minutes: health is `200 status:ok`, and (if the metrics vars are
set) the 5xx rate and webhook-failure count. It alerts only on a **state change**
(up→down, down→up recovery, or degraded), so it never spams. Test it by stopping
the gateway briefly — you should get a DOWN alert, then a RECOVERED alert.

`GET /v1/admin/metrics` (admin session or `x-admin-key`) returns uptime, request
count, 5xx rate, generation failures, webhook failures, provider/payments status
and revenue — the machine-readable health the watchdog polls.

## Security headers

The gateway sets hardening headers on every response (API + static): HSTS,
`X-Content-Type-Options: nosniff`, `Referrer-Policy`, `X-Frame-Options`, a
non-breaking `Content-Security-Policy` (`frame-ancestors 'self'; base-uri 'self';
object-src 'none'` — restricts framing/`<base>`/plugins only, so inline scripts,
Google Fonts, GTM and the Meta Pixel keep working), `Permissions-Policy`, and
`Cross-Origin-Opener-Policy`. Covered by `test/headers.js`. No Caddy change is
needed; if you prefer to manage headers at the proxy, remove `SEC_HEADERS` from
`server.js` first to avoid duplicates. Verify live with:
`curl -sI https://nichefinderhq.com/ | grep -iE 'strict-transport|content-security|x-frame|x-content-type|referrer-policy|permissions-policy'`.

## Cutting over to the SQLite backend

One script does the whole migration safely — see `docs/DB-MIGRATION.md` (needs
Node 22): `sudo bash scripts/nf-db-cutover.sh` migrates + verifies wallets, auth
and referrals and prints the env flags; `sudo NF_AUTO_FLIP=1 bash
scripts/nf-db-cutover.sh` also flips the flag, restarts, smoke-tests and
auto-rolls-back if unhealthy. The JSON files are never mutated, so the file
backend stays as an instant rollback. Under SQLite, put the data volume on an
encrypted disk (LUKS) — node:sqlite has no at-rest encryption.

---

## Production self-diagnosis — "why is it failing?" without shell access

Two live blockers — generation and the Stripe webhook — are now diagnosable and
self-healing from the code, so you never have to read `journalctl` to find the
cause.

### `GET /v1/admin/diag` — one curl, full readiness

Admin-gated (session **or** `x-admin-key: $ADMIN_API_KEY`). Reports, without ever
printing a secret value:

```
curl -s https://nichefinderhq.com/v1/admin/diag -H "x-admin-key: $ADMIN_API_KEY" | jq
```

- `generation.providerKeys` — which of ANTHROPIC/GEMINI/OPENAI keys are present.
  If all three are `false` (and `mock:false`), **every `/v1/generate` fails** —
  this is the #1 cause of a live generation outage. Set `ANTHROPIC_API_KEY` and
  restart.
- `payments` — `stripeSecretKey` present?, `webhookSecrets` count, the exact
  `webhookPath` to register in Stripe, and the active `webhookToleranceSec`.
- `time.serverUnix` — compare to real UTC now. A skew **> 300 s breaks every
  Stripe webhook signature** even with the correct secret.
- `grounding` — World Bank market-grounding config (enabled, cached countries).
  Add `?probe=1` to the URL for a live reachability check (one quick, time-boxed
  call): `grounding.reachable` then tells you if the VPS can actually reach
  `api.worldbank.org`.
- `alerting.webhookConfigured` — is `NF_ALERT_WEBHOOK` set (crash alerts)?
- `showcase.published` — is a real "See the working" example live on the landing
  (see below)?
- `problems[]` — a plain-English list of exactly what to fix.

### Generation is self-healing

`providers/claude.js` now degrades on a 400: if the live API or the configured
model rejects an advanced parameter (adaptive thinking, effort, or a structured-
output schema), it strips that one param and retries rather than failing the
user's paid run. Only a genuine failure (auth, connection, 5xx, refusal, or an
irreducible 400) falls through to the provider failover chain. A failed run
always releases its ACU hold — the user is never charged for a failure.

### Stripe webhook rejections now name the cause

The log line tells you which of these it is:

- `signature_mismatch` → the endpoint's `whsec_` doesn't match
  `STRIPE_WEBHOOK_SECRET`. Copy **this** endpoint's signing secret into the env
  and restart. (Multiple secrets: comma-separate them.)
- `stale_timestamp` → the signature is **authentic** but the **server clock is
  skewed**. Fix NTP (`sudo timedatectl set-ntp true`) — or, as a stop-gap,
  raise `STRIPE_WEBHOOK_TOLERANCE_SEC`.
- `no_secret_configured` → `STRIPE_WEBHOOK_SECRET` is empty.
- `malformed_header` → the proxy isn't forwarding `Stripe-Signature` / the raw
  body is being altered.

---

## Real country grounding, ops alerting, off-site backups (keyless)

Three deep-dive fixes that need **no third-party API key** to work.

### Real market-data grounding (World Bank — keyless)
`src/marketdata.js` injects **verified World Bank indicators** (population, urban %,
GDP per capita, internet %, mobile penetration, unemployment) for the searched
country into the model's context on every `/v1/generate` and `/v1/document` call.
This makes "grounded in your country's real market" true rather than a prompt
instruction. Requires only outbound HTTPS to `api.worldbank.org` (no key). It is
**fail-soft and time-boxed** (`MARKETDATA_TIMEOUT_MS`, default 4000) — if the API
is slow or down, generation proceeds ungrounded, never blocked. Data is cached
per country for `MARKETDATA_TTL_MS` (default 30 days). Disable with
`MARKETDATA_DISABLED=1`. Confirm the VPS can reach it: `curl -s
"https://api.worldbank.org/v2/country/NG/indicator/SP.POP.TOTL?format=json&mrnev=1"`.

### In-process ops alerting
Set `NF_ALERT_WEBHOOK` to a Slack or Discord incoming-webhook URL (the payload
carries both `text` and `content`, so either works). The gateway then alerts on
an uncaught exception (then exits clean for systemd to restart), an unhandled
rejection, and on startup if no AI provider key is set. Rate-limited by
`NF_ALERT_MIN_MS` (default 60000). No-op until the webhook is set.

### Off-site backups
`scripts/nf-backup.sh` already supports an rsync/scp target (`NF_BACKUP_REMOTE`).
It now also supports object storage — set `NF_BACKUP_S3` (e.g.
`s3://bucket/nichefinder`) and it uploads via the `aws` CLI or `rclone` if either
is installed (each reads its own credentials from the environment/config — no
secret is handled in the script). Or wire any uploader/notifier via
`NF_BACKUP_HOOK` (your command is run with the archive path as `$1`).

### Publishing a real "See the working" example on the landing

The landing's "See the working" panel shows a clearly-labelled **illustrative**
derivation by default. The instant you publish a real, consented run, the panel
auto-swaps to it (public read: `GET /v1/showcase`). This is an explicit
privacy/consent decision — only publish figures the venture's operator has
agreed to show.

Publish (admin-gated, same key as diag):

```
curl -s -X POST https://nichefinderhq.com/v1/admin/showcase \
  -H "x-admin-key: $ADMIN_API_KEY" -H "content-type: application/json" -d '{
    "title": "Cold-chain micro-depots",
    "country": "DR Congo",
    "metricLabel": "Year-3 revenue",
    "rows": [
      {"label":"Serviceable cooperatives","value":"~1,900","why":"Within a 40km cold-chain radius of Kinshasa."},
      {"label":"Adoption by Year 3","value":"12%","why":"Conservative vs comparable operators."}
    ],
    "result": {"label":"Year-3 revenue","value":"$1.24M","why":"Reconciles with the 61% gross margin."},
    "source": "operator name / date, shown with permission"
  }' | jq
```

Validated on write (≥1 rows, a result, rows capped at 6, lengths trimmed) — a
malformed body is rejected `400` and nothing is published. Revert to the
illustrative example any time:

```
curl -s -X DELETE https://nichefinderhq.com/v1/admin/showcase -H "x-admin-key: $ADMIN_API_KEY"
```

The record is one plain-JSON file at `SHOWCASE_STORE` (default
`data/showcase.json`) — it's public content, so no encryption — and is included
in the normal `data/` backups.
