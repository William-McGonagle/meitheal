import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Digest } from '@meitheal/contracts';
import { digestJson, sha256 } from '@meitheal/contracts';

/** Synchronous SHA-256 of bytes or UTF-8 string → `sha256:<hex>`. */
export function sha256Sync(data: Uint8Array | string): Digest {
  const hash = createHash('sha256');
  hash.update(typeof data === 'string' ? Buffer.from(data, 'utf8') : data);
  return `sha256:${hash.digest('hex')}` as Digest;
}

/** SHA-256 of a file's contents. */
export async function sha256File(filePath: string): Promise<Digest> {
  const buf = await readFile(filePath);
  return sha256Sync(buf);
}

export { digestJson, sha256 };
