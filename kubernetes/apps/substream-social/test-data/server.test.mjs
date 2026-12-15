// node --test kubernetes/apps/substream-social/test-data/server.test.mjs
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { after, before, test } from 'node:test';

import { KEEP_DAYS, MAX_BODY, start } from './server.mjs';

let time = Date.parse('2026-12-15T12:00:00Z');
let running;
let url;
const open = async (options) => {
  const service = start({ file: ':memory:', readToken: 'secret', port: 0, now: () => time, ...options });
  await once(service.server, 'listening');
  return { service, url: `http://localhost:${service.server.address().port}/api/test-data` };
};
before(async () => ({ service: running, url } = await open()));
after(() => running.stop());

const batch = (reports, rest = {}) => ({ install: 'a'.repeat(24), app: { version: '1.0.1', os: 'android', extra: 'x' }, reports, ...rest });
const send = (body, to = url) => fetch(to, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) });
const read = async (query = '', token = 'secret') => {
  const response = await fetch(url + query, { headers: { Authorization: `Bearer ${token}` } });
  return { status: response.status, rows: (await response.text()).split('\n').filter(Boolean).map((line) => JSON.parse(line)) };
};

test('keeps reports and gives them back in order, with nothing about the sender', async () => {
  assert.equal((await send(batch([{ type: 'bug', text: 'one' }, { type: 'error' }]))).status, 202);
  const { rows } = await read();
  assert.deepEqual(rows.map(({ type }) => type), ['bug', 'error']);
  assert.deepEqual(Object.keys(rows[0]).sort(), ['app', 'id', 'install', 'received', 'report', 'type']);
  assert.equal(rows[0].app.extra, undefined);
  assert.deepEqual((await read(`?after=${rows[0].id}`)).rows.map(({ id }) => id), [rows[1].id]);
});

test('needs the token to read', async () => {
  assert.equal((await read('', 'wrong')).status, 401);
  assert.equal((await fetch(url)).status, 401);
});

test('refuses what the app would not send', async () => {
  for (const body of ['no json', '[]', 'null', batch([]), batch([{ type: 'other' }]), batch([null]), batch(Array(51).fill({ type: 'bug' })), batch([{ type: 'bug' }], { install: 'me' })])
    assert.equal((await send(body)).status, 400);
  assert.equal((await send('x'.repeat(MAX_BODY + 1))).status, 413);
  assert.equal((await fetch(url, { method: 'DELETE' })).status, 405);
  assert.equal((await fetch(new URL('/', url))).status, 404);
});

test('lets the web build send, not read', async () => {
  const response = await fetch(url, { method: 'OPTIONS' });
  assert.equal(response.headers.get('access-control-allow-origin'), '*');
  assert.equal(response.headers.get('access-control-allow-methods'), 'POST');
  assert.doesNotMatch(response.headers.get('access-control-allow-headers'), /authorization/i);
});

test('deletes reports once they are old', async () => {
  time += (KEEP_DAYS + 1) * 24 * 60 * 60_000;
  assert.equal((await read()).rows.length, 0);
  running.clean();
  await send(batch([{ type: 'taste' }]));
  assert.deepEqual((await read()).rows.map(({ type }) => type), ['taste']);
});

test('takes nothing more when it is full, and does not start without a token', async () => {
  const full = await open({ maxDbBytes: 1 });
  assert.equal((await send(batch([{ type: 'bug' }]), full.url)).status, 503);
  full.service.stop();
  assert.throws(() => start({ file: ':memory:', port: 0 }));
});
