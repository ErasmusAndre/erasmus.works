/**
 * Signing up through the phone check (docs/deploy.md, Phone check): counts a phone's sign-ups, keeps phones with a
 * banned account out, and passes the sign-up on to PieFed. No dependencies.
 *
 * What it keeps can't be turned back into a phone, nor tells which accounts are one phone's (SPEC §6.1):
 * - `signups`: a keyed hash of the phone's id with how many accounts it made on a day, without their names, for 30 days;
 * - `accounts`: per account, a keyed hash of the phone's id and the name together, so two of one phone don't match.
 * Only while a phone signs up is its id there to try against each account.
 */
import { createHmac } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const DAY_MS = 24 * 60 * 60_000;

export const ACCOUNT_DEFAULTS = {
  file: 'signup.db',
  perDay: 2,
  per30Days: 5,
  /** PieFed's own address inside the network. */
  piefed: '',
  /** Waits for a sign-up and for a question about an account: together less than the app and the proxy wait (45 s). */
  timeoutMs: 20_000,
  lookupMs: 5_000,
  now: Date.now,
};

/** PieFed gave no usable answer. */
export class NoAnswer extends Error {}

/** What PieFed takes; anything else sent stays out. */
const FIELDS = ['username', 'email', 'password', 'password_verify', 'captcha_uuid', 'captcha_answer', 'answer'];
/** What PieFed says about an account whose row is gone. */
const GONE = ['user not found', 'No row was found when one was required'];

