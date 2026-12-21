import * as crypto from 'node:crypto';

const ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const PUBLIC_ID_LENGTH = 12;
const ACCEPTED_BYTES = 248; // largest multiple of 62 <= 256

export function generatePublicId(): string {
  let result = '';
  while (result.length < PUBLIC_ID_LENGTH) {
    const bytes = crypto.randomBytes(PUBLIC_ID_LENGTH * 2);
    for (const byte of bytes) {
      if (byte >= ACCEPTED_BYTES) continue;
      result += ALPHABET[byte % ALPHABET.length];
      if (result.length === PUBLIC_ID_LENGTH) break;
    }
  }
  return result;
}
