// Ed25519 identities via node:crypto (same curve as Stellar account keys).
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign as edSign, verify as edVerify, type KeyObject } from 'node:crypto';
import { canonicalize } from './canonical.ts';

const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

export interface Identity {
  publicKey: string; // raw 32 bytes, hex
  privateKey: KeyObject;
}

export function generateIdentity(): Identity {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return { publicKey: rawPublic(publicKey), privateKey };
}

/** Deterministic identity from a 32-byte hex seed (fixtures and tests only). */
export function identityFromSeed(seedHex: string): Identity {
  const seed = Buffer.from(seedHex, 'hex');
  if (seed.length !== 32) throw new Error('seed must be 32 bytes');
  const privateKey = createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, seed]), format: 'der', type: 'pkcs8' });
  return { publicKey: rawPublic(createPublicKey(privateKey)), privateKey };
}

function rawPublic(k: KeyObject): string {
  const der = k.export({ format: 'der', type: 'spki' });
  return Buffer.from(der.subarray(der.length - 32)).toString('hex');
}

function publicFromHex(hex: string): KeyObject {
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error('public key must be 32-byte hex');
  return createPublicKey({ key: Buffer.concat([SPKI_PREFIX, Buffer.from(hex, 'hex')]), format: 'der', type: 'spki' });
}

/** Sign the canonical form of a domain-separated message. */
export function signMessage(id: Identity, message: { domain: string } & Record<string, unknown>): string {
  return edSign(null, Buffer.from(canonicalize(message)), id.privateKey).toString('hex');
}

export function verifyMessage(publicKey: string, message: { domain: string } & Record<string, unknown>, signature: string): boolean {
  try {
    if (!/^[0-9a-f]{128}$/.test(signature)) return false;
    return edVerify(null, Buffer.from(canonicalize(message)), publicFromHex(publicKey), Buffer.from(signature, 'hex'));
  } catch {
    return false;
  }
}
