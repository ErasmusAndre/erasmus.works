/**
 * The phone check (docs/deploy.md, Phone check): says whether a request comes from our app on a real phone.
 * For now only to try it from Settings; sign-up will go through it (TODO.md, Accounts and servers).
 * No dependencies. Keeps nothing, and logs the outcome without the phone's id or address.
 *
 *   APPS=<package>=<SHA-256>,<SHA-256> node docker/signup/server.mjs
 *
 * POST {}             → 200 {nonce}, to use once, soon
 * POST {nonce, chain} → 200 {problems, phone}: no problems is accepted; `phone` is a code for the phone
 * 503 {error: "not ready"} until Google's lists were read. GET /healthz → 200.
 */
import { createHmac, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';

import { checkAttestation, fetchTrust } from './attestation.mjs';

const MINUTE_MS = 60_000;

export const DEFAULTS = {
  /** The apps to accept, as `checkAttestation` takes them. */
  apps: [],
  /** A chain is some 5 to 25 KB. */
  maxBytes: 128 * 1024,
  nonceMs: 5 * MINUTE_MS,
  /** Nonces waiting at once, so nobody fills the memory; the oldest go first. */
  maxNonces: 10_000,
  /** How often to read the lists of roots, revoked certificates and GrapheneOS keys, and how soon after a failure. */
  refreshMs: 6 * 60 * MINUTE_MS,
  retryMs: MINUTE_MS,
  fetchTrust,
  log: console.log,
};

/** `package=AB:CD…,EF:…`, several apps with a space between them. */
export function parseApps(text) {
  return text
    .split(/\s+/)
    .filter(Boolean)
    .map((entry) => {
      const [name, list = ''] = entry.split('=');
      const certificates = list.split(',').map((c) => c.replaceAll(':', '').toLowerCase());
      if (!name || !certificates.every((c) => /^[0-9a-f]{64}$/.test(c))) throw new Error(`Not an app: ${entry}`);
      return { package: name, certificates };
    });
}

export function createSignupServer(options = {}) {
  const config = { ...DEFAULTS, ...options };
  const nonces = new Map();
  // New at each start, so a phone's code can't be followed for long.
  const secret = randomBytes(32);
  let trust;
  let timer;
  let closed = false;

  async function refresh() {
    let wait = config.refreshMs;
    try {
      trust = await config.fetchTrust();
    } catch (error) {
      // The lists it has stay in use.
      wait = config.retryMs;
      console.error(`Lists not read: ${error instanceof Error ? error.message : 'error'}`);
    }
    if (closed) return;
    timer = setTimeout(refresh, wait);
    timer.unref();
  }
  const ready = refresh();

  /** The request's JSON object, or the answer that refuses it. */
  async function readBody(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > config.maxBytes) return { refused: [413, { error: 'too big' }] };
      chunks.push(chunk);
    }
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (body && typeof body === 'object') return { body };
    } catch {}
    return { refused: [400, { error: 'body' }] };
  }

  async function answer(req) {
    if (req.method === 'GET' && req.url === '/healthz') return [200, {}];
    if (req.method !== 'POST') return [405, { error: 'method' }];
    const { body, refused } = await readBody(req);
    if (refused) return refused;
    if (!trust) return [503, { error: 'not ready' }];

    if (body.chain === undefined) {
      const nonce = randomBytes(24).toString('base64url');
      nonces.set(nonce, Date.now() + config.nonceMs);
      if (nonces.size > config.maxNonces) nonces.delete(nonces.keys().next().value);
      return [200, { nonce }];
    }

    const ends = nonces.get(body.nonce);
    nonces.delete(body.nonce);
    const { problems, androidId, phone } = checkAttestation(body.chain, {
      nonce: ends > Date.now() ? body.nonce : undefined,
      apps: config.apps,
      trust,
    });
    config.log(JSON.stringify({ result: problems.length ? 'refused' : 'accepted', problems, ...phone }));
    const code = androidId && createHmac('sha256', secret).update(androidId).digest('hex').slice(0, 8);
    return [200, { problems, phone: code }];
  }

  const server = createServer(async (req, res) => {
    let status = 500;
    let body = { error: 'server' };
    try {
      [status, body] = await answer(req);
    } catch (error) {
      console.error(error instanceof Error ? error.message : 'error');
    }
    const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
    // A body not read to its end can't be followed by another request.
    if (status === 413) headers.Connection = 'close';
    res.writeHead(status, headers).end(JSON.stringify(body));
  });
  server.on('close', () => {
    closed = true;
    clearTimeout(timer);
  });
  return Object.assign(server, { ready });
}

// Not by comparing paths: Kubernetes mounts the file through a symlink.
if (import.meta.main) {
  const { PORT = '8082', APPS = '' } = process.env;
  const server = createSignupServer({ apps: parseApps(APPS) });
  server.listen(Number(PORT), () => console.log(`Phone check on port ${server.address().port}`));
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => server.close(() => process.exit(0)));
}
