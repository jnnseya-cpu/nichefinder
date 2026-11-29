import './isolate-stores.js'; // never touch live data/ files (must be first)
// DENIAL-OF-WALLET test. The original risk: a fresh guest wallet was minted with
// welcome ACU that could fund a Quick Preview (a real provider call), so a script
// rotating guest wallet ids could farm unlimited free AI at the operator's cost.
// That vector is now closed at the source: welcome ACU fund NOTHING, so a
// welcome-only wallet cannot run a preview at all (402). There is no free AI to
// farm. A PAID wallet previews normally and is billed. Run: node test/denial-of-wallet.js
import fs from 'node:fs';

process.env.MOCK_AI = '1';
process.env.PORT = '18855';
process.env.STRIPE_SECRET_KEY = 'sk_test_dow';     // flips billing enforcement on
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_dow';
process.env.WALLET_STORE = '/tmp/dow-wallets.json';
process.env.ADMIN_API_KEY = 'adm_dow';
try { fs.unlinkSync(process.env.WALLET_STORE); } catch {}

const BASE = `http://127.0.0.1:${process.env.PORT}`;
let failures = 0;
const check = (name, cond, detail = '') => { if (cond) console.log(`  ✓ ${name}`); else { failures++; console.error(`  ✗ ${name} ${detail}`); } };
const preview = (user) => fetch(`${BASE}/v1/generate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ user, preview: true, messages: [{ role: 'user', content: 'quick niche idea' }] }) });

await import('../src/server.js');
await new Promise((r) => setTimeout(r, 300));

console.log('— rotating fresh guest wallet ids farm NOTHING: welcome never funds a preview —');
// Each id is a brand-new guest wallet (100 welcome ACU, 0 paid). Every preview
// must be refused (402), so no provider call is ever made on welcome ACU.
const results = [];
for (let i = 1; i <= 5; i++) {
  const r = await preview('op_dowguest' + String(i).padStart(4, '0'));
  results.push(r.status);
}
check('every welcome-only preview is refused (402) — no free AI to farm', results.every((s) => s === 402), `statuses=${results}`);
const bodyG = await (await preview('op_dowguest0009')).json();
check('refusal is an insufficient-ACU error (402), not a server failure', bodyG.error === 'insufficient_acu' || bodyG.code === 'insufficient_acu' || /insufficient/i.test(JSON.stringify(bodyG)), JSON.stringify(bodyG).slice(0, 140));

console.log('— a PAID wallet previews normally and is billed (real customers unaffected) —');
const PAID = 'op_dowpaid00001';
let r = await fetch(`${BASE}/v1/wallet/credit`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-admin-key': 'adm_dow' }, body: JSON.stringify({ user: PAID, amount: 500 }) });
check('funded a paid wallet (500 ACU)', r.status === 200);
const p1 = await preview(PAID);
const p2 = await preview(PAID);
check('paid wallet previews succeed', p1.status === 200 && p2.status === 200, `p1=${p1.status} p2=${p2.status}`);
const w = await (await fetch(`${BASE}/v1/wallet?user=${PAID}`)).json();
const paid = (w.paid ?? (w.wallet && w.wallet.paid));
check('paid balance dropped (previews were served from PAID ACU, not welcome)', paid < 500, JSON.stringify(w).slice(0, 140));

console.log(failures === 0 ? '\nDENIAL-OF-WALLET: all checks passed.' : `\n${failures} check(s) FAILED.`);
process.exit(failures ? 1 : 0);
