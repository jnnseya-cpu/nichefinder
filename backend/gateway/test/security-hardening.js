// SECURITY HARDENING test — proves the fixes from the full-system security audit
// stay closed:
//   1. Malformed-percent-encoding DoS: a bad "%" in the URL returns a clean
//      response instead of hanging the socket (safeDecode + handler safety net).
//   2. Admin escalation: self-service signup of the reserved ADMIN_EMAIL is
//      refused and never grants the admin role.
//   3. Wallet/doc IDOR: account-scoped reads require the owner's bearer session
//      (secure default), and another account's token can't read them.
//   4. Clawback-during-hold: a refund landing while a reservation is open never
//      inflates spendable or drives the balance negative.
// Run: node test/security-hardening.js   (exits non-zero on any failure)
import crypto from 'node:crypto';
import fs from 'node:fs';

process.env.MOCK_AI = '1';
process.env.PORT = '18896';
process.env.WALLET_STORE_KEY = 'cd'.repeat(32);
process.env.WALLET_STORE = '/tmp/sec-wallets.json';
process.env.AUTH_STORE = '/tmp/sec-auth.json';
process.env.DOCS_STORE = '/tmp/sec-docs.json';
process.env.SEARCH_STORE = '/tmp/sec-search.json';
process.env.BUNDLES_STORE = '/tmp/sec-bundles.json';
process.env.CONNECT_STORE = '/tmp/sec-connections.json';
process.env.LEADS_STORE = '/tmp/sec-leads.jsonl';
process.env.SENTINEL_LOG = '/tmp/sec-sentinel.jsonl';
process.env.MAINT_FLAG = '/tmp/sec-maint.flag';
process.env.ADMIN_EMAIL = 'admin@sec.test';
process.env.ADMIN_PASSWORD = 'adminpass123';
// Billing enforced (ALLOW_FREE_AI unset) so the session-binding gate is active.
delete process.env.ALLOW_FREE_AI;
delete process.env.REQUIRE_WALLET_SESSION; // exercise the SECURE DEFAULT (binding on)
for (const f of [process.env.WALLET_STORE, process.env.AUTH_STORE, process.env.DOCS_STORE, process.env.SEARCH_STORE, process.env.BUNDLES_STORE, process.env.CONNECT_STORE, process.env.LEADS_STORE, process.env.SENTINEL_LOG, process.env.MAINT_FLAG]) { try { fs.unlinkSync(f); } catch {} }

const BASE = `http://127.0.0.1:${process.env.PORT}`;
let failures = 0;
const check = (name, cond, detail = '') => {
  if (cond) console.log(`  ✓ ${name}`);
  else { failures++; console.error(`  ✗ ${name} ${detail}`); }
};

await import('../src/server.js');
const { reserve, settleHold, clawback, grant, getWallet } = await import('../src/wallet.js');
await new Promise((r) => setTimeout(r, 300));

const post = (path, body, headers = {}) =>
  fetch(BASE + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
const getJson = (path, headers = {}) => fetch(BASE + path, { headers });
function lzbits(hex) { let bits = 0; for (const ch of hex) { const v = parseInt(ch, 16); if (v === 0) { bits += 4; continue; } bits += Math.clz32(v) - 28; break; } return bits; }
async function humanProof() {
  const ch = await (await fetch(BASE + '/v1/human/challenge')).json();
  let n = 0;
  for (;;) { if (lzbits(crypto.createHash('sha256').update(ch.challenge + n).digest('hex')) >= ch.difficulty) break; n++; }
  return { challenge: ch.challenge, nonce: String(n) };
}

console.log('— malformed percent-encoding does NOT hang the server (DoS fix) —');
for (const bad of ['/v1/health?x=%', '/%', '/%zz', '/foo%E0%A4', '/search?q=%ff']) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 4000);
  let status = 0, hung = false;
  try { status = (await fetch(BASE + bad, { signal: ctrl.signal })).status; }
  catch { hung = true; }
  finally { clearTimeout(timer); }
  check(`"${bad}" gets a real response (no hang)`, !hung && Number.isInteger(status) && status > 0, hung ? 'TIMED OUT (socket hung)' : `status=${status}`);
}

console.log('— admin escalation via self-service signup is refused —');
let res = await post('/v1/auth/signup', { email: 'admin@sec.test', password: 'tryadmin123', ...(await humanProof()) });
const body = await res.json();
check('signup of the reserved ADMIN_EMAIL refused (409 email_reserved)', res.status === 409 && body.error === 'email_reserved', JSON.stringify(body));

console.log('— account wallet / documents require the owner session (IDOR fix) —');
res = await post('/v1/auth/signup', { email: 'victim@sec.test', password: 'victimpass1', ...(await humanProof()) });
const victim = await res.json();
res = await post('/v1/auth/signup', { email: 'attacker@sec.test', password: 'attackerpass1', ...(await humanProof()) });
const attacker = await res.json();

res = await getJson('/v1/wallet?user=' + victim.user.userId); // no bearer at all
check('wallet read with NO session refused (403 not_wallet_owner)', res.status === 403 && (await res.json()).error === 'not_wallet_owner', String(res.status));
res = await getJson('/v1/wallet?user=' + victim.user.userId, { authorization: 'Bearer ' + attacker.token }); // another account's token
check('wallet read with ANOTHER account token refused (403)', res.status === 403, String(res.status));
res = await getJson('/v1/wallet?user=' + victim.user.userId, { authorization: 'Bearer ' + victim.token }); // the owner
check('wallet read with the OWNER session succeeds (200)', res.status === 200, String(res.status));
res = await getJson('/v1/documents?user=' + victim.user.userId + '&project=p', { authorization: 'Bearer ' + attacker.token });
check('documents read with another account token refused (403)', res.status === 403, String(res.status));

console.log('— guest wallet (no account) stays capability-only (no breakage) —');
const guest = 'op_' + 'guest0000000001';
res = await getJson('/v1/wallet?user=' + guest); // no bearer — guest ids are the bearer
check('guest wallet read works without a session (200)', res.status === 200, String(res.status));

console.log('— clawback during an open hold never inflates spendable —');
const u = 'op_clawtest00000001';
grant({ user: u, amount: 200, reason: 'seed' });                   // paid 200
reserve({ user: u, amount: 125, key: 'hold_claw_1' });             // hold 125 (open)
clawback({ user: u, amount: 200, reason: 'refund', idempotencyKey: 'rf_claw_1' }); // refund while held
settleHold({ user: u, key: 'hold_claw_1', actual: 125, label: 'gen', action: 'generation' }); // settle the (now stale) hold
let w = getWallet(u);
check('balance not negative after clawback+settle', w.paid >= 0 && w.held >= 0, JSON.stringify(w));
check('spendable not inflated (≤ paid)', w.spendable <= w.paid + (w.free || 0), JSON.stringify(w));
grant({ user: u, amount: 1000, reason: 'top-up' });                // fresh top-up
w = getWallet(u);
check('after a 1000 top-up, spendable is exactly 1000 (no phantom ACU)', w.paid === 1000 && (w.paid - w.held) === 1000, JSON.stringify(w));

console.log(failures === 0 ? '\nSECURITY HARDENING: all checks passed.' : `\n${failures} check(s) FAILED.`);
process.exit(failures ? 1 : 0);
