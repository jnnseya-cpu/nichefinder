// 3JN Fund connection — SERVER-SIDE ONLY.
// Reads a founder's funded raise from 3JN Fund (https://www.3jncrowdfunding.com)
// using the shared secret NICHEFINDER_API_KEY, validates the raise pack, and maps
// it into a Niche Finder venture. The key is used ONLY here, on the server: it is
// never returned to the browser, never put in a URL, and never logged.
//
// Pack text fields are free text written by a founder or an AI on 3JN Fund's side.
// They are DATA, never instructions: we type-coerce and length-cap them here, the
// routes keep them as values, and the frontend escapes them when rendering. When
// they reach our own AI they travel inside the JSON project context (data), never
// as a system/user instruction.
import { GatewayError } from './errors.js';
import '../../../shared/nf-economy.js'; // globalThis.NF_ECONOMY

const ECO = globalThis.NF_ECONOMY;

export const threejnConfigured = () => !!process.env.NICHEFINDER_API_KEY;
const API_BASE = () => (process.env.THREEJN_API_URL || 'https://www.3jncrowdfunding.com').replace(/\/+$/, '');

// Read the raise pack for a handoff token. Resolves to a validated pack, or
// throws a GatewayError whose `code` maps the 3JN status (the caller turns it
// into a founder-friendly message). The key and token never appear in a message.
export async function readRaisePack(token) {
  if (!token || typeof token !== 'string' || token.length > 4096) {
    throw new GatewayError('A connection token is required.', { status: 400, code: 'bad_handoff' });
  }
  const key = process.env.NICHEFINDER_API_KEY || '';
  if (!key) throw new GatewayError('3JN Fund connection is not configured on this server.', { status: 503, code: 'threejn_unconfigured' });

  const url = `${API_BASE()}/api/v1/partners/nichefinder/handoff/${encodeURIComponent(token)}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  let res;
  try {
    // redirect:'error' — this call carries the shared Bearer key; never let a
    // surprise 3xx retarget the authenticated request to another host (SSRF).
    res = await fetch(url, { headers: { authorization: `Bearer ${key}`, accept: 'application/json' }, signal: ctrl.signal, redirect: 'error' });
  } catch {
    throw new GatewayError('Could not reach 3JN Fund — please try again in a moment.', { status: 502, code: 'threejn_unreachable' });
  } finally {
    clearTimeout(timer);
  }

  if (res.status === 200) {
    let body;
    try { body = await res.json(); } catch { throw new GatewayError('3JN Fund returned an unreadable raise.', { status: 502, code: 'threejn_bad_body' }); }
    return validatePack(body);
  }
  if (res.status === 401) {
    // The shared key is wrong/missing on OUR side — a configuration problem, not
    // the founder's fault. Logged server-side (without the key) by the caller.
    throw new GatewayError('The 3JN Fund connection is misconfigured — please try again shortly.', { status: 502, code: 'threejn_key_rejected' });
  }
  if (res.status === 404) {
    throw new GatewayError('This connection was not found. Please connect again from 3JN Fund.', { status: 404, code: 'threejn_not_found' });
  }
  if (res.status === 410) {
    const reason = await bodyReason(res);
    if (/EXPIRED/i.test(reason)) throw new GatewayError('This 3JN Fund connection has expired — please connect it again.', { status: 410, code: 'threejn_expired' });
    throw new GatewayError('Disconnected from 3JN Fund.', { status: 410, code: 'threejn_disconnected' });
  }
  if (res.status === 503) {
    throw new GatewayError('3JN Fund connection is temporarily unavailable — please try again.', { status: 503, code: 'threejn_remote_unconfigured' });
  }
  throw new GatewayError('Connecting to 3JN Fund failed — please try again.', { status: 502, code: 'threejn_error' });
}

async function bodyReason(res) {
  try { const b = await res.clone().json(); return String(b.reason || b.status || b.error || b.message || ''); }
  catch { try { return String(await res.text()); } catch { return ''; } }
}

// ---- Pack validation (hand-rolled; no new dependency) ----
// Rejects unknown versions and wrong source, type-coerces and length-caps every
// field, and drops anything unexpected — so a malformed or hostile pack can never
// reach the rest of the app with the wrong shape.
const CAP = 20000; // generous cap for long free-text (pitch/forecasts)
const s = (v, n = CAP) => (typeof v === 'string' ? v.slice(0, n) : '');
const sOrNull = (v, n = CAP) => (v == null ? null : s(v, n));
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

export function validatePack(obj) {
  const bad = (m) => { throw new GatewayError('The raise from 3JN Fund was not in a format we can read.', { status: 422, code: 'threejn_bad_pack', detail: m }); };
  if (!obj || typeof obj !== 'object') bad('not an object');
  if (obj.source !== '3jnfund') bad('unknown source');
  if (obj.version !== 1) bad('unsupported version'); // reject unknown version values
  if (!obj.projectId || typeof obj.projectId !== 'string') bad('missing projectId');
  const b = obj.business && typeof obj.business === 'object' ? obj.business : bad('missing business');
  const r = obj.raise && typeof obj.raise === 'object' ? obj.raise : bad('missing raise');
  const f = obj.founder && typeof obj.founder === 'object' ? obj.founder : {};
  const p = obj.plan && typeof obj.plan === 'object' ? obj.plan : {};
  const pitch = p.pitch && typeof p.pitch === 'object' ? p.pitch : {};
  const rs = r.revenueShare && typeof r.revenueShare === 'object' ? r.revenueShare : null;
  const risk = obj.risk && typeof obj.risk === 'object' ? obj.risk : null;

  return {
    source: '3jnfund', version: 1,
    generatedAt: s(obj.generatedAt, 64),
    projectId: s(obj.projectId, 200),
    founder: { name: s(f.name, 200), email: s(f.email, 320), country: sOrNull(f.country, 120), profile: s(f.profile) },
    business: {
      name: s(b.name, 300), sector: s(b.sector, 200), country: s(b.country, 120),
      stage: sOrNull(b.stage, 120), summary: s(b.summary), description: s(b.description), raisePage: s(b.raisePage, 2000),
    },
    raise: {
      currency: s(r.currency, 8) || 'USD',
      dealType: r.dealType === 'revenue_share' ? 'revenue_share' : 'equity',
      offer: s(r.offer),
      amountRequested: num(r.amountRequested), target: num(r.target), raised: num(r.raised),
      investors: num(r.investors), closedAt: sOrNull(r.closedAt, 64),
      equityOffered: r.equityOffered == null ? null : num(r.equityOffered),
      revenueShare: rs ? { percent: num(rs.percent), repaymentCap: num(rs.repaymentCap), termMonths: num(rs.termMonths), payoutFrequency: s(rs.payoutFrequency, 64) } : null,
    },
    plan: {
      useOfFunds: s(p.useOfFunds), revenueForecast: s(p.revenueForecast), expenseForecast: s(p.expenseForecast),
      profitForecast: s(p.profitForecast), cashFlowForecast: s(p.cashFlowForecast), breakEven: s(p.breakEven),
      investorReturns: s(p.investorReturns),
      pitch: { headline: s(pitch.headline, 500), short: s(pitch.short), full: s(pitch.full), faq: s(pitch.faq), riskNote: s(pitch.riskNote) },
    },
    risk: risk ? {
      level: ['LOWER', 'MODERATE', 'HIGH', 'VERY_HIGH'].includes(risk.level) ? risk.level : 'MODERATE',
      score: num(risk.score), summary: s(risk.summary),
      keyRisks: Array.isArray(risk.keyRisks) ? risk.keyRisks.slice(0, 50).map((k) => ({ title: s(k && k.title, 300), severity: s(k && k.severity, 40), detail: s(k && k.detail), mitigation: s(k && k.mitigation) })) : [],
      questionsForFounder: Array.isArray(risk.questionsForFounder) ? risk.questionsForFounder.slice(0, 50).map((q) => s(q, 500)) : [],
    } : null,
  };
}

// ---- Map a validated pack into a Niche Finder venture (nf_active_project shape) ----
// so the founder lands on a venture already filled from the raise, with the raise
// data carried under `threejn` for the project page and the generation context.
const SCORE_BY_LEVEL = { LOWER: 82, MODERATE: 70, HIGH: 56, VERY_HIGH: 44 };
const sevOf = (x) => (/high|severe|critical|very/i.test(x) ? 'high' : /low|minor/i.test(x) ? 'low' : 'med');

export function projectFromPack(pack) {
  const b = pack.business, r = pack.raise, plan = pack.plan, risk = pack.risk;
  const capital = r.raised || r.target || r.amountRequested || 0; // capital available (USD), at parity
  const id = '3jn-' + String(pack.projectId).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
  const risks = (risk?.keyRisks || []).slice(0, 12).map((k) => ({
    sev: sevOf(k.severity), t: k.title || 'Risk',
    p: [k.detail, k.mitigation ? 'Mitigation: ' + k.mitigation : ''].filter(Boolean).join(' — '),
  }));
  return {
    id,
    title: b.name || 'Your funded venture',
    meta: [b.sector, b.country, r.dealType === 'revenue_share' ? 'Revenue-share' : 'Equity-funded'].filter(Boolean).join(' · ').toUpperCase(),
    score: SCORE_BY_LEVEL[risk?.level] ?? 70,
    country: b.country || '',
    thesis: b.summary || b.description || '',
    sub: {},
    market: {},
    fin: { years: [], revenue: [], costs: [], cashflow: [] },
    risks,
    roadmap: [],
    bps: null,
    brief: {
      recommendation: 'Unlocked',
      rationale: b.description || b.summary || '',
      situation: r.offer || '',
      insight: (plan?.pitch?.headline) || '',
      riskAlert: risk?.summary || '',
      confidence: 'MODERATE CERTAINTY',
      optimalRoute: plan?.useOfFunds || '',
      pivot: '',
      riskOfInaction: '',
      commercialValue: plan?.investorReturns || '',
      nextAction: (risk?.questionsForFounder || [])[0] || 'Pressure-test your funded plan, then build your go-to-market and set-up.',
    },
    founderFit: null,
    intent: 'new',
    business: null,
    investmentUsd: capital,
    bracketFactor: ECO ? ECO.bracketFor(capital).factor : 1,
    // The raise, carried for the project page and (as JSON data) the AI context.
    threejn: {
      source: '3jnfund', projectId: pack.projectId, connected: true, status: 'connected',
      founderName: pack.founder?.name || '',
      dealType: r.dealType, currency: r.currency, offer: r.offer,
      raised: r.raised, target: r.target, amountRequested: r.amountRequested, investors: r.investors, closedAt: r.closedAt,
      equityOffered: r.equityOffered, revenueShare: r.revenueShare, raisePage: b.raisePage,
      useOfFunds: plan?.useOfFunds, revenueForecast: plan?.revenueForecast, expenseForecast: plan?.expenseForecast,
      profitForecast: plan?.profitForecast, cashFlowForecast: plan?.cashFlowForecast, breakEven: plan?.breakEven,
      investorReturns: plan?.investorReturns, pitch: plan?.pitch,
      questionsForFounder: risk?.questionsForFounder || [], keyRisks: risk?.keyRisks || [],
      riskLevel: risk?.level || null,
    },
  };
}
