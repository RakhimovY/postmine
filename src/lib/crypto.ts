import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12;
const TAG_BYTES = 16;
const VERSION = 'v1';

export function getKey(): Buffer {
  const hex = process.env.CREDENTIALS_ENCRYPTION_KEY;
  if (!hex) {
    throw new Error('CREDENTIALS_ENCRYPTION_KEY env var is not set');
  }
  const key = Buffer.from(hex, 'hex');
  if (key.length !== 32) {
    throw new Error(
      `CREDENTIALS_ENCRYPTION_KEY must decode to exactly 32 bytes (got ${key.length})`
    );
  }
  return key;
}

export function encryptCredentials(obj: Record<string, unknown>): string {
  const key = getKey();
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv);

  const plaintext = JSON.stringify(obj);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();

  const ivB64 = iv.toString('base64url');
  const tagB64 = authTag.toString('base64url');
  const ctB64 = encrypted.toString('base64url');

  return `${VERSION}.${ivB64}.${tagB64}.${ctB64}`;
}

export function decryptCredentials(blob: string): Record<string, unknown> {
  const parts = blob.split('.');
  if (parts.length !== 4 || parts[0] !== VERSION) {
    throw new Error('Invalid credentials blob format');
  }

  const [, ivB64, tagB64, ctB64] = parts;

  let iv: Buffer;
  let authTag: Buffer;
  let ciphertext: Buffer;

  try {
    iv = Buffer.from(ivB64, 'base64url');
    authTag = Buffer.from(tagB64, 'base64url');
    ciphertext = Buffer.from(ctB64, 'base64url');
  } catch {
    throw new Error('Invalid credentials blob encoding');
  }

  if (iv.length !== IV_BYTES) {
    throw new Error('Invalid IV length in credentials blob');
  }
  if (authTag.length !== TAG_BYTES) {
    throw new Error('Invalid auth tag length in credentials blob');
  }

  const key = getKey();
  const decipher = createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(authTag);

  let plaintext: string;
  try {
    plaintext = decipher.update(ciphertext).toString('utf8') + decipher.final('utf8');
  } catch {
    throw new Error('Decryption failed: ciphertext may be tampered');
  }

  return JSON.parse(plaintext) as Record<string, unknown>;
}
