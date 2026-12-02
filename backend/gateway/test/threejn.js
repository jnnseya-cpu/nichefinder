// 3JN FUND CONNECT test. A mock 3JN Fund serves the handoff endpoint; the gateway
// connects a funded raise via both flows and handles every status. Verifies:
//   - Flow A (from Niche Finder): start → CSRF state + cookie → complete imports
//   - Flow B (from 3JN): stash the token → sign in → complete imports
//   - bad state is refused (403); the shared key never reaches a response or the
//     client bundle; the handoff token is never returned to the client
//   - wrong key (401), unknown token (404), disconnected/expired (410), 503
//   - connecting the same raise twice updates ONE venture (match on projectId)
//   - refresh picks up new figures; a 410 marks the venture disconnected but keeps it
// Run: node test/threejn.js
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
process.env.MOCK_AI = '1';
process.env.PORT = '18866';
process.env.NICHEFINDER_API_KEY = 'sk_test_3jn_shared_secret_do_not_leak_8675309';
process.env.WALLET_STORE_KEY = 'ab'.repeat(32); // 64 hex → token encrypted at rest
process.env.PUBLIC_BASE_URL = 'https://nichefinderhq.com';
process.env.CONNECT_REFRESH = '0';
for (const [k, v] of Object.entries({ CONNECT_STORE: 'connections', AUTH_STORE: 'auth', WALLET_STORE: 'wallets', DOCS_STORE: 'docs', REFERRALS_STORE: 'referrals' })) {
  process.env[k] = `/tmp/3jn-${v}.${process.pid}.json`; try { fs.unlinkSync(process.env[k]); } catch {}
}

const KEY = process.env.NICHEFINDER_API_KEY;
let failures = 0;
const check = (n, c, d = '') => { if (c) console.log(`  ✓ ${n}`); else { failures++; console.error(`  ✗ ${n} ${d}`); } };

