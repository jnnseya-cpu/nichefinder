# Security

## The honest promise

Niche Finder is built **defence-in-depth**: many independent layers, so that one
mistake does not become a breach. It is hardened, tested, and automatically
monitored.

It is **not** — and nothing truthfully can be — "impenetrable regardless." No
software is. Security is not a finish line you cross once; it is a posture you
keep. The goal here is to make an attack **hard, slow, expensive, and loud** (so
it is caught early), and to **limit the blast radius** when something does go
wrong. Anyone who promises you an un-hackable system is selling you false
confidence, which is itself a risk.

## What is defended, and how

**Transport & browser**
- HTTPS everywhere (Caddy terminates TLS); HSTS (`max-age=1y; includeSubDomains`).
- `X-Content-Type-Options: nosniff`, `X-Frame-Options: SAMEORIGIN` and a CSP
  `frame-ancestors 'self'` (clickjacking), `base-uri 'self'`, `object-src 'none'`.
- `Referrer-Policy`, `Permissions-Policy` (camera/mic/geo off), COOP.

**Abuse & denial-of-wallet**
- Per-IP rate limiting on every `/v1/` route (429 over the limit).
- Attack-pattern and prompt-injection screening before any model call; repeat
  offenders are "struck" and escalated.
- Login throttling (429 after repeated failures) and a human-challenge gate.
- AI generation is **paid-only** — a wallet with no paid balance cannot spend
  provider budget, which closes the guest-rotation farming vector at the source.

**Money integrity**
- Wallet reserves are **TOCTOU-safe** (atomic hold → settle/release), with an
  append-only ledger and **idempotency keys** so a retried charge never
  double-bills.
- The encrypted wallet store uses AES-256-GCM (`WALLET_STORE_KEY`).
- Stripe/KODA/Bitripay webhooks are **signature-verified**; an unsigned or
  tampered webhook is rejected.
- Optional `REQUIRE_WALLET_SESSION=1` binds a wallet to its owner's session so a
  leaked account id alone cannot read or spend it.

**Admin & secrets**
- Admin/credit/grant endpoints require `ADMIN_API_KEY`; without it they return
  403 (no silent open admin).
- No secrets in the repository — all keys live in `/etc/nichefinder.env` on the
  host. CI scans every commit for accidentally-committed live secrets.

**Operational safety**
- Deploys are **test-gated**: the full suite runs before any restart, a live
  smoke runs after, and a bad deploy **auto-rolls-back** to the last good commit.
- The gateway **drains in-flight requests** on restart, so a deploy cannot kill a
  user's work.

## Automated detection & fixing

- **CI** (`.github/workflows/ci.yml`) runs on every push and PR: the full test
  suite (643+ checks, including security tests for headers, admin-guard,
  denial-of-wallet, webhook verification, secrets, and output-guard), a
  dependency vulnerability audit (fails on high/critical), and a live-secret scan.
- **CodeQL** (`.github/workflows/codeql.yml`) runs semantic security analysis
  (injection, path traversal, auth bugs) on every push and weekly.
- **Dependabot** (`.github/dependabot.yml`) opens pull requests to fix
  vulnerable/outdated dependencies automatically; CI and the deploy gate validate
  each one before it can ship.

## Your part (this is where "impenetrable regardless" actually fails)

Most breaches are operational, not code. These are **your** ongoing jobs, and no
code can do them for you:

1. **Keep the server patched** — `sudo apt update && apt upgrade` regularly; the
   VPS currently reports pending security updates and a reboot. OS/Node CVEs are
   the most common real-world entry point.
2. **Protect the secrets** — never commit `/etc/nichefinder.env`; restrict its
   permissions (`chmod 600`); rotate keys if a laptop or token is ever exposed.
3. **Lock down GitHub** — enable 2FA, require the CI checks to pass before merge
   (branch protection on the deploy branch), and review Dependabot PRs.
4. **Harden the box** — SSH keys only (disable password login), a firewall
   allowing only 80/443/SSH, and automatic security updates.
5. **Turn on `REQUIRE_WALLET_SESSION=1`** now that the frontend sends the bearer
   token on every billed call.
6. **Back up** — the wallet/auth/ledger stores are the records of record; keep the
   scheduled backups running and test a restore.
7. **Watch the alerts** — the ops webhook fires on uncaught exceptions, missing
   keys, and deploy failures. Read them.

## Reporting a vulnerability

If you find a security issue, please report it privately — do **not** open a
public issue. Email the security contact for JNN GLOBAL LTD
(**[set your security contact email]**) with steps to reproduce. We aim to
acknowledge within 72 hours. Good-faith research is welcome; please do not access
other users' data, degrade the service, or run automated attacks against the
live platform.
