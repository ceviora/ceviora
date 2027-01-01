// What a private key is once it is decoded: these formats carry their own length, so a body whose lengths all agree is a
// key whatever its text spells. Pure functions: no I/O, no dependencies.
//
// classify() is for the body behind a header that says PRIVATE KEY: the lengths are enough. keyIn() is for bytes that
// nothing announces (a file, base64 in a setting): only the structure of a private key counts, so that a certificate, a
// public key, a signing request or a signature, which are DER as well, stay out.

/** Does `b` consist of exactly the length-prefixed strings that `count` says, from `at` to its end? */
function opensshLengths(b) {
  let at = 15; // "openssh-key-v1\0"
  const skip = () => {
    at = at + 4 <= b.length ? at + 4 + b.readUInt32BE(at) : Infinity;
  };
  skip(); // cipher
  skip(); // kdf
  skip(); // kdf options
  if (at + 4 > b.length) return false;
  const keys = b.readUInt32BE(at);
  at += 4;
  for (let i = 0; i < keys && at < b.length; i++) skip();
  skip(); // the private part
  // the tag of an AEAD cipher follows the private part
  return at === b.length || at + 16 === b.length;
}

/** The header of the DER element at `at`: where its content starts and how long it is. Null when it is no length. */
export function derHeader(b, at = 0) {
  if (at + 2 > b.length) return null;
  const first = b[at + 1];
  if (first < 0x80) return { from: at + 2, size: first };
  const bytes = first & 0x7f;
  if (bytes === 0 || bytes > 4 || at + 2 + bytes > b.length) return null;
  return { from: at + 2 + bytes, size: b.readUIntBE(at + 2, bytes) };
}

function derLengths(b) {
  const header = derHeader(b);
  // INTEGER (a version), SEQUENCE (an encrypted key) or OBJECT IDENTIFIER (a TPM key)
  return (
    header !== null &&
    header.from + header.size === b.length &&
    [0x02, 0x30, 0x06].includes(b[header.from])
  );
}

/** The OpenPGP packet at `at`: its tag, where its content starts and where it ends. Null when it has no plain length. */
function pgpPacket(b, at) {
  const head = b[at];
  if (!(head & 0x80)) return null;
  const isNew = (head & 0x40) !== 0;
  const tag = isNew ? head & 0x3f : (head >> 2) & 0x0f;
  let bytes = [1, 2, 4, 0][head & 3];
  if (isNew) {
    const first = b[at + 1];
    if (first < 192) return packet(tag, at + 2, first);
    if (first < 224)
      return packet(tag, at + 3, ((first - 192) << 8) + (b[at + 2] ?? 0) + 192);
    if (first !== 255) return null; // a partial length
    at++;
    bytes = 4;
  }
  if (bytes === 0 || at + 1 + bytes > b.length) return null;
  return packet(tag, at + 1 + bytes, b.readUIntBE(at + 1, bytes));
}
const packet = (tag, from, size) => ({ tag, from, end: from + size });

function pgpLengths(b) {
  let at = 0;
  while (at < b.length) {
    const next = pgpPacket(b, at);
    if (!next || (at === 0 && next.tag !== 5)) return false; // 5: a secret key comes first
    at = next.end;
  }
  return at === b.length;
}

/**
 * The format of `b`, or null when the lengths inside it do not add up to its size. `b` is what stands behind a header
 * that says PRIVATE KEY: a public key or a certificate has lengths that agree as well, so this says nothing about bytes
 * that no header announces. Null is no proof that `b` is not a key: some formats have no lengths.
 */
export function classify(b) {
  if (b.length < 8) return null;
  if (b.toString('latin1', 0, 15) === 'openssh-key-v1\0')
    return opensshLengths(b) ? 'openssh' : null;
  if (b.readUInt32BE(0) === 0x3f6ff9eb)
    return b.readUInt32BE(4) === b.length ? 'ssh.com' : null;
  if (b[0] === 0x30) return derLengths(b) ? 'der' : null;
  return pgpLengths(b) ? 'openpgp' : null;
}

// ---------------------------------------------------------------------------------------------------------------
// Bytes that nothing announces

/** The DER element at `at`: its tag, where its content starts and where it ends. Null when it does not fit. */
function element(b, at, limit) {
  const header = at < limit ? derHeader(b, at) : null;
  if (!header || header.from + header.size > limit) return null;
  return { tag: b[at], from: header.from, end: header.from + header.size };
}

/** The elements inside `parent`, or null when they do not fill it exactly (or are more than any key has). */
function inside(b, parent) {
  const found = [];
  for (let at = parent.from; at < parent.end; at = found.at(-1).end) {
    const next = element(b, at, parent.end);
    if (!next || found.length === 12) return null;
    found.push(next);
  }
  return found;
}

