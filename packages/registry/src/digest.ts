import { canonicalize, digestJson, type Digest, type JsonValue } from '@meitheal/contracts';

/** Strip the `digest` field before hashing so the digest is of the payload. */
export function stripDigestField(value: unknown): JsonValue {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return value as JsonValue;
  }
  const { digest: _d, ...rest } = value as { digest?: unknown; [k: string]: unknown };
  void _d;
  return rest as unknown as JsonValue;
}

export async function digestOf(value: unknown): Promise<Digest> {
  return digestJson(value);
}

export function canonicalJson(value: unknown): string {
  return canonicalize(value);
}
