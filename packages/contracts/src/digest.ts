import { z } from 'zod';
import { canonicalize } from './canonical-json.js';
import { PlatformError } from './errors.js';

/** Content digests are always `sha256:<64 lowercase hex>`. */
export const digestSchema = z
  .string()
  .regex(/^sha256:[0-9a-f]{64}$/, 'must be sha256:<hex>')
  .brand<'Digest'>();
export type Digest = z.infer<typeof digestSchema>;

const encoder = new TextEncoder();

function toHex(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
}

/** SHA-256 of raw bytes or a UTF-8 string using the platform-neutral Web Crypto API. */
export async function sha256(data: Uint8Array | string): Promise<Digest> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new PlatformError('CAPABILITY_UNAVAILABLE', 'Web Crypto is unavailable');
  const bytes = typeof data === 'string' ? encoder.encode(data) : data;
  const hash = await subtle.digest('SHA-256', bytes as unknown as BufferSource);
  return `sha256:${toHex(hash)}` as Digest;
}

/** Digest of the canonical JSON form of a value. Equal values always produce equal digests. */
export async function digestJson(value: unknown): Promise<Digest> {
  return sha256(canonicalize(value));
}
