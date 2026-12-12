// 3JN Fund connections — per account, keyed by the raise's stable projectId so
// connecting the same raise twice updates ONE venture. The handoff token is the
// credential we re-read the raise with, so it is ENCRYPTED AT REST (AES-256-GCM,
// WALLET_STORE_KEY — the same envelope the wallet store uses); it is never
// returned to the browser or included in a listing. Mirrors docstore/searchstore.
import fs from 'node:fs';
import path from 'node:path';
import { GatewayError } from './errors.js';
import { encryptStore, decryptStore } from './wallet.js';

const STORE_PATH = process.env.CONNECT_STORE || path.join(process.cwd(), 'data', 'connections.json');
const CAP_RE = /^op_[a-z0-9]{10,}$/;
const MAX_PER_USER = 50;

// Detect whether token encryption is available; warn loudly if not (the token is
// a bearer secret — in production WALLET_STORE_KEY must be set).
const ENCRYPTED = (() => { try { return encryptStore('probe').startsWith('NFE1:'); } catch { return false; } })();
if (!ENCRYPTED) console.warn('[connectstore] WALLET_STORE_KEY not set — 3JN Fund tokens are NOT encrypted at rest. Set it before connecting real raises.');

// NEVER persist the handoff token in plaintext. It is a live bearer credential
// for re-reading the raise, so without encryption we DROP it (the initial import
// still succeeds; only background/manual refresh is disabled until
// WALLET_STORE_KEY is set) rather than writing a secret to disk in the clear.
function packToken(token) {
  if (!ENCRYPTED) return null;
  try { return encryptStore(token); } catch { return null; }
}
function unpackToken(stored) {
  if (typeof stored !== 'string') return null;
  if (stored.startsWith('NFE1:')) { try { return decryptStore(stored); } catch { return null; } }
  return stored;
}

let store = load();
let timer = null;
function load() { try { return JSON.parse(fs.readFileSync(STORE_PATH, 'utf8')); } catch { return { connections: {} }; } }
function persist() {
  if (timer) return;
  timer = setTimeout(() => {
    timer = null;
    try { fs.mkdirSync(path.dirname(STORE_PATH), { recursive: true }); const tmp = `${STORE_PATH}.tmp`; fs.writeFileSync(tmp, JSON.stringify(store)); fs.renameSync(tmp, STORE_PATH); }
    catch (err) { console.error('[connectstore] persist failed:', err.message); }
  }, 50);
}
export function flushConnections() { if (timer) { clearTimeout(timer); timer = null; } try { fs.mkdirSync(path.dirname(STORE_PATH), { recursive: true }); fs.writeFileSync(STORE_PATH, JSON.stringify(store)); } catch { /* best effort */ } }
export function _resetConnections() { store = { connections: {} }; }

function requireCap(user) { if (!CAP_RE.test(String(user || ''))) throw new GatewayError('A valid account id is required.', { status: 403, code: 'invalid_user_id' }); }
const clean = (s) => {
  const out = String(s || '').replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 200);
  // The cleaned value becomes an object key (store.connections[user][pid]); the
  // projectId is partner-sourced, so neutralise prototype keys defensively.
  return (out === '__proto__' || out === 'constructor' || out === 'prototype') ? '_' + out : out;
};

// The safe view of a record — everything the UI needs, NEVER the token.
function publicView(projectId, rec) {
  return {
    projectId, ventureId: rec.ventureId, title: rec.title, status: rec.status,
    dealType: rec.dealType, raisePage: rec.raisePage, country: rec.country,
    connectedAt: rec.connectedAt, lastRefreshedAt: rec.lastRefreshedAt,
  };
}

// Create or update the connection for a raise. Upserts by projectId.
export function saveConnection({ user, projectId, token, project, founderEmail }) {
  requireCap(user);
  if (!projectId) throw new GatewayError('A raise id is required.', { status: 400, code: 'bad_request' });
  if (!project || typeof project !== 'object') throw new GatewayError('A venture is required.', { status: 400, code: 'bad_request' });
  const pid = clean(projectId);
  const u = store.connections[user] || (store.connections[user] = {});
  const existing = u[pid];
  if (!existing && Object.keys(u).length >= MAX_PER_USER) throw new GatewayError('Connection limit reached for this account.', { status: 429, code: 'too_many_connections' });
  const now = Date.now();
  u[pid] = {
    ventureId: project.id,
    title: project.title || (existing && existing.title) || 'Funded venture',
    country: project.country || '',
    dealType: (project.threejn && project.threejn.dealType) || (existing && existing.dealType) || 'equity',
    raisePage: (project.threejn && project.threejn.raisePage) || (existing && existing.raisePage) || '',
    founderEmail: founderEmail || (existing && existing.founderEmail) || '',
    token: token ? packToken(token) : (existing ? existing.token : null), // keep prior token if none supplied
    project, // the nf_active_project the founder loads
    status: 'connected',
    connectedAt: existing ? existing.connectedAt : now,
    lastRefreshedAt: now,
  };
  persist();
  return publicView(pid, u[pid]);
}

export function listConnections({ user }) {
  requireCap(user);
  const u = store.connections[user] || {};
  return Object.entries(u).map(([pid, rec]) => publicView(pid, rec));
}

// The full venture (nf_active_project) to load into the client — no token.
export function getVenture({ user, projectId }) {
  requireCap(user);
  const rec = (store.connections[user] || {})[clean(projectId)];
  if (!rec) return null;
  return { ...publicView(clean(projectId), rec), project: rec.project };
}

// Server-internal only: the decrypted token, for re-reading the raise. Never
// return this to a client.
export function getConnectionToken({ user, projectId }) {
  if (!CAP_RE.test(String(user || ''))) return null;
  const rec = (store.connections[user] || {})[clean(projectId)];
  if (!rec || !rec.token) return null;
  return unpackToken(rec.token);
}

// Refresh updated the venture from a fresh pack — keep the same token/timestamps.
export function updateVenture({ user, projectId, project }) {
  requireCap(user);
  const pid = clean(projectId);
  const rec = (store.connections[user] || {})[pid];
  if (!rec) return null;
  rec.project = project;
  rec.title = project.title || rec.title;
  rec.country = project.country || rec.country;
  rec.status = 'connected';
  rec.lastRefreshedAt = Date.now();
  persist();
  return publicView(pid, rec);
}

// The founder disconnected on 3JN Fund (410). Stop sharing but KEEP their work:
// the venture and all their generated documents remain; only the live link ends.
export function markDisconnected({ user, projectId }) {
  if (!CAP_RE.test(String(user || ''))) return null;
  const pid = clean(projectId);
  const rec = (store.connections[user] || {})[pid];
  if (!rec) return null;
  rec.status = 'disconnected';
  rec.token = null; // the token is dead; drop it
  rec.lastRefreshedAt = Date.now();
  persist();
  return publicView(pid, rec);
}

export function deleteUserConnections(user) {
  if (store.connections[user]) { delete store.connections[user]; persist(); return true; }
  return false;
}

// Server-internal: every still-connected raise, for the daily background refresh.
// Returns {user, projectId} pairs only (no tokens).
export function _allConnectionsForRefresh() {
  const out = [];
  for (const [user, byPid] of Object.entries(store.connections)) {
    for (const [pid, rec] of Object.entries(byPid)) {
      if (rec.status === 'connected' && rec.token) out.push({ user, projectId: pid });
    }
  }
  return out;
}
