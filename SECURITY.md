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
- Account wallets are **bound to their owner's session by default**
  (`REQUIRE_WALLET_SESSION`): a leaked account id alone cannot read or spend a
  balance, or read an account's documents, searches or referral earnings. Guest
  wallets (no account) keep their high-entropy id as the bearer.
- Partner-sourced data (the 3JN raise pack) is rendered as **text, never HTML**,
  and numeric fields are coerced — a malicious raise cannot inject script into a
  venture page. The 3JN handoff token is encrypted at rest (or dropped, never
  stored in the clear).
- Malformed request URLs, oversized bodies, and slow/attacker connections are
  bounded (safe URL decoding, a 2 MB body cap, request/header/keepalive timeouts
  and a connection cap) so a single request can't hang or exhaust the gateway.
- Password-reset links and payment return URLs are built from a **trusted origin**,
  never the request `Host` header, and reset tokens are never written to logs.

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
5. **Leave `REQUIRE_WALLET_SESSION` at its secure default (on)** — only set it to
   `0` as a brief escape hatch if a very old cached page is failing, and remove it
   immediately after.
6. **Back up** — the wallet/auth/ledger stores are the records of record; keep the
   scheduled backups running and test a restore.
7. **Watch the alerts** — the ops webhook fires on uncaught exceptions, missing
   keys, and deploy failures. Read them.

## Known residual (honest note)

- **Operator compute cost on client-abort.** A signed-in user with a valid paid
  balance can start an AI generation and disconnect before it settles: the
  reservation is released (they are correctly **not** charged), but the provider
  call has already run, so it costs the operator. This is bounded by the per-IP
  rate limit and is an operator-cost concern, not a data breach or a way to spend
  someone else's balance. A future hardening is to abort the provider call on
  disconnect; it is not done yet because threading cancellation through the
  provider chain would risk the parallel Lender Pack path.

## Reporting a vulnerability

If you find a security issue, please report it privately — do **not** open a
public issue. Email the security contact for JNN GLOBAL LTD
(**[set your security contact email]**) with steps to reproduce. We aim to
acknowledge within 72 hours. Good-faith research is welcome; please do not access
other users' data, degrade the service, or run automated attacks against the
live platform.
