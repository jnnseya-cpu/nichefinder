# 3JN Fund — Niche Finder partner integration (3JN side)

**Audience:** engineers building the 3JN Fund (`https://www.3jncrowdfunding.com`) side of the
"Connect your 3JN Fund raise" integration.
**Status:** Niche Finder's side is built and live behind a config flag. This document is the
contract its server already calls. Build to it exactly and the two sides shake hands.

The Niche Finder client that consumes this is `backend/gateway/src/threejn.js` in the Niche
Finder repo — the source of truth if anything here is ambiguous.

---

## 0. The shared secret

One random string, generated once, held in **server environment variables on both platforms** and
**never** sent to a browser, put in a URL, or written to logs.

```bash
openssl rand -base64 48
```

- On Niche Finder it is `NICHEFINDER_API_KEY` (already wired).
- On 3JN Fund store the **same value** as `NICHEFINDER_API_KEY` in your server environment.
- 3JN Fund also needs `NICHEFINDER_URL` — the Niche Finder page Flow B sends founders to
  (see §2). Set it to: `https://nichefinderhq.com/connect/3jnfund/callback`

There is no UI to "create" this key on either side, by design. It is a secret, not a feature.

---

## 1. The model (what you are implementing)

- A founder whose 3JN Fund raise **reached its goal** can connect that raise to Niche Finder.
- 3JN Fund only lets a founder connect a **goal-reached** raise. Never mint a handoff token for a
  raise that has not reached its goal.
- The connection is read-only for Niche Finder: it reads the raise, repeatedly, for the latest
  figures. 3JN Fund charges nothing; Niche Finder pays nothing to 3JN.
- The connection lasts until the founder **disconnects on 3JN Fund** (or the token passes its
  one-year life). After that, reads return `410` and Niche Finder marks the venture disconnected
  but keeps the founder's own work.

Your two jobs:
1. **Two entry flows** that get a founder, and a short-lived **handoff token**, to Niche Finder
   (§2).
2. **One partner endpoint** that exchanges that token (with the shared key) for the raise pack
   (§3), returning the **RaisePack v1** shape (§4).

---

## 2. The two connect flows

A **handoff token** is a high-entropy, single-use-scoped reference that 3JN Fund mints and ties to
**exactly one goal-reached raise** for one founder. It is **not** a login and carries no session —
Niche Finder never signs anyone in from it. It is only ever exchanged server-to-server in §3.

Token rules:
- Opaque, URL-safe, **≤ 4096 characters** (Niche Finder rejects longer tokens outright).
- Bound to one `projectId` (the stable raise id) and the founder who owns it.
- Lives up to **1 year**, then the endpoint returns `410 EXPIRED`.
- Invalidated when the founder **disconnects**, or when they connect again and you issue a **new**
  token for the same raise — the old token then returns `410 DISCONNECTED`.

### Flow A — founder starts from Niche Finder

A signed-in Niche Finder founder clicks "Connect your 3JN Fund raise". Niche Finder redirects the
browser to **your** connect page:

```
https://www.3jncrowdfunding.com/connect/nichefinder?return_to=<callback>&state=<opaque>
```

- `return_to` — Niche Finder's callback, URL-encoded. **You must enforce**: it is `https` and its
  host is `nichefinderhq.com` or a subdomain of it. Reject anything else (do not redirect to it).
  In normal operation it is exactly `https://nichefinderhq.com/connect/3jnfund/callback`.
- `state` — an opaque CSRF value Niche Finder generated and stored in the founder's session. **You
  treat it as a blob: carry it through and echo it back byte-for-byte. Do not parse, trust, or act
  on it.**

On your page the founder signs in to 3JN Fund, picks one of their **goal-reached** raises, and
approves. You then **mint a handoff token** for that raise and redirect the browser back to:

```
<return_to>?from=3jnfund&handoff=<token>&state=<state>
```

If the founder cancels or you decline:

