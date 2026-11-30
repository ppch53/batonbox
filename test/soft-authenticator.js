// Software WebAuthn authenticator for tests: P-256 keys, hand-written CBOR/DER, fmt "none".
import { webcrypto } from 'node:crypto';

const crypto = webcrypto;

export function base64url(buffer) {
  return Buffer.from(buffer).toString('base64url');
}
export function fromBase64url(text) {
  return new Uint8Array(Buffer.from(text, 'base64url'));
}

function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
}

async function sha256(data) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', data));
}

// Minimal CBOR encoder for the shapes we need (maps of text keys, ints, bytes, text).
function cbor(value) {
  if (typeof value === 'number') {
    if (value >= 0) {
      if (value < 24) return new Uint8Array([value]);
      if (value < 256) return new Uint8Array([0x18, value]);
      const b = new Uint8Array(5); b[0] = 0x1a;
      new DataView(b.buffer).setUint32(1, value);
      return b;
    }
    const n = -1 - value; // negative ints: major type 1
    if (n < 24) return new Uint8Array([0x20 + n]);
    if (n < 256) return new Uint8Array([0x38, n]);
    const b = new Uint8Array(5); b[0] = 0x3a;
    new DataView(b.buffer).setUint32(1, n);
    return b;
  }
  if (typeof value === 'string') {
    const bytes = new TextEncoder().encode(value);
    return concat(cborHeader(3, bytes.length), bytes);
  }
  if (value instanceof Uint8Array) {
    return concat(cborHeader(2, value.length), value);
  }
  if (Array.isArray(value)) {
    return concat(cborHeader(4, value.length), ...value.map(cbor));
  }
  if (value instanceof Map) {
    return concat(cborHeader(5, value.size), ...[...value.entries()].flatMap(([k, v]) => [cbor(k), cbor(v)]));
  }
  throw new Error('unsupported cbor value');
}
function cborHeader(major, length) {
  const type = major << 5;
  if (length < 24) return new Uint8Array([type + length]);
  if (length < 256) return new Uint8Array([type + 24, length]);
  if (length < 65536) {
    const b = new Uint8Array(3); b[0] = type + 25;
    new DataView(b.buffer).setUint16(1, length);
    return b;
  }
  const b = new Uint8Array(5); b[0] = type + 26;
  new DataView(b.buffer).setUint32(1, length);
  return b;
}

// COSE key for a P-256 public point: {1:2, 3:-7, -1:1, -2:x, -3:y}
function coseKey(x, y) {
  return cbor(new Map([[1, 2], [3, -7], [-1, 1], [-2, x], [-3, y]]));
}

// Convert a raw P-256 ECDSA signature (r‖s) into DER encoding.
function derSign(raw) {
  const r = trimInt(raw.slice(0, 32));
  const s = trimInt(raw.slice(32, 64));
  const body = concat(new Uint8Array([0x02, r.length]), r, new Uint8Array([0x02, s.length]), s);
  return concat(new Uint8Array([0x30, body.length]), body);
}
function trimInt(bytes) {
  let at = 0;
  while (at < bytes.length - 1 && bytes[at] === 0 && !(bytes[at + 1] & 0x80)) at++;
  const out = bytes.slice(at);
  if (out[0] & 0x80) return concat(new Uint8Array([0]), out);
  return out;
}

export class SoftAuthenticator {
  constructor({ synced = false } = {}) {
    this.synced = synced; // synced passkeys report a constant counter, like iCloud/Google ones
    this.credentials = new Map(); // credentialId(base64url) -> { keyPair, publicKeyRaw, counter }
  }

  // options: server registration options JSON; returns the browser-client JSON shape.
  async create(options, { origin = 'https://files.example.test', rpId } = {}) {
    const credentialId = crypto.getRandomValues(new Uint8Array(32));
    const keyPair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const raw = new Uint8Array(await crypto.subtle.exportKey('raw', keyPair.publicKey));
    const x = raw.slice(1, 33), y = raw.slice(33, 65);
    const clientDataJSON = new TextEncoder().encode(JSON.stringify({
      type: 'webauthn.create', challenge: options.challenge, origin, crossOrigin: false
    }));
    const effectiveRpId = rpId ?? options.rp.id;
    const rpIdHash = await sha256(new TextEncoder().encode(effectiveRpId));
    const flags = 0x01 | 0x04 | 0x40; // UP | UV | AT
    const counter = new Uint8Array(4);
    const aaguid = new Uint8Array(16);
    const idLength = new Uint8Array(2);
    new DataView(idLength.buffer).setUint16(0, credentialId.length);
    const attested = concat(aaguid, idLength, credentialId, coseKey(x, y));
    const authData = concat(rpIdHash, new Uint8Array([flags]), counter, attested);
    const attestationObject = base64url(cbor(new Map([
      ['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]
    ])));
    this.credentials.set(base64url(credentialId), { keyPair, counter: 0, rpId: effectiveRpId });
    return {
      id: base64url(credentialId), rawId: base64url(credentialId), type: 'public-key',
      authenticatorAttachment: 'platform', clientExtensionResults: {},
      response: {
        clientDataJSON: base64url(clientDataJSON), attestationObject,
        transports: ['internal']
      }
    };
  }

  async get(options, { origin = 'https://files.example.test', rpId, credentialId } = {}) {
    const effectiveRpId = rpId ?? options.rpId;
    const entry = credentialId ? this.credentials.get(credentialId)
      : [...this.credentials.entries()].map(([id, v]) => ({ id, ...v })).find(c => c.rpId === effectiveRpId);
    if (!entry) throw new Error('no credential for rpId ' + effectiveRpId);
    const id = entry.id ?? credentialId;
    const record = this.credentials.get(id);
    if (!this.synced) record.counter += 1;
    const clientDataJSON = new TextEncoder().encode(JSON.stringify({
      type: 'webauthn.get', challenge: options.challenge, origin, crossOrigin: false
    }));
    const rpIdHash = await sha256(new TextEncoder().encode(effectiveRpId));
    const counter = new Uint8Array(4);
    new DataView(counter.buffer).setUint32(0, record.counter);
    const authData = concat(rpIdHash, new Uint8Array([0x01 | 0x04]), counter);
    const clientHash = await sha256(clientDataJSON);
    const signature = new Uint8Array(await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' }, record.keyPair.privateKey, concat(authData, clientHash)));
    return {
      id, rawId: id, type: 'public-key',
      authenticatorAttachment: 'platform', clientExtensionResults: {},
      response: {
        clientDataJSON: base64url(clientDataJSON), authenticatorData: base64url(authData),
        signature: base64url(derSign(signature)), userHandle: base64url(new TextEncoder().encode('local:owner'))
      }
    };
  }
}
