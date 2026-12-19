import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const VERSION = 1;
const IV_LENGTH = 12;
const TAG_LENGTH = 16;

/** Encrypts with AES-256-GCM. The result is a version byte, the IV, the auth tag and the ciphertext. */
export function seal(key: Buffer, plaintext: Buffer): Buffer {
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([Buffer.from([VERSION]), iv, cipher.getAuthTag(), ciphertext]);
}

/** Decrypts what seal() produced. Throws if the key is wrong or a single byte was changed. */
export function open(key: Buffer, box: Buffer): Buffer {
  if (box[0] !== VERSION) throw new Error(`Encrypted value has version ${String(box[0])}; expected ${VERSION}`);
  const iv = box.subarray(1, 1 + IV_LENGTH);
  const tag = box.subarray(1 + IV_LENGTH, 1 + IV_LENGTH + TAG_LENGTH);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(box.subarray(1 + IV_LENGTH + TAG_LENGTH)), decipher.final()]);
}
