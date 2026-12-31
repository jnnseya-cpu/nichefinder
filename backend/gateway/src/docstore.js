// Durable store for generated documents. Documents cost real ACU to produce, so
// they must not live only in a browser's localStorage (lost on cache clear or in
// a private window). Here they are persisted server-side, keyed by account
// (capability id) + project + document type, and can be listed and re-fetched.
import fs from 'node:fs';
import path from 'node:path';
import { GatewayError } from './errors.js';
import { encryptStore, decryptStore } from './wallet.js';

const STORE_PATH = process.env.DOCS_STORE || path.join(process.cwd(), 'data', 'documents.json');
const CAP_RE = /^op_[a-z0-9]{10,}$/;
// Bounds so a single account can't exhaust disk/memory (the whole store is held
// in memory and re-serialised on every persist). A legit user stores a handful of
// docs per project; these caps are far above real use but block abuse.
const MAX_DOCS_PER_USER = Number(process.env.MAX_DOCS_PER_USER || 300);
const MAX_DOC_BYTES = Number(process.env.MAX_DOC_BYTES || 1000000);

// Encrypt the whole store at rest (AES-256-GCM, the same WALLET_STORE_KEY envelope
// the wallet store uses). Without the key we fall back to plaintext and warn; a
// plaintext file written before a key was set is read and transparently
// re-encrypted on the next write (NFE1 on read is decrypted; legacy JSON is not).
const ENCRYPTED = (() => { try { return encryptStore('probe').startsWith('NFE1:'); } catch { return false; } })();
if (!ENCRYPTED) console.warn('[docstore] WALLET_STORE_KEY not set — generated documents are NOT encrypted at rest.');
function serialize() { const j = JSON.stringify(store); try { return ENCRYPTED ? encryptStore(j) : j; } catch { return j; } }
function deserialize(raw) { return JSON.parse(raw.startsWith('NFE1:') ? decryptStore(raw) : raw); }

let store = load();
let timer = null;

function load() {
  try { return deserialize(fs.readFileSync(STORE_PATH, 'utf8')); }
  catch { return { docs: {} }; }
}
function persist() {
  if (timer) return;
  timer = setTimeout(() => {
    timer = null;
    try {
      fs.mkdirSync(path.dirname(STORE_PATH), { recursive: true });
      const tmp = `${STORE_PATH}.tmp`;
      fs.writeFileSync(tmp, serialize());
      fs.renameSync(tmp, STORE_PATH);
    } catch (err) { console.error('[docstore] persist failed:', err.message); }
  }, 50);
}
export function flush() {
  if (timer) { clearTimeout(timer); timer = null; }
  try { fs.mkdirSync(path.dirname(STORE_PATH), { recursive: true }); fs.writeFileSync(STORE_PATH, serialize()); } catch { /* best effort */ }
}

function requireCap(user) {
  if (!CAP_RE.test(String(user || ''))) throw new GatewayError('A valid account id is required.', { status: 403, code: 'invalid_user_id' });
}
const key = (user, project, type) => `${user}|${project}|${type}`;
// Strip the key delimiter so a crafted project/type containing "|" can't shift
// namespace boundaries (e.g. project "a|b" + type "c" colliding with "a" + "b|c").
// user is CAP_RE-validated (no "|"); project/type are app slugs, so this is a
// defensive no-op in normal use.
const clean = (s) => String(s || '').replace(/\|/g, '_').slice(0, 80);

export function saveDoc({ user, project, type, content, version, title }) {
  requireCap(user);
  if (!project || !type) throw new GatewayError('project and type are required.', { status: 400, code: 'bad_request' });
  let size = 0;
  try { size = Buffer.byteLength(JSON.stringify(content == null ? '' : content)); } catch { size = MAX_DOC_BYTES + 1; }
  if (size > MAX_DOC_BYTES) throw new GatewayError('Document is too large to store.', { status: 413, code: 'document_too_large' });
  store.docs[key(user, clean(project), clean(type))] = { content, version: version || 1, title: title || '', ts: Date.now() };
  // Cap total stored docs per account — evict this user's oldest beyond the cap.
  const prefix = `${user}|`;
  const mine = Object.keys(store.docs).filter((k) => k.startsWith(prefix));
  if (mine.length > MAX_DOCS_PER_USER) {
    mine.sort((a, b) => (store.docs[a].ts || 0) - (store.docs[b].ts || 0));
    for (const k of mine.slice(0, mine.length - MAX_DOCS_PER_USER)) delete store.docs[k];
  }
  persist();
  return { saved: true };
}

export function getDoc({ user, project, type }) {
  requireCap(user);
  return store.docs[key(user, clean(project), clean(type))] || null;
}

// All generated document types for one project — lets the client restore its
// "generated / View report" state after a cache clear.
export function listDocs({ user, project }) {
  requireCap(user);
  const prefix = `${user}|${clean(project)}|`;
  return Object.keys(store.docs)
    .filter((k) => k.startsWith(prefix))
    .map((k) => ({ type: k.slice(prefix.length), version: store.docs[k].version, ts: store.docs[k].ts, title: store.docs[k].title }));
}

// Right-to-erasure: remove every stored document belonging to a user (called on
// account deletion). Keys are `${user}|${project}|${type}`, so a `${user}|`
// prefix match finds them all. Returns how many were removed.
export function deleteUserDocs(user) {
  const prefix = `${user}|`;
  let n = 0;
  for (const k of Object.keys(store.docs)) if (k.startsWith(prefix)) { delete store.docs[k]; n++; }
  if (n) persist();
  return n;
}