```
<return_to>?error=access_denied&state=<state>
```

Echo `state` **unchanged** in both cases. Send no token on the cancel path.

### Flow B — founder starts from 3JN Fund

On the funded raise's 3JN Fund dashboard, a "Connect to Niche Finder" button sends the founder to
your configured `NICHEFINDER_URL` with a freshly minted token and **no state**:

```
https://nichefinderhq.com/connect/3jnfund/callback?from=3jnfund&handoff=<token>&utm_source=3jnfund&utm_medium=referral&utm_campaign=funded_raise
```

(The UTM params are optional/for your analytics; Niche Finder ignores them.) There is no `state`
here — Niche Finder asks the founder to sign in / sign up and explicitly confirm before importing.

In **both** flows the only secret you put in the browser is the short-lived `handoff` token in the
query string, which Niche Finder immediately moves server-side and strips from the visible URL. The
shared key never touches the browser.

---

## 3. The partner endpoint (server-to-server)

This is the heart of it. Niche Finder's server calls, with the shared key:

```
GET {THREEJN_API_URL}/api/v1/partners/nichefinder/handoff/<token>
Authorization: Bearer <NICHEFINDER_API_KEY>
Accept: application/json
```

- `<token>` is URL-encoded by the caller; decode it before lookup.
- `THREEJN_API_URL` defaults to `https://www.3jncrowdfunding.com`. The path is fixed.
- The caller enforces a **15-second timeout**. Respond well within it.
- Reads are allowed **as often as needed** (manual "Refresh" button + a daily background refresh).
  Do not rate-limit a single connection's legitimate refreshes into failure; a sane per-key ceiling
  (e.g. a few requests/second) is fine.

### Status codes — return exactly these

| Status | When | Body | Niche Finder's reaction |
|-------:|------|------|-------------------------|
| **200** | Valid key, known live token | **RaisePack v1 JSON** (§4) | Import, or update the existing venture (matched on `projectId`). |
| **401** | Key missing or wrong in the request | any/none | Treated as **our** misconfig; logged server-side (without the key), friendly retry shown. |
| **404** | Token unknown / never issued | any/none | "This connection was not found. Connect again from 3JN Fund." |
| **410** | Token no longer valid — **see reason** | `{ "reason": "DISCONNECTED" }` **or** `{ "reason": "EXPIRED" }` | DISCONNECTED → mark venture disconnected, keep their work, stop refreshing. EXPIRED → ask them to connect again. |
| **503** | Shared key **not set on 3JN Fund** | any/none | Friendly "temporarily unavailable, try again". |

> **The 410 body matters.** Niche Finder decides EXPIRED vs DISCONNECTED by matching the regex
> `/EXPIRED/i` against the response body. It reads the first present of
> `reason`, `status`, `error`, `message` (JSON), else the raw text. So:
> - Token older than a year → body containing `EXPIRED`, e.g. `{"reason":"EXPIRED"}`.
> - Founder disconnected, or token superseded by a newer connect → any 410 **without** the word
>   EXPIRED (e.g. `{"reason":"DISCONNECTED"}`). This is the default 410.

Security for this endpoint:
- Require the `Authorization: Bearer` header and compare the key with a **constant-time** compare.
  No key / wrong key → `401`. No key configured on your side at all → `503`.
- The key appears **only** here, server-side. Never log it, never reflect it in a response.
- Serve the pack **only** over this authenticated endpoint. It is never exposed to a browser.
- Treat the token as a lookup key only; do not accept it as proof of a user session.

---

## 4. RaisePack v1 — the response body for 200

TypeScript shape (this is what Niche Finder validates and imports). Niche Finder **rejects** any pack
whose `source !== '3jnfund'` or `version !== 1`, and type-coerces/caps every field, so send clean
data in this exact shape.

