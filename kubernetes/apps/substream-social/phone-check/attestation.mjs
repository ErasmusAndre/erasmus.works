/**
 * Checks an Android Keystore attestation (TODO.md, Sign-up only through the app): that a key was made in a
 * phone's secure hardware, by our app, on a locked phone running a system we trust. No dependencies.
 *
 * The extension it reads: https://source.android.com/docs/security/features/keystore/attestation
 */
import { X509Certificate } from 'node:crypto';

const ROOTS_URL = 'https://android.googleapis.com/attestation/root';
const REVOKED_URL = 'https://android.googleapis.com/attestation/status';
const GRAPHENE_URL = 'https://grapheneos.org/attestation.json';

const ATTESTATION_OID = '2b06010401d679020111'; // 1.3.6.1.4.1.11129.2.1.17
const LEVELS = ['software', 'tee', 'strongbox'];
const BOOT_STATES = ['verified', 'self-signed', 'unverified', 'failed'];
const MAX_CERTIFICATES = 10;

/** Google's roots and revoked serials, and GrapheneOS's boot keys. Throws when one can't be read: then nothing can be checked. */
export async function fetchTrust(ask = fetch) {
  const [roots, revoked, graphene] = await Promise.all(
    [ROOTS_URL, REVOKED_URL, GRAPHENE_URL].map(async (url) => {
      const response = await ask(url, { signal: AbortSignal.timeout(20_000) });
      if (!response.ok) throw new Error(`${url} answered ${response.status}`);
      return response.json();
    }),
  );
  return {
    roots: roots.map((pem) => new X509Certificate(pem)),
    revoked: new Set(Object.keys(revoked.entries)),
    grapheneKeys: new Set(graphene.verifiedBootKeys.map((key) => key.toLowerCase())),
  };
}

/**
 * @param chain base64 certificates, the key's own first, as the phone gives them
 * @param options.nonce the single-use value the phone was given: the challenge has to be `<nonce>.<Android ID>`
 * @param options.apps the apps to accept: `{ package, certificates: [SHA-256 of the signing certificate, hex] }`
 * @param options.trust what `fetchTrust` gives
 * @returns `problems` (none: accepted), the phone's `androidId`, and what it says about itself; the last two only
 * mean something without problems
 */
export function checkAttestation(chain, { nonce, apps, trust, now = new Date() }) {
  let certificates;
  let key;
  try {
    if (!Array.isArray(chain) || chain.length < 2 || chain.length > MAX_CERTIFICATES) return { problems: ['chain'] };
    certificates = chain.map((text) => new X509Certificate(Buffer.from(text, 'base64')));
    // The phone's key can sign too, so whoever holds it could hang a made-up certificate under a real one:
    // only the first certificate may carry an attestation.
    const [own, ...others] = certificates.map(attestationOf);
    if (!own || others.some(Boolean)) return { problems: ['chain'] };
    key = readAttestation(own);
  } catch {
    return { problems: ['chain'] };
  }

  const problems = [];
  if (!isSigned(certificates, trust.roots)) problems.push('chain');
  if (!isInDate(certificates, now)) problems.push('expired');
  if (certificates.slice(1).some((c) => trust.revoked.has(serialOf(c)))) problems.push('revoked');
  if (key.level === 'software' || key.keyLevel === 'software' || !key.generated) problems.push('not in hardware');
  if (!key.locked) problems.push('unlocked');
  const graphene = key.boot === 'self-signed' && trust.grapheneKeys.has(key.bootKey);
  if (key.boot !== 'verified' && !graphene) problems.push('system');
  const app = key.packages.length === 1 && apps.find((a) => a.package === key.packages[0]);
  if (!app || key.signers.length === 0 || !key.signers.every((s) => app.certificates.includes(s))) problems.push('app');
  const [given, androidId, ...rest] = key.challenge.split('.');
  if (!nonce || given !== nonce || rest.length > 0 || !/^[0-9a-f]{1,16}$/.test(androidId ?? '')) problems.push('challenge');

  const { level, boot, locked, osVersion, patchLevel, packages, signers } = key;
  return { problems, androidId, phone: { level, boot, locked, graphene, osVersion, patchLevel, packages, signers } };
}

