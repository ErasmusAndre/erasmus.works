/**
 * Takes SubStream's test data (the app's SPEC §10): taste profiles, feed stats, errors and
 * problem reports from test builds. Node only, no packages; run from a ConfigMap (../test-data.yaml).
 *
 *   POST /api/test-data          { install, app, reports: [{ type, … }] }   open to all: the app holds no secret
 *   GET  /api/test-data?after=0  with "Authorization: Bearer $READ_TOKEN"    reports by id, NDJSON
 *   GET  /api/test-data/healthz
 *
 * A problem report ("bug") also starts the app's GitLab job that makes an issue of it (notifier).
 *
 * Nothing here logs or keeps an address: a report is only its body and when it came.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';

const DAY_MS = 24 * 60 * 60_000;
export const KEEP_DAYS = 30;
export const MAX_BODY = 512 * 1024;
const MAX_REPORTS = 50;
/** Past this the database takes nothing more until old reports are deleted. */
const MAX_DB_BYTES = 500 * 1024 * 1024;
const PAGE = 500;
const TYPES = new Set(['taste', 'page', 'error', 'request', 'bug']);
const APP_FIELDS = ['version', 'build', 'os', 'osVersion', 'model'];

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The body's reports, or undefined when it isn't from the app. */
function parse(text) {
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isObject(body) || !/^[a-z0-9]{24}$/.test(body.install) || !isObject(body.app)) return undefined;
  const { install, reports } = body;
  if (!Array.isArray(reports) || reports.length === 0 || reports.length > MAX_REPORTS) return undefined;
  if (!reports.every((report) => isObject(report) && TYPES.has(report.type))) return undefined;
  const app = Object.fromEntries(APP_FIELDS.map((field) => [field, String(body.app[field] ?? '').slice(0, 60)]));
  return { install, app, reports };
}

async function read(req) {
  if (Number(req.headers['content-length']) > MAX_BODY) return undefined;
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Starts the app's report-issues job (its docs/deploy.md, Problem reports as issues). Anyone can post, so
 * it starts one at most every `gap` ms; what comes in between gets one more run after it. The job reads
 * the reports itself and nothing of them is sent. A failed call is left to the job's hourly schedule.
 */
export function notifier({ url, token, gap = 60_000 }) {
  let timer;
  let again = false;
  const run = async () => {
    again = false;
    timer = setTimeout(() => {
      timer = undefined;
      if (again) run();
    }, gap);
    try {
      const body = new URLSearchParams({ token, ref: 'acceptance', 'variables[TASK]': 'report-issues' });
      const response = await fetch(url, { method: 'POST', body, signal: AbortSignal.timeout(10_000) });
      await response.body?.cancel();
      if (!response.ok) console.error(`GitLab answered ${response.status}`);
    } catch (error) {
      console.error(`GitLab: ${error.cause?.code ?? error.name}`);
    }
  };
  return {
    notify: () => {
      if (timer) again = true;
      else run();
    },
    stop: () => clearTimeout(timer),
  };
}

const digest = (text) => createHash('sha256').update(text).digest();

export function start({ file, readToken, port, now = Date.now, maxDbBytes = MAX_DB_BYTES, onProblem = () => {} }) {
  if (!readToken) throw new Error('READ_TOKEN is not set');
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA secure_delete = ON;
    CREATE TABLE IF NOT EXISTS reports (
      id INTEGER PRIMARY KEY AUTOINCREMENT, received INTEGER NOT NULL, install TEXT NOT NULL,
      app TEXT NOT NULL, type TEXT NOT NULL, report TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS reports_received ON reports (received);
  `);
  const insert = db.prepare('INSERT INTO reports (received, install, app, type, report) VALUES (?, ?, ?, ?, ?)');
  const select = db.prepare('SELECT * FROM reports WHERE id > ? AND received >= ? ORDER BY id LIMIT ?');
  const remove = db.prepare('DELETE FROM reports WHERE received < ?');
  // Deleted pages are used again, so only the ones in use count.
  const used = db.prepare('SELECT (p.page_count - f.freelist_count) * s.page_size AS bytes FROM pragma_page_count p, pragma_freelist_count f, pragma_page_size s');
  const oldest = () => now() - KEEP_DAYS * DAY_MS;
  const clean = () => {
    remove.run(oldest());
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  };
  clean();
  const cleaning = setInterval(clean, 60 * 60_000);

  const expected = digest(`Bearer ${readToken}`);
  const mayRead = (req) => timingSafeEqual(digest(req.headers.authorization ?? ''), expected);

  const server = createServer(async (req, res) => {
    const answer = (status, body = '', headers = {}) => {
      res.writeHead(status, {
        // The web build sends from another address; only POST, so a web page can never read.
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'POST',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Access-Control-Max-Age': '86400',
        'Cache-Control': 'no-store',
        ...headers,
      });
      res.end(body);
    };
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname === '/api/test-data/healthz') return answer(200, 'ok\n');
      if (url.pathname !== '/api/test-data') return answer(404);
      if (req.method === 'OPTIONS') return answer(204);
      if (req.method === 'GET') {
        if (!mayRead(req)) return answer(401);
        const rows = select.all(Number(url.searchParams.get('after')) || 0, oldest(), PAGE);
        const lines = rows.map(({ app, report, ...row }) => `${JSON.stringify({ ...row, app: JSON.parse(app), report: JSON.parse(report) })}\n`);
        return answer(200, lines.join(''), { 'Content-Type': 'application/x-ndjson' });
      }
      if (req.method !== 'POST') return answer(405);
      const text = await read(req);
      if (text === undefined) return answer(413, '', { Connection: 'close' });
      const parsed = parse(text);
      if (!parsed) return answer(400);
      if (used.get().bytes > maxDbBytes) return answer(503);
      const app = JSON.stringify(parsed.app);
      db.exec('BEGIN');
      try {
        for (const report of parsed.reports) insert.run(now(), parsed.install, app, report.type, JSON.stringify(report));
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      answer(202);
      if (parsed.reports.some(({ type }) => type === 'bug')) onProblem();
      return;
    } catch (error) {
      // The error only: never the request.
      console.error(error instanceof Error ? (error.code ?? error.name) : 'error');
      if (!res.headersSent) answer(500);
    }
  });
  server.requestTimeout = 20_000;
  server.listen(port);
  const stop = () => {
    clearInterval(cleaning);
    server.close(() => db.close());
    server.closeIdleConnections();
  };
  return { server, clean, stop };
}

if (import.meta.main) {
  const { DB_FILE, READ_TOKEN, PORT, GITLAB_TRIGGER_URL, GITLAB_TRIGGER_TOKEN } = process.env;
  const gitlab = GITLAB_TRIGGER_URL && GITLAB_TRIGGER_TOKEN ? notifier({ url: GITLAB_TRIGGER_URL, token: GITLAB_TRIGGER_TOKEN }) : undefined;
  const { stop } = start({ file: DB_FILE ?? '/data/test-data.db', readToken: READ_TOKEN, port: Number(PORT ?? 8080), onProblem: gitlab?.notify });
  process.on('SIGTERM', () => {
    gitlab?.stop();
    stop();
  });
  console.log('Taking test data');
}