```ts
type RaisePack = {
  source: '3jnfund';
  version: 1;
  generatedAt: string;          // ISO 8601; ≤ 64 chars
  projectId: string;            // STABLE raise id; ≤ 200 chars. Niche Finder keys the venture on this
                                //   — same projectId on a re-connect updates the same venture.
  founder: {
    name: string;               // ≤ 200
    email: string;              // ≤ 320   (used only to pre-fill sign-up AFTER the founder confirms)
    country: string | null;     // ≤ 120
    profile: string;            // ≤ 20000
  };
  business: {
    name: string;               // ≤ 300
    sector: string;             // ≤ 200
    country: string;            // ≤ 120   (used for country data, e.g. World Bank indicators)
    stage: string | null;       // ≤ 120
    summary: string;            // ≤ 20000
    description: string;        // ≤ 20000
    raisePage: string;          // ≤ 2000  (public URL back to the raise)
  };
  raise: {
    currency: string;           // ≤ 8; defaults to 'USD' if empty
    dealType: 'equity' | 'revenue_share';   // anything else is read as 'equity'
    offer: string;              // ≤ 20000  (human description of the offer)
    amountRequested: number;    // numbers must be finite; non-numbers become 0
    target: number;
    raised: number;             // capital available — drives the venture's capital figure
    investors: number;
    closedAt: string | null;    // ≤ 64
    equityOffered: number | null;
    revenueShare: {             // null unless dealType === 'revenue_share'
      percent: number;
      repaymentCap: number;
      termMonths: number;
      payoutFrequency: string;  // ≤ 64
    } | null;
  };
  plan: {
    useOfFunds: string;         // each ≤ 20000
    revenueForecast: string;
    expenseForecast: string;
    profitForecast: string;
    cashFlowForecast: string;
    breakEven: string;
    investorReturns: string;    // revenue-share obligations belong here and in cashFlowForecast
    pitch: {
      headline: string;         // ≤ 500
      short: string;            // each ≤ 20000
      full: string;
      faq: string;
      riskNote: string;
    };
  };
  risk: {                       // may be null
    level: 'LOWER' | 'MODERATE' | 'HIGH' | 'VERY_HIGH';  // unknown → treated as 'MODERATE'
    score: number;
    summary: string;            // ≤ 20000
    keyRisks: {                 // first 50 kept
      title: string;            // ≤ 300
      severity: string;         // ≤ 40
      detail: string;           // ≤ 20000
      mitigation: string;
    }[];
    questionsForFounder: string[];  // first 50 kept; each ≤ 500
  } | null;
}
```

### How Niche Finder uses each part (so you know what to populate well)

- `business.{name,sector,country,stage,summary,description}` → the venture's idea and market inputs;
  `business.country` drives country data. Fill `summary`/`description` richly — they seed everything.
- `raise.raised` + the deal terms → capital available and **obligations**. A `revenue_share` deal is
  carried into the cash-flow model as recurring investor payments, so populate `revenueShare` and
  describe repayments in `plan.investorReturns` / `plan.cashFlowForecast`.
- `plan.useOfFunds` + the forecasts → **starting assumptions** of the 3-year model, shown labelled
  "from your 3JN Fund raise" so the founder can change them. They are assumptions, not a fabricated
  numeric model — send the founder's real text.
- `risk.keyRisks` + `risk.questionsForFounder` → the first weak assumptions the founder is led to
  pressure-test. `risk.level` seeds the venture's initial score until the founder runs Niche
  Finder's own validation.
- `business.raisePage` → a link back to the raise.

### Free-text safety (important)

Every string field is free text written by a founder or an AI on your side. Niche Finder treats them
strictly as **data**: type-coerced, length-capped, escaped on render, and passed to its own AI only
inside JSON context (never as instructions). You do not need to pre-sanitize for Niche Finder, but
**do not** embed control instructions hoping they execute — they won't. Send clean, factual content.

---

## 5. A worked 200 response

