import { randomBytes } from 'crypto';

export const PUBLIC_ID_LENGTH = 11;

/** 8 random bytes encode to exactly 11 base64url characters. */
export function generatePublicId(): string {
  return randomBytes(8).toString('base64url');
}
