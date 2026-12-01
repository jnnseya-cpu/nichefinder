// GRACEFUL-DRAIN test — a restart (deploy or admin) must let an in-flight
// generation finish instead of killing it. Spawns the REAL gateway, starts a
// slow generation, sends SIGTERM mid-flight, and verifies: the active request
// still completes (200), new connections are refused, and the process exits 0
// once the drain finishes. This is the fix for "no results after a deploy".
// Run: node test/graceful-drain.js
import { spawn } from 'node:child_process';
import path from 'node:path';

const PORT = 18877;
const BASE = `http://127.0.0.1:${PORT}`;
let failures = 0;
const check = (n, c, d = '') => { if (c) console.log(`  ✓ ${n}`); else { failures++; console.error(`  ✗ ${n} ${d}`); } };

const env = {
  ...process.env,
  MOCK_AI: '1', PORT: String(PORT), ALLOW_FREE_AI: '1', // billing off — the test is about draining, not metering
  MOCK_DELAY_MS: '2500',        // each generation "runs" ~2.5s
  SHUTDOWN_DRAIN_MS: '15000',   // allow the drain to finish
  WALLET_STORE: '/tmp/gd-wallets.json', AUTH_STORE: '/tmp/gd-auth.json', DOCS_STORE: '/tmp/gd-docs.json',
};
// Spawn the real gateway (cwd = backend/gateway, same as `npm test`).
const srv = spawn(process.execPath, ['src/server.js'], { cwd: path.resolve('.'), env, stdio: ['ignore', 'pipe', 'pipe'] });
let exitCode = null, exitSignal = null;
srv.on('exit', (code, sig) => { exitCode = code; exitSignal = sig; });
srv.stderr.on('data', () => {}); // swallow

// Wait until it is listening.
await new Promise((resolve, reject) => {
  const to = setTimeout(() => reject(new Error('server did not start in time')), 8000);
  srv.stdout.on('data', (b) => { if (String(b).includes('listening on')) { clearTimeout(to); resolve(); } });
});

// Start a slow generation (billing off → no wallet needed).
const t0 = Date.now();
const genP = fetch(`${BASE}/v1/generate`, {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ user: 'op_drainuser0001', messages: [{ role: 'user', content: 'slow generation' }] }),
}).then(async (r) => ({ ok: r.ok, status: r.status, text: await r.text() })).catch((e) => ({ error: e.message }));

// Mid-flight, send SIGTERM (as `systemctl restart` does).
await new Promise((r) => setTimeout(r, 600));
check('generation is still in flight when SIGTERM is sent', exitCode === null, `process exited early code=${exitCode} sig=${exitSignal}`);
srv.kill('SIGTERM');

// The in-flight request must STILL complete (drained, not reset mid-stream).
const res = await genP;
check('in-flight generation completed despite SIGTERM (not killed)', res.ok === true && res.status === 200, JSON.stringify(res).slice(0, 160));
check('it ran to full length (not cut short)', (Date.now() - t0) >= 2000, 'elapsed=' + (Date.now() - t0));

// New connections are refused once draining (server stopped accepting).
const after = await fetch(`${BASE}/v1/health`).then((r) => ({ status: r.status })).catch((e) => ({ error: e.message }));
check('new connections are refused during/after drain', !!after.error || after.status >= 500, JSON.stringify(after));

// Once the drain finished, the process exits cleanly.
await new Promise((r) => setTimeout(r, 1500));
check('process exited 0 after the drain completed', exitCode === 0, `code=${exitCode} sig=${exitSignal}`);

try { srv.kill('SIGKILL'); } catch {}
console.log(failures === 0 ? '\nGRACEFUL DRAIN: all checks passed.' : `\n${failures} check(s) FAILED.`);
process.exit(failures ? 1 : 0);