const INTEGER = 0x02;
const OCTETS = 0x04;
const OID = 0x06;
const SEQUENCE = 0x30;
/** The object identifier that the sequence `e` begins with (an algorithm), as hex. */
function algorithm(b, e) {
  const first = e?.tag === SEQUENCE ? element(b, e.from, e.end) : null;
  return first?.tag === OID ? b.toString('hex', first.from, first.end) : null;
}
const PBE = /^2a864886f70d01(?:05|0c01)/; // PKCS#5 and PKCS#12: encryption with a passphrase
const TPM_KEY = '6781050a0103';

const isTagged = e => (e.tag & 0xc0) === 0x80; // [0] and [1]: parameters, the public key

/** PKCS#8 with a passphrase: the algorithm of the encryption, and the encrypted key. */
const isEncrypted = (b, parts) =>
  parts.length === 2 &&
  parts[1].tag === OCTETS &&
  PBE.test(algorithm(b, parts[0]) ?? '');
/** PKCS#1 has 9 numbers (10 with more than two primes), a DSA key 6; a signature or a public key has 2. */
const isNumbers = parts =>
  [6, 9, 10].includes(parts.length) &&
  parts.slice(0, 9).every(e => e.tag === INTEGER);
/** SEC1: the version is 1, then the number itself. */
const isSec1 = (version, [, number, ...rest]) =>
  version === 1 && number.end - number.from >= 24 && rest.every(isTagged);
/** PKCS#8: the version, the algorithm, the key. */
const isPkcs8 = (b, [, kind, key, ...rest]) =>
  algorithm(b, kind) !== null && key?.tag === OCTETS && rest.every(isTagged);

/** Is `b` one DER element that has the structure of a private key? */
function isDerKey(b) {
  const top = element(b, 0, b.length);
  if (top?.tag !== SEQUENCE || top.end !== b.length) return false;
  const parts = inside(b, top);
  if (!parts || parts.length < 2) return false;
  const [first, second] = parts;
  if (first.tag === OID)
    return b.toString('hex', first.from, first.end) === TPM_KEY;
  if (first.tag === SEQUENCE) return isEncrypted(b, parts);
  const version = first.end - first.from === 1 ? b[first.from] : -1;
  if (first.tag !== INTEGER || version < 0 || version > 1) return false;
  if (second.tag === INTEGER) return isNumbers(parts);
  return second.tag === OCTETS ? isSec1(version, parts) : isPkcs8(b, parts);
}

// pkcs-12-bagtypes: a private key, and one with a passphrase. The bag of a certificate has another number.
const KEY_BAGS = ['2a864886f70d010c0a0101', '2a864886f70d010c0a0102'].map(oid =>
  Buffer.from(`060b${oid}`, 'hex')
);
/** A PKCS#12 file with a private key: the type of its bags is in the clear also when their content is not. */
function isPkcs12(b) {
  // SEQUENCE (also of indefinite length) { INTEGER 3, SEQUENCE ...
  const at = b[1] === 0x80 ? 2 : (derHeader(b)?.from ?? b.length);
  return (
    b[0] === SEQUENCE &&
    b.toString('hex', at, at + 4) === '02010330' &&
    KEY_BAGS.some(bag => b.includes(bag))
  );
}

/** A Java key store (JKS, JCEKS) with a private or a secret key. A trust store has certificates only. */
function isJavaStore(b) {
  const magic = b.length < 12 ? 0 : b.readUInt32BE(0);
  if (magic !== 0xfeedfeed && magic !== 0xcececece) return false;
  const version = b.readUInt32BE(4);
  let at = 12;
  const skip = bytes => {
    at = at + bytes <= b.length ? at + bytes : Infinity;
  };
  const text = () => skip(at + 2 <= b.length ? 2 + b.readUInt16BE(at) : 2);
  for (let left = b.readUInt32BE(8); left > 0 && at + 4 <= b.length; left--) {
    const tag = b.readUInt32BE(at);
    if (tag === 1 || tag === 3) return true;
    if (tag !== 2) return false;
    skip(4);
    text(); // the alias
    skip(8); // the date
    if (version === 2) text(); // the type of the certificate
    skip(at + 4 <= b.length ? 4 + b.readUInt32BE(at) : 4);
  }
  return false;
}

/**
 * The private key that `b` is, whole and with nothing around it: 'key', 'store' (a file that holds keys behind a
 * password: PKCS#12, JKS, JCEKS), or null.
 */
export function keyIn(b) {
  if (b.length < 40) return null;
  if (isJavaStore(b)) return 'store';
  if (b[0] === SEQUENCE)
    return isPkcs12(b) ? 'store' : isDerKey(b) ? 'key' : null;
  const format = classify(b);
  if (format !== 'openpgp') return format === null ? null : 'key';
  const version = b[pgpPacket(b, 0).from]; // it stands first in the packet of the key
  return version >= 3 && version <= 6 ? 'key' : null;
}