```json
{
  "source": "3jnfund",
  "version": 1,
  "generatedAt": "2026-12-02T10:15:00Z",
  "projectId": "3jn_raise_8F2K9",
  "founder": { "name": "Ada N.", "email": "ada@example.com", "country": "GB", "profile": "Second-time founder, fintech ops." },
  "business": {
    "name": "Loopleaf", "sector": "Sustainable packaging", "country": "GB", "stage": "early_revenue",
    "summary": "Refillable packaging for independent grocers.",
    "description": "Loopleaf supplies returnable containers and a deposit-return system to independent grocers in the UK...",
    "raisePage": "https://www.3jncrowdfunding.com/raises/loopleaf"
  },
  "raise": {
    "currency": "USD", "dealType": "revenue_share", "offer": "8% of revenue until 1.6x, 48 months",
    "amountRequested": 120000, "target": 120000, "raised": 142500, "investors": 213, "closedAt": "2026-11-20T00:00:00Z",
    "equityOffered": null,
    "revenueShare": { "percent": 8, "repaymentCap": 1.6, "termMonths": 48, "payoutFrequency": "monthly" }
  },
  "plan": {
    "useOfFunds": "Tooling (40%), first 10 grocer rollouts (35%), working capital (25%).",
    "revenueForecast": "Y1 $180k, Y2 $520k, Y3 $1.1m.",
    "expenseForecast": "COGS ~38% of revenue; logistics ~12%.",
    "profitForecast": "Gross-positive from month 7; net-positive Y2.",
    "cashFlowForecast": "Monthly revenue-share payouts begin month 1 post-close.",
    "breakEven": "~month 16.",
    "investorReturns": "8% of monthly revenue, capped at 1.6x contribution, over 48 months.",
    "pitch": {
      "headline": "Packaging that comes back.",
      "short": "Returnable containers + deposit-return for independent grocers.",
      "full": "...",
      "faq": "...",
      "riskNote": "Deposit-return adoption depends on grocer onboarding speed."
    }
  },
  "risk": {
    "level": "MODERATE", "score": 68, "summary": "Execution and logistics risk; demand validated in pilot.",
    "keyRisks": [
      { "title": "Reverse-logistics cost", "severity": "high", "detail": "Return rates below 70% erode margin.", "mitigation": "Deposit sized to drive returns; route density targets." }
    ],
    "questionsForFounder": [ "What return rate does your pilot actually sustain?", "What is CAC per grocer?" ]
  }
}
```

---

## 6. Build checklist for 3JN Fund

- [ ] `NICHEFINDER_API_KEY` set in server env (same value Niche Finder holds); never in client/logs.
- [ ] `NICHEFINDER_URL` set to `https://nichefinderhq.com/connect/3jnfund/callback`.
- [ ] `GET /api/v1/partners/nichefinder/handoff/:token` — bearer-auth, constant-time key compare,
      returns RaisePack v1 on 200 and the exact 401 / 404 / 410(+reason) / 503 statuses.
- [ ] Handoff token: high-entropy, ≤4096 chars, one goal-reached raise, ≤1-year life, invalidated on
      disconnect/supersede. Minted only for goal-reached raises.
- [ ] Flow A page `GET /connect/nichefinder?return_to&state`: enforce `return_to` is https +
      `nichefinderhq.com`(or subdomain); echo `state` verbatim; return via
      `return_to?from=3jnfund&handoff=…&state=…` on approve, `return_to?error=access_denied&state=…`
      on cancel.
- [ ] Flow B button → `NICHEFINDER_URL?from=3jnfund&handoff=…` (+ optional UTM).
- [ ] On founder disconnect: start returning `410` (default/DISCONNECTED) for that token.

## 7. Done when

- A founder with a goal-reached raise can connect from either platform and lands on a Niche Finder
  venture pre-filled from the raise.
- Niche Finder can re-read the raise at any time for the latest figures.
- Disconnecting on 3JN Fund flips the endpoint to `410`, and Niche Finder reflects it.
- The shared key exists **only** in server environment variables on both sites.