// ---- mock 3JN Fund ----
const mockState = { disconnect: new Set() };
const pack = (projectId, raised, dealType = 'equity') => ({
  source: '3jnfund', version: 1, generatedAt: '2026-01-01T00:00:00Z', projectId,
  founder: { name: 'Ada Founder', email: 'ada@founder.test', country: 'United Kingdom', profile: 'Repeat founder.' },
  business: { name: 'GreenKit', sector: 'CleanTech', country: 'United Kingdom', stage: 'seed', summary: 'Solar kits for off-grid homes.', description: 'We make and sell modular solar kits.', raisePage: 'https://www.3jncrowdfunding.com/raise/greenkit' },
  raise: { currency: 'USD', dealType, offer: dealType === 'equity' ? '8% equity' : '5% of revenue', amountRequested: 100000, target: 100000, raised, investors: 42, closedAt: '2026-01-01', equityOffered: dealType === 'equity' ? 8 : null, revenueShare: dealType === 'revenue_share' ? { percent: 5, repaymentCap: 1.5, termMonths: 36, payoutFrequency: 'monthly' } : null },
  plan: { useOfFunds: 'Inventory + marketing.', revenueForecast: 'Y1 120k…', expenseForecast: 'Y1 90k…', profitForecast: '…', cashFlowForecast: '…', breakEven: 'month 14', investorReturns: '…', pitch: { headline: 'Power for the next billion', short: 's', full: 'f', faq: 'q', riskNote: 'n' } },
  risk: { level: 'MODERATE', score: 58, summary: 'Supply chain is the main risk.', keyRisks: [{ title: 'Supplier concentration', severity: 'high', detail: 'One supplier', mitigation: 'Add a second' }], questionsForFounder: ['Who is your second supplier?'] },
});
const mock = http.createServer((req, res) => {
  const m = /\/api\/v1\/partners\/nichefinder\/handoff\/(.+)$/.exec(req.url);
  const token = m ? decodeURIComponent(m[1]) : '';
  const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
  if (token === 'badkey') return send(401, { error: 'unauthorized' });
  if ((req.headers.authorization || '') !== `Bearer ${KEY}`) return send(401, { error: 'unauthorized' });
  if (mockState.disconnect.has(token)) return send(410, { reason: 'DISCONNECTED' });
  if (token === 'good') return send(200, pack('RAISE1', 120000, 'equity'));
  if (token === 'again') return send(200, pack('RAISE1', 130000, 'equity')); // same raise, newer figure
  if (token === 'dc') return send(200, pack('RAISE_DC', 90000, 'equity'));
  if (token === 'flowb') return send(200, pack('RAISE_B', 70000, 'revenue_share'));
  if (token === 'unknown') return send(404, { error: 'not_found' });
  if (token === 'disconnected') return send(410, { reason: 'DISCONNECTED' });
  if (token === 'expired') return send(410, { reason: 'EXPIRED' });
  if (token === 'remote503') return send(503, { error: 'unconfigured' });
  return send(404, { error: 'not_found' });
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
process.env.THREEJN_API_URL = `http://127.0.0.1:${mock.address().port}`;

await import('../src/server.js');
await new Promise((r) => setTimeout(r, 300));
const BASE = `http://127.0.0.1:${process.env.PORT}`;

// ---- helpers ----
const lzbits = (hex) => { let b = 0; for (const c of hex) { const v = parseInt(c, 16); if (v === 0) { b += 4; continue; } b += Math.clz32(v) - 28; break; } return b; };
async function humanProof() { const ch = await (await fetch(`${BASE}/v1/human/challenge`)).json(); let n = 0; for (;;) { if (lzbits(crypto.createHash('sha256').update(ch.challenge + n).digest('hex')) >= ch.difficulty) break; n++; } return { challenge: ch.challenge, nonce: String(n) }; }
const jpost = (p, body, headers = {}) => fetch(BASE + p, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
const jget = (p, headers = {}) => fetch(BASE + p, { headers });
const cookieOf = (res) => { const sc = res.headers.get('set-cookie') || ''; return sc.split(';')[0]; }; // nf3jn_flow=<id>

// ---- sign up a founder (bot-gated) ----
const signup = await (await jpost('/v1/auth/signup', { email: 'ada@founder.test', password: 'strongpassword1', ...(await humanProof()) })).json();
const AUTH = { authorization: 'Bearer ' + signup.token };
check('founder account created', !!signup.token && /^op_/.test(signup.user.userId || ''), JSON.stringify(signup).slice(0, 120));

// ================= Flow A =================
console.log('— Flow A: start → CSRF state + cookie → complete imports the raise —');
let res = await jpost('/v1/connect/3jnfund/start', {}, AUTH);
let startBody = await res.json();
const cookieA = cookieOf(res);
const stateA = new URL(startBody.redirectUrl).searchParams.get('state');
check('start returns a 3JN redirect URL with return_to on nichefinderhq.com + state', res.status === 200 &&
  startBody.redirectUrl.startsWith(process.env.THREEJN_API_URL + '/connect/nichefinder') &&
  decodeURIComponent(new URL(startBody.redirectUrl).searchParams.get('return_to')) === 'https://nichefinderhq.com/connect/3jnfund/callback' &&
  !!stateA, startBody.redirectUrl);
check('start set an httpOnly flow cookie (state is NOT in the cookie value)', /^nf3jn_flow=/.test(cookieA) && !cookieA.includes(stateA), cookieA);

res = await jpost('/v1/connect/3jnfund/complete', { handoff: 'good', state: stateA }, { ...AUTH, cookie: cookieA });
let completeA = await res.json();
check('complete imports the venture (200)', res.status === 200 && completeA.ok === true, JSON.stringify(completeA).slice(0, 140));
check('venture is built from the raise (title + capital + deal terms)', completeA.project && completeA.project.title === 'GreenKit' && completeA.project.investmentUsd === 120000 && completeA.project.threejn.dealType === 'equity', JSON.stringify(completeA.project && { t: completeA.project.title, cap: completeA.project.investmentUsd }));
check('response never contains the shared key', !JSON.stringify(completeA).includes(KEY));
check('response never contains the handoff token', !JSON.stringify(completeA).includes('"good"') && !/\bgood\b/.test(JSON.stringify(completeA.project && completeA.project.threejn || {})));

console.log('— Flow A: a wrong CSRF state is refused —');
res = await jpost('/v1/connect/3jnfund/start', {}, AUTH);
const cookieBad = cookieOf(res);
res = await jpost('/v1/connect/3jnfund/complete', { handoff: 'good', state: 'WRONG-STATE' }, { ...AUTH, cookie: cookieBad });
check('mismatched state refused (403 bad_state)', res.status === 403 && (await res.json()).error === 'bad_state', `status=${res.status}`);

// ================= Flow B =================
console.log('— Flow B: stash the token → (sign in) → complete imports —');
res = await jpost('/v1/connect/3jnfund/stash', { handoff: 'flowb' });
const cookieB = cookieOf(res);
check('stash accepts the token and sets the flow cookie (no auth needed)', res.status === 200 && /^nf3jn_flow=/.test(cookieB));
res = await jpost('/v1/connect/3jnfund/complete', {}, { ...AUTH, cookie: cookieB });
let completeB = await res.json();
check('complete (flow B) imports the venture for the signed-in founder', res.status === 200 && completeB.ok === true && completeB.project.threejn.dealType === 'revenue_share', JSON.stringify(completeB).slice(0, 120));

// ================= status table =================
console.log('— status handling: 401 / 404 / 410 / 503 —');
const connectWith = async (handoff) => { const r1 = await jpost('/v1/connect/3jnfund/stash', { handoff }); return jpost('/v1/connect/3jnfund/complete', {}, { ...AUTH, cookie: cookieOf(r1) }); };
res = await connectWith('badkey'); let b = await res.json();
check('wrong key → friendly failure, key not leaked (threejn_key_rejected)', b.error === 'threejn_key_rejected' && !JSON.stringify(b).includes(KEY), JSON.stringify(b));
res = await connectWith('unknown'); b = await res.json();
check('unknown token → 404 "connect again from 3JN Fund"', res.status === 404 && b.error === 'threejn_not_found', JSON.stringify(b));
res = await connectWith('disconnected'); b = await res.json();
check('410 DISCONNECTED surfaced', res.status === 410 && b.error === 'threejn_disconnected', JSON.stringify(b));
res = await connectWith('expired'); b = await res.json();
check('410 EXPIRED surfaced', res.status === 410 && b.error === 'threejn_expired', JSON.stringify(b));
res = await connectWith('remote503'); b = await res.json();
check('503 → friendly retry', res.status === 503, JSON.stringify(b));

// ================= same raise twice =================
console.log('— connecting the same raise again updates ONE venture (match on projectId) —');
await connectWith('again'); // RAISE1 again, raised 130000
res = await jget('/v1/connect/3jnfund/ventures', AUTH);
let ventures = (await res.json()).ventures;
const raise1 = ventures.filter((v) => v.projectId === 'RAISE1');
check('still exactly one venture for RAISE1', raise1.length === 1, JSON.stringify(ventures.map((v) => v.projectId)));
res = await jget('/v1/connect/3jnfund/venture?projectId=RAISE1', AUTH);
check('its figures were updated to the latest (raised 130000)', (await res.json()).project.investmentUsd === 130000);
check('the ventures listing never contains a token', !JSON.stringify(ventures).includes('good') && !JSON.stringify(ventures).includes('again'));

// ================= refresh + disconnect =================
console.log('— refresh picks up new figures; a 410 marks disconnected and keeps the work —');
await connectWith('dc'); // RAISE_DC
mockState.disconnect.add('dc'); // the founder disconnects on 3JN
res = await jpost('/v1/connect/3jnfund/refresh', { projectId: 'RAISE_DC' }, AUTH);
b = await res.json();
check('refresh on a disconnected raise marks it disconnected (not an error)', res.status === 200 && b.status === 'disconnected', JSON.stringify(b));
res = await jget('/v1/connect/3jnfund/venture?projectId=RAISE_DC', AUTH);
check('the venture (the founder\'s work) is kept after disconnect', res.status === 200 && (await res.json()).status === 'disconnected');

// ================= token encrypted at rest + not in client bundle =================
console.log('— the token is encrypted at rest and the key is never in the client —');
await new Promise((r) => setTimeout(r, 250)); // let the store's debounced persist flush to disk
const onDisk = fs.readFileSync(process.env.CONNECT_STORE, 'utf8');
check('stored connections never contain a plaintext token', !onDisk.includes('"good"') && !onDisk.includes('flowb') && onDisk.includes('NFE1:'), 'has NFE1 envelope: ' + onDisk.includes('NFE1:'));
check('the shared key is never written to the connection store', !onDisk.includes(KEY));
// The frontend must never reference the server-only key.
let frontendHits = 0;
const scan = (dir) => { for (const f of fs.readdirSync(dir)) { const fp = path.join(dir, f); const st = fs.statSync(fp); if (st.isDirectory()) scan(fp); else if (/\.(html|js|css)$/.test(f)) { if (fs.readFileSync(fp, 'utf8').includes('NICHEFINDER_API_KEY')) { frontendHits++; console.error('    key referenced in', fp); } } } };
try { scan(path.join(HERE, '../../../frontend')); } catch {}
check('NICHEFINDER_API_KEY appears in NO client/frontend file', frontendHits === 0);

mock.close();
console.log(failures === 0 ? '\n3JN FUND CONNECT: all checks passed.' : `\n${failures} check(s) FAILED.`);
process.exit(failures ? 1 : 0);
