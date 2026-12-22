/**
 * The sync server (SPEC §6.5; docs/deploy.md, Sync): keeps one copy of a
 * what a user syncs per id. No dependencies and no accounts: who knows an id (16 random bytes, made
 * here) may read, replace and delete its copy. Logs nothing about requests.
 *
 *   node docker/sync/server.mjs
 *
 * POST {data}       → 200 {id}, without a header
 * GET               → 200 {version, data} · 404 {error: "none"}
 * PUT {version, data} → 200 {version} · 409 {error: "changed"} when `version` isn't the stored one (0: none)
 * DELETE            → 200 {}
 * the last three with `Authorization: Bearer <id>`. GET /healthz → 200.
 */
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';

const DAY_MS = 24 * 60 * 60_000;
const MINUTE_MS = 60_000;

export const DEFAULTS = {
  file: 'sync.db',
  /** Bytes of one request: a taste profile, History and the drafts are some tens of KB each. */
  maxBytes: 1024 * 1024,
  /** Copies in all, so nobody fills the disk. */
  maxCopies: 50_000,
  /** A copy no device asked for in this long is deleted. */
  keepDays: 400,
  /** The header the proxy in front puts the caller's address in. Without it nobody is limited one by one. */
  ipHeader: '',
  /** Per address: requests a minute, and new copies a day. Kept in memory only. */
  perMinute: 120,
  newPerDay: 50,
};

/** Counts per address within a window; forgotten when it ends. */
function limiter(windowMs, max) {
  let counts = new Map();
  let ends = 0;
  return (key) => {
    if (!key) return true;
    const now = Date.now();
    if (now > ends) {
      counts = new Map();
      ends = now + windowMs;
    }
    const count = (counts.get(key) ?? 0) + 1;
    counts.set(key, count);
    return count <= max;
  };
}

export function createSyncServer(options = {}) {
  const config = { ...DEFAULTS, ...options };
  const db = new DatabaseSync(config.file);
  db.exec(`PRAGMA journal_mode = WAL;
    PRAGMA secure_delete = ON;
    CREATE TABLE IF NOT EXISTS copy (id TEXT PRIMARY KEY, version INTEGER NOT NULL, data TEXT NOT NULL, used INTEGER NOT NULL) STRICT;
    CREATE INDEX IF NOT EXISTS copy_used ON copy (used);`);
  const select = db.prepare('SELECT version, data, used FROM copy WHERE id = ?');
  const touch = db.prepare('UPDATE copy SET used = ? WHERE id = ?');
  const insert = db.prepare('INSERT INTO copy (id, version, data, used) VALUES (?, 1, ?, ?)');
  const update = db.prepare('UPDATE copy SET version = version + 1, data = ?, used = ? WHERE id = ?');
  const remove = db.prepare('DELETE FROM copy WHERE id = ?');
  const expire = db.prepare('DELETE FROM copy WHERE used < ?');
  const count = db.prepare('SELECT count(*) AS n FROM copy');

  const clean = () => expire.run(Date.now() - config.keepDays * DAY_MS);
  clean();
  const cleaning = setInterval(clean, DAY_MS);
  cleaning.unref();

  const mayAsk = limiter(MINUTE_MS, config.perMinute);
  const mayAdd = limiter(DAY_MS, config.newPerDay);

  async function readBody(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > config.maxBytes) return undefined;
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString('utf8');
  }

  /** The request's JSON with a copy in it, or the answer that refuses it. */
  async function readCopy(req) {
    const raw = await readBody(req);
    if (raw === undefined) return { refused: [413, { error: 'too big' }] };
    try {
      const body = JSON.parse(raw);
      if (typeof body?.data === 'string' && body.data) return { body };
    } catch {}
    return { refused: [400, { error: 'body' }] };
  }

  // Hashed, so the file alone doesn't let anyone change or delete a copy.
  const hash = (id) => createHash('sha256').update(id).digest('hex');

  /** Adds a copy; gives the answer that refuses it, if any. */
  function add(ip, id, data) {
    if (!mayAdd(ip)) return [429, { error: 'slow down' }];
    if (count.get().n >= config.maxCopies) return [507, { error: 'full' }];
    insert.run(hash(id), data, Date.now());
  }

  async function answer(req) {
    if (req.method === 'GET' && req.url === '/healthz') return [200, {}];
    const ip = config.ipHeader ? req.headers[config.ipHeader.toLowerCase()] : undefined;
    if (!mayAsk(ip)) return [429, { error: 'slow down' }];
    if (req.method === 'POST') {
      const { body, refused } = await readCopy(req);
      if (refused) return refused;
      const made = randomBytes(16).toString('base64url');
      return add(ip, made, body.data) ?? [200, { id: made }];
    }
    const token = /^Bearer ([A-Za-z0-9_-]{22})$/.exec(req.headers.authorization ?? '')?.[1];
    if (!token) return [401, { error: 'no id' }];
    const id = hash(token);

    if (req.method === 'GET') {
      const row = select.get(id);
      if (!row) return [404, { error: 'none' }];
      if (Date.now() - row.used > DAY_MS) touch.run(Date.now(), id);
      return [200, { version: row.version, data: row.data }];
    }
    if (req.method === 'DELETE') {
      remove.run(id);
      return [200, {}];
    }
    if (req.method !== 'PUT') return [405, { error: 'method' }];

    const { body, refused } = await readCopy(req);
    if (refused) return refused;
    if (!Number.isSafeInteger(body.version)) return [400, { error: 'body' }];
    // Nothing waits from here on, so no other request falls between the check and the save.
    const version = select.get(id)?.version ?? 0;
    if (version !== body.version) return [409, { error: 'changed' }];
    if (version > 0) {
      update.run(body.data, Date.now(), id);
    } else {
      const refusal = add(ip, token, body.data);
      if (refusal) return refusal;
    }
    return [200, { version: version + 1 }];
  }

  const server = createServer(async (req, res) => {
    // Any site may ask: the id is the key, and there are no cookies.
    const headers = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type',
      'Access-Control-Max-Age': '86400',
      'Cache-Control': 'no-store',
    };
    if (req.method === 'OPTIONS') return res.writeHead(204, headers).end();
    let status = 500;
    let body = { error: 'server' };
    try {
      [status, body] = await answer(req);
    } catch (error) {
      console.error(error instanceof Error ? error.message : 'error');
    }
    // A body not read to its end can't be followed by another request.
    if (status === 413) headers.Connection = 'close';
    res.writeHead(status, { ...headers, 'Content-Type': 'application/json' }).end(JSON.stringify(body));
  });
  server.on('close', () => {
    clearInterval(cleaning);
    db.close();
  });
  return server;
}

// Not by comparing paths: Kubernetes mounts the file through a symlink.
if (import.meta.main) {
  const { PORT = '8081', SYNC_DB = 'sync.db', CLIENT_IP_HEADER = '' } = process.env;
  const server = createSyncServer({ file: SYNC_DB, ipHeader: CLIENT_IP_HEADER });
  server.listen(Number(PORT), () => console.log(`Sync server on port ${server.address().port}`));
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => server.close(() => process.exit(0)));
}