/**
 * Each certificate signed by the next, up to one of the roots. Roots go by key: Google reissues them with the same one.
 * Whether a certificate may sign others isn't asked: older phones' factory certificates don't say they may.
 */
function isSigned(certificates, roots) {
  const spki = (c) => c.publicKey.export({ type: 'spki', format: 'der' });
  const last = certificates.at(-1);
  const root = roots.find((r) => spki(r).equals(spki(last)));
  if (!root || !last.verify(root.publicKey)) return false;
  return certificates.slice(0, -1).every((c, i) => {
    const issuer = certificates[i + 1];
    return c.issuer === issuer.subject && c.verify(issuer.publicKey);
  });
}

/**
 * Only certificates Google hands out over the internet run out for real: phones with ones put in at the factory
 * can't renew them, and Google says to go on accepting those. The key's own dates are the app's choice.
 */
function isInDate(certificates, now) {
  const between = certificates.slice(1, -1);
  if (!between.some((c) => /^O=Google LLC$/m.test(c.subject))) return true;
  return between.every((c) => c.validFromDate <= now && now <= c.validToDate);
}

const serialOf = (certificate) => certificate.serialNumber.toLowerCase().replace(/^0+(?=.)/, '');

/** The attestation in a certificate, if it has one. */
function attestationOf(certificate) {
  const [body] = children(read(certificate.raw));
  const extensions = children(body).find((e) => e.context && e.tag === 3);
  if (!extensions) return undefined;
  const found = children(children(extensions)[0]).filter((e) => children(e)[0].content.toString('hex') === ATTESTATION_OID);
  if (found.length > 1) throw new Error('Two attestations');
  return found[0] && children(found[0]).at(-1).content;
}

function readAttestation(bytes) {
  const [, level, , keyLevel, challenge, , software, hardware] = children(read(bytes));
  const field = (list, tag) => {
    const found = children(list).find((e) => e.context && e.tag === tag);
    return found && children(found)[0];
  };
  const root = field(hardware, 704);
  const [bootKey, locked, boot] = root ? children(root) : [];
  const app = field(software, 709);
  const [packages, signers] = app ? children(read(app.content)) : [];
  const origin = field(hardware, 702);
  return {
    level: LEVELS[number(level)] ?? 'software',
    keyLevel: LEVELS[number(keyLevel)] ?? 'software',
    generated: !!origin && number(origin) === 0,
    challenge: challenge.content.toString('utf8'),
    bootKey: bootKey?.content.toString('hex'),
    locked: !!locked && number(locked) === 0xff,
    boot: boot ? BOOT_STATES[number(boot)] : undefined,
    osVersion: number(field(hardware, 705)),
    patchLevel: number(field(hardware, 706)),
    packages: packages ? children(packages).map((p) => children(p)[0].content.toString('utf8')) : [],
    signers: signers ? children(signers).map((s) => s.content.toString('hex')) : [],
  };
}

/** A small DER number (a version, a level, a date like 202612), or a boolean (0xff: true). */
function number(element) {
  if (!element) return undefined;
  if (element.content.length < 1 || element.content.length > 6) throw new Error('Not a small number');
  return element.content.readUIntBE(0, element.content.length);
}

/** The DER element at `at`; throws when it runs past the end. */
function read(bytes, at = 0) {
  const byte = () => {
    if (at >= bytes.length) throw new Error('Cut off');
    return bytes[at++];
  };
  const first = byte();
  let tag = first & 0x1f;
  if (tag === 0x1f) {
    tag = 0;
    let next;
    do {
      next = byte();
      tag = tag * 128 + (next & 0x7f);
    } while (next & 0x80);
  }
  let length = byte();
  if (length & 0x80) {
    const size = length & 0x7f;
    if (size < 1 || size > 4) throw new Error('Bad length');
    length = 0;
    for (let i = 0; i < size; i++) length = length * 256 + byte();
  }
  if (at + length > bytes.length) throw new Error('Cut off');
  return { tag, context: first >> 6 === 2, content: bytes.subarray(at, at + length), end: at + length };
}

function children(element) {
  const list = [];
  for (let at = 0; at < element.content.length; at = list.at(-1).end) list.push(read(element.content, at));
  return list;
}
