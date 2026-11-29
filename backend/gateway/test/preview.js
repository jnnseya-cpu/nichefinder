import './isolate-stores.js'; // never touch the live data/ files (must be first)
// QUICK PREVIEW test — the cheap teaser is charged like everything else: PAID
// ACU only. Welcome (free) ACU never funds it (nor any other generation).
// Verifies: a welcome-only wallet is refused (402), welcome is untouched; with
// paid ACU the fixed low price is charged from PAID (welcome untouched); and a
// full (non-preview) search still refuses a welcome-only wallet.
// Run: node test/preview.js
import fs from 'node:fs';

process.env.MOCK_AI = '1';
process.env.PORT = '18831';
process.env.STRIPE_SECRET_KEY = 'sk_test_preview';        // flips billing enforcement on
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_preview';
process.env.WALLET_STORE = '/tmp/preview-wallets.json';
process.env.WALLET_STORE_KEY = 'ab'.repeat(32);
process.env.ADMIN_API_KEY = 'adm_preview';
try { fs.unlinkSync(process.env.WALLET_STORE); } catch {}

const BASE = `http://127.0.0.1:${process.env.PORT}`;
let failures = 0;
const check = (name, cond, detail = '') => { if (cond) console.log(`  ✓ ${name}`); else { failures++; console.error(`  ✗ ${name} ${detail}`); } };

await import('../src/server.js');
await new Promise((r) => setTimeout(r, 300));
const ECO = globalThis.NF_ECONOMY;
const PRICE = ECO.COSTS.quick_preview;
const WELCOME = ECO.WELCOME_FREE;
const U = 'op_' + 'pv7k2m9x1q'.repeat(2);
const post = (body) => fetch(`${BASE}/v1/generate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const credit = (user, amount) => fetch(`${BASE}/v1/wallet/credit`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-admin-key': 'adm_preview' }, body: JSON.stringify({ user, amount }) });
const walletOf = async (u = U) => (await (await fetch(`${BASE}/v1/wallet?user=${u}`)).json());

console.log(`— a welcome-only wallet (0 paid, ${WELCOME} welcome) CANNOT run a quick preview —`);
let w = await walletOf();
check('fresh wallet has welcome ACU, 0 paid', w.free === WELCOME && w.paid === 0, JSON.stringify(w));
let res = await post({ user: U, preview: true, messages: [{ role: 'user', content: 'Quick niche idea for Lagos' }] });
check('preview on a welcome-only wallet is refused (402 — welcome never funds generation)', res.status === 402, `status=${res.status}`);
w = await walletOf();
check('welcome balance untouched by the refused preview', w.free === WELCOME && w.paid === 0, JSON.stringify(w));

console.log('— with PAID ACU the preview runs and is charged from paid (welcome untouched) —');
await credit(U, 100);
res = await post({ user: U, preview: true, messages: [{ role: 'user', content: 'Quick niche idea for Lagos' }] });
let body = await res.json();
check('preview succeeds', res.status === 200 && body.preview === true, JSON.stringify(body).slice(0, 140));
check(`preview charged the fixed price (${PRICE})`, body.charged === PRICE, `charged=${body.charged}`);
check('preview did NOT draw welcome ACU (no fromFree)', !body.fromFree, `fromFree=${body.fromFree}`);
w = await walletOf();
check('PAID balance dropped by the price, welcome untouched', w.paid === 100 - PRICE && w.free === WELCOME, JSON.stringify(w));

console.log('— a welcome-only wallet still cannot fund a full (non-preview) search —');
const U2 = 'op_' + 'zz3k2m9x1q'.repeat(2); // fresh: 100 welcome, 0 paid
res = await post({ user: U2, messages: [{ role: 'user', content: 'Full niche search' }], jsonSchema: { type: 'object' } });
check('full search on a welcome-only wallet is refused (402)', res.status === 402, `status=${res.status}`);
const w2 = await walletOf(U2);
check('welcome balance untouched by the refused search', w2.free === WELCOME && w2.paid === 0, JSON.stringify(w2));

console.log(failures === 0 ? '\nQUICK PREVIEW: all checks passed.' : `\n${failures} check(s) FAILED.`);
process.exit(failures ? 1 : 0);
