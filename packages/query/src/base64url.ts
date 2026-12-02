import { PlatformError } from '@meitheal/contracts';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/** Encode bytes as base64url without padding (portable, no Node Buffer). */
export function encodeBase64Url(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!;
    const b = i + 1 < bytes.length ? bytes[i + 1]! : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2]! : 0;
    const triple = (a << 16) | (b << 8) | c;
    out += ALPHABET[(triple >> 18) & 63];
    out += ALPHABET[(triple >> 12) & 63];
    if (i + 1 < bytes.length) out += ALPHABET[(triple >> 6) & 63];
    if (i + 2 < bytes.length) out += ALPHABET[triple & 63];
  }
  return out;
}

/** Decode base64url (with or without padding) to bytes. */
export function decodeBase64Url(input: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(input)) {
    throw new PlatformError('INVALID_REQUEST', 'Cursor is not valid base64url');
  }
  const pad = (4 - (input.length % 4)) % 4;
  const padded = input + '='.repeat(pad);
  // Map url alphabet back to standard for a simple decoder.
  const standard = padded.replace(/-/g, '+').replace(/_/g, '/');
  const lookup = new Map<string, number>();
  const std = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  for (let i = 0; i < std.length; i++) lookup.set(std[i]!, i);

  const out: number[] = [];
  for (let i = 0; i < standard.length; i += 4) {
    const a = lookup.get(standard[i]!);
    const b = lookup.get(standard[i + 1]!);
    const cChar = standard[i + 2]!;
    const dChar = standard[i + 3]!;
    const c = cChar === '=' ? 0 : lookup.get(cChar);
    const d = dChar === '=' ? 0 : lookup.get(dChar);
    if (a === undefined || b === undefined || c === undefined || d === undefined) {
      throw new PlatformError('INVALID_REQUEST', 'Cursor is not valid base64url');
    }
    const triple = (a << 18) | (b << 12) | (c << 6) | d;
    out.push((triple >> 16) & 255);
    if (cChar !== '=') out.push((triple >> 8) & 255);
    if (dChar !== '=') out.push(triple & 255);
  }
  return new Uint8Array(out);
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true });

export function encodeUtf8Base64Url(text: string): string {
  return encodeBase64Url(textEncoder.encode(text));
}

export function decodeUtf8Base64Url(input: string): string {
  try {
    return textDecoder.decode(decodeBase64Url(input));
  } catch (cause) {
    if (cause instanceof PlatformError) throw cause;
    throw new PlatformError('INVALID_REQUEST', 'Cursor is not valid UTF-8', { cause });
  }
}