export function createAccounts(options) {
  const config = { ...ACCOUNT_DEFAULTS, ...options };
  if (!/^[0-9a-f]{64}$/.test(config.key ?? '')) throw new Error('The key has to be 32 bytes as hex');
  const key = Buffer.from(config.key, 'hex');
  // WITHOUT ROWID: a row number would tell in which order rows came, and so which belong together.
  const db = new DatabaseSync(config.file);
  db.exec(`PRAGMA journal_mode = WAL;
    PRAGMA secure_delete = ON;
    CREATE TABLE IF NOT EXISTS signups (phone TEXT, day INTEGER, count INTEGER NOT NULL, PRIMARY KEY (phone, day)) STRICT, WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS accounts (code TEXT PRIMARY KEY, name TEXT NOT NULL, person INTEGER) STRICT, WITHOUT ROWID;`);
  const counted = db.prepare('SELECT coalesce(sum(count), 0) AS n FROM signups WHERE phone = ? AND day > ?');
  const add = db.prepare('INSERT INTO signups VALUES (?, ?, 1) ON CONFLICT DO UPDATE SET count = count + 1');
  const takeBack = db.prepare('UPDATE signups SET count = count - 1 WHERE phone = ? AND day = ?');
  const forget = db.prepare('DELETE FROM signups WHERE day <= ? OR count <= 0');
  const all = db.prepare('SELECT code, name, person FROM accounts');
  const keep = db.prepare('INSERT OR REPLACE INTO accounts VALUES (?, ?, ?)');
  const setPerson = db.prepare('UPDATE accounts SET person = ? WHERE code = ?');
  const remove = db.prepare('DELETE FROM accounts WHERE code = ?');

  const hash = (...parts) => createHmac('sha256', key).update(parts.join('\n')).digest('hex');
  const codeOf = (androidId, name) => hash('account', androidId, name);
  const today = () => Math.floor(config.now() / DAY_MS);

  /** PieFed's answer. Throws `NoAnswer` when there is none, or one that says the server itself failed. */
  async function ask(path, { body, headers } = {}) {
    let response;
    let text;
    try {
      response = await fetch(`${config.piefed}/api/alpha${path}`, {
        method: body ? 'POST' : 'GET',
        headers: { Accept: 'application/json', ...(body && { 'Content-Type': 'application/json' }), ...headers },
        body: body && JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(body ? config.timeoutMs : config.lookupMs),
      });
      text = await response.text();
    } catch {
      throw new NoAnswer('no answer');
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      // A rate limit's page is an answer; any other page isn't PieFed's API.
      if (response.status !== 429) throw new NoAnswer(`not JSON (${response.status})`);
    }
    if (response.status >= 500) throw new NoAnswer(String(response.status));
    return { status: response.status, data: data ?? {} };
  }

  /** PieFed's person by `query`, or undefined when there is none. */
  async function find(query) {
    const { status, data } = await ask(`/user?${new URLSearchParams(query)}`);
    if (status === 200 && data.person_view?.person) return data.person_view.person;
    if (GONE.includes(data.message)) return undefined;
    throw new NoAnswer(`user (${status})`);
  }

  /**
   * How an account stands: `fine`, `banned` or `gone` (deleted by its owner).
   * Deleting your own account sets PieFed's `banned` too. Once the account is deleted, only the mod log tells an
   * admin's "ban and delete" from that, so PieFed has to show its mod log publicly.
   */
  async function stateOf(row) {
    const person = await find(row.person ? { person_id: row.person } : { username: row.name });
    if (!person) return 'gone';
    if (!row.person) setPerson.run(person.id, row.code);
    if (!person.deleted) return person.banned ? 'banned' : 'fine';
    const { status, data } = await ask(`/modlog?${new URLSearchParams({ type_: 'ModBan', other_person_id: person.id, limit: 1 })}`);
    if (status !== 200 || !Array.isArray(data.banned)) throw new NoAnswer(`modlog (${status})`);
    return data.banned[0]?.mod_ban?.banned ? 'banned' : 'gone';
  }

  async function hasBannedAccount(androidId) {
    const own = all.all().filter(({ code, name }) => code === codeOf(androidId, name));
    const states = await Promise.all(own.map(stateOf));
    return states.includes('banned');
  }

  /** Forgets old counts, and the codes of accounts their owners deleted. */
  async function clean() {
    forget.run(today() - 30);
    for (const row of all.all()) {
      try {
        if ((await stateOf(row)) === 'gone') remove.run(row.code);
      } catch (error) {
        if (!(error instanceof NoAnswer)) throw error;
        // Not known now: looked at again next time.
      }
    }
  }

  /**
   * Makes an account for the phone `androidId`. Gives the outcome to log, the status and the body: PieFed's own
   * answer, or `{refused}` for `banned`, `day` or `month` (with `max`), or `made` when PieFed made the account
   * but its answer was lost. Throws `NoAnswer` when PieFed can't be asked.
   */
  async function signUp(androidId, sent, headers) {
    const body = {};
    for (const field of FIELDS) if (typeof sent[field] === 'string') body[field] = sent[field];
    const name = (body.username ?? '').trim().toLowerCase();

    if (await hasBannedAccount(androidId)) return ['refused: banned', 403, { refused: 'banned' }];

    // Counted before PieFed is asked, with no wait in between, so requests sent at once can't all slip under the limit.
    const phone = hash('phone', androidId);
    const day = today();
    if (counted.get(phone, day - 1).n >= config.perDay) return ['refused: day', 403, { refused: 'day', max: config.perDay }];
    if (counted.get(phone, day - 30).n >= config.per30Days) return ['refused: month', 403, { refused: 'month', max: config.per30Days }];
    add.run(phone, day);

    let answer;
    const asked = config.now();
    try {
      answer = await ask('/user/register', { body, headers });
    } catch (error) {
      // It may have made the account all the same.
      const person = await find({ username: name }).catch(() => undefined);
      if (person && Date.parse(person.published) >= asked - 5_000) {
        keep.run(codeOf(androidId, name), name, person.id);
        return ['made, answer lost', 409, { refused: 'made' }];
      }
      takeBack.run(phone, day);
      throw error;
    }
    if (answer.status !== 200) {
      takeBack.run(phone, day);
      return ['refused by PieFed', answer.status, answer.data];
    }
    const code = codeOf(androidId, name);
    keep.run(code, name, null);
    // PieFed doesn't give the id; without it now, `stateOf` finds it later.
    const person = await find({ username: name }).catch(() => undefined);
    if (person) setPerson.run(person.id, code);
    return ['signed up', 200, answer.data];
  }

  return { signUp, clean, close: () => db.close() };
}
