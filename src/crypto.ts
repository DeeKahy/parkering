import { createCipheriv, createDecipheriv, randomBytes, createHash } from 'node:crypto';

/**
 * Wire-compatible with RustBot's `aes-gcm` crate output, so records written by
 * the Discord bot can be read here without re-encryption.
 *
 * Layout: base64( [12B nonce][ciphertext][16B tag] )
 *
 * The Rust side returns ciphertext||tag from `encrypt()` and prepends the nonce.
 * Node keeps the tag separate, hence the explicit split below.
 */
const NONCE_LEN = 12;
const TAG_LEN = 16;

export function encrypt(plaintext: string, key: Buffer): string {
  if (key.length !== 32) throw new Error(`key must be 32 bytes, got ${key.length}`);
  const nonce = randomBytes(NONCE_LEN);
  const c = createCipheriv('aes-256-gcm', key, nonce);
  const ct = Buffer.concat([c.update(plaintext, 'utf8'), c.final()]);
  return Buffer.concat([nonce, ct, c.getAuthTag()]).toString('base64');
}

export function decrypt(encoded: string, key: Buffer): string {
  if (key.length !== 32) throw new Error(`key must be 32 bytes, got ${key.length}`);
  const buf = Buffer.from(encoded, 'base64');
  if (buf.length < NONCE_LEN + TAG_LEN) throw new Error('ciphertext too short');
  const nonce = buf.subarray(0, NONCE_LEN);
  const tag = buf.subarray(buf.length - TAG_LEN);
  const ct = buf.subarray(NONCE_LEN, buf.length - TAG_LEN);
  const d = createDecipheriv('aes-256-gcm', key, nonce);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ct), d.final()]).toString('utf8');
}

/** Tokens are stored hashed so a database leak does not yield usable credentials. */
export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function newToken(): string {
  return randomBytes(32).toString('base64url');
}
