/**
 * Control-DB helpers for Phase 13 storage metadata, cache, notifications, fixture audit.
 * Blob bytes live on disk under the workspace files directory (runner-owned).
 */

import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { PlatformError, isJsonValue, type JsonValue } from '@meitheal/contracts';

const iso = (d: Date): string => d.toISOString();

export const MAX_STORAGE_BYTES = 32 * 1024 * 1024;
export const MAX_CACHE_VALUE_BYTES = 65_536;
export const MAX_CACHE_KEYS_PER_INSTALLATION = 256;
export const DEFAULT_DOWNLOAD_REF_TTL_SECONDS = 300;
export const MAX_DOWNLOAD_REF_TTL_SECONDS = 3600;
export const DEFAULT_CACHE_TTL_SECONDS = 300;
export const MAX_CACHE_TTL_SECONDS = 86_400;

const ALLOWED_CONTENT_TYPES = new Set([
  'application/octet-stream',
  'application/json',
  'text/plain',
  'text/csv',
  'image/png',
  'image/jpeg',
  'image/webp',
]);

export function assertSafeFileName(name: string): string {
  if (typeof name !== 'string' || name.length < 1 || name.length > 256) {
    throw new PlatformError('VALIDATION_FAILED', 'Invalid file name');
  }
  if (name.includes('\0') || name.includes('/') || name.includes('\\') || name.includes('..')) {
    throw new PlatformError('VALIDATION_FAILED', 'Unsafe file name');
  }
  return name;
}

export function assertAllowedContentType(contentType: string | undefined): string {
  const ct = (contentType ?? 'application/octet-stream').toLowerCase().split(';')[0]?.trim() ?? '';
  if (!ALLOWED_CONTENT_TYPES.has(ct)) {
    throw new PlatformError('VALIDATION_FAILED', `Unsupported content type: ${ct}`, {
      details: { contentType: ct },
    });
  }
  return ct;
}

export function digestOfBytes(bytes: Uint8Array): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

export function hashToken(token: string): string {
  return `sha256:${createHash('sha256').update(token, 'utf8').digest('hex')}`;
}

export function newStorageFileId(): string {
  return `sfile_${randomBytes(12).toString('hex')}`;
}

export function newDownloadToken(): string {
  return `sref_${randomBytes(24).toString('hex')}`;
}

export interface StorageFileRow {
  readonly id: string;
  readonly installationId: string;
  readonly appId: string;
  readonly digest: string;
  readonly fileName: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly createdBy: string | null;
  readonly createdAt: string;
}

function mapFile(r: Record<string, unknown>): StorageFileRow {
  return {
    id: String(r['id']),
    installationId: String(r['installation_id']),
    appId: String(r['app_id']),
    digest: String(r['digest']),
    fileName: String(r['file_name']),
    contentType: String(r['content_type']),
    sizeBytes: Number(r['size_bytes']),
    createdBy: r['created_by'] == null ? null : String(r['created_by']),
    createdAt: String(r['created_at']),
  };
}

export function upsertStorageBlob(
  db: DatabaseSync,
  input: { digest: string; sizeBytes: number; contentType: string; now: Date },
): void {
  db.prepare(
    `INSERT INTO storage_blobs (digest, size_bytes, content_type, created_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(digest) DO NOTHING`,
  ).run(input.digest, input.sizeBytes, input.contentType, iso(input.now));
}

export function insertStorageFile(
  db: DatabaseSync,
  input: {
    id: string;
    installationId: string;
    appId: string;
    digest: string;
    fileName: string;
    contentType: string;
    sizeBytes: number;
    createdBy: string | null;
    now: Date;
  },
): StorageFileRow {
  db.prepare(
    `INSERT INTO storage_files
      (id, installation_id, app_id, digest, file_name, content_type, size_bytes, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.id,
    input.installationId,
    input.appId,
    input.digest,
    input.fileName,
    input.contentType,
    input.sizeBytes,
    input.createdBy,
    iso(input.now),
  );
  return getStorageFile(db, input.id)!;
}

export function getStorageFile(db: DatabaseSync, fileId: string): StorageFileRow | undefined {
  const row = db.prepare(`SELECT * FROM storage_files WHERE id = ?`).get(fileId) as
    Record<string, unknown> | undefined;
  return row ? mapFile(row) : undefined;
}

export function deleteStorageFile(
  db: DatabaseSync,
  fileId: string,
  installationId: string,
): boolean {
  const result = db
    .prepare(`DELETE FROM storage_files WHERE id = ? AND installation_id = ?`)
    .run(fileId, installationId);
  return Number(result.changes) > 0;
}

export function insertDownloadRef(
  db: DatabaseSync,
  input: {
    tokenHash: string;
    fileId: string;
    installationId: string;
    expiresAt: Date;
    now: Date;
  },
): void {
  db.prepare(
    `INSERT INTO storage_download_refs (token_hash, file_id, installation_id, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(input.tokenHash, input.fileId, input.installationId, iso(input.expiresAt), iso(input.now));
}

export function resolveDownloadRef(
  db: DatabaseSync,
  token: string,
  installationId: string,
  now: Date,
): StorageFileRow | undefined {
  const tokenHash = hashToken(token);
  const row = db
    .prepare(
      `SELECT f.* FROM storage_download_refs r
       JOIN storage_files f ON f.id = r.file_id
       WHERE r.token_hash = ? AND r.installation_id = ? AND r.expires_at > ?`,
    )
    .get(tokenHash, installationId, iso(now)) as Record<string, unknown> | undefined;
  return row ? mapFile(row) : undefined;
}

export function purgeExpiredDownloadRefs(db: DatabaseSync, now: Date): number {
  const result = db
    .prepare(`DELETE FROM storage_download_refs WHERE expires_at <= ?`)
    .run(iso(now));
  return Number(result.changes);
}

export function cacheGet(
  db: DatabaseSync,
  installationId: string,
  key: string,
  now: Date,
): JsonValue | null {
  const row = db
    .prepare(
      `SELECT value_json, expires_at FROM capability_cache
       WHERE installation_id = ? AND cache_key = ?`,
    )
    .get(installationId, key) as { value_json: string; expires_at: string } | undefined;
  if (!row) return null;
  if (row.expires_at <= iso(now)) {
    db.prepare(`DELETE FROM capability_cache WHERE installation_id = ? AND cache_key = ?`).run(
      installationId,
      key,
    );
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(row.value_json);
    return isJsonValue(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function cacheSet(
  db: DatabaseSync,
  input: {
    installationId: string;
    key: string;
    value: JsonValue;
    ttlSeconds: number;
    now: Date;
  },
): void {
  const valueJson = JSON.stringify(input.value);
  const size = Buffer.byteLength(valueJson, 'utf8');
  if (size > MAX_CACHE_VALUE_BYTES) {
    throw new PlatformError('RESOURCE_EXHAUSTED', 'Cache value exceeds size limit');
  }
  const countRow = db
    .prepare(`SELECT COUNT(*) AS c FROM capability_cache WHERE installation_id = ?`)
    .get(input.installationId) as { c: number };
  const exists = db
    .prepare(`SELECT 1 AS x FROM capability_cache WHERE installation_id = ? AND cache_key = ?`)
    .get(input.installationId, input.key);
  if (!exists && Number(countRow.c) >= MAX_CACHE_KEYS_PER_INSTALLATION) {
    throw new PlatformError('RESOURCE_EXHAUSTED', 'Cache key limit exceeded for installation');
  }
  const expires = new Date(input.now.getTime() + input.ttlSeconds * 1000);
  db.prepare(
    `INSERT INTO capability_cache (installation_id, cache_key, value_json, size_bytes, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(installation_id, cache_key) DO UPDATE SET
       value_json = excluded.value_json,
       size_bytes = excluded.size_bytes,
       expires_at = excluded.expires_at,
       created_at = excluded.created_at`,
  ).run(input.installationId, input.key, valueJson, size, iso(expires), iso(input.now));
}

export function cacheDelete(db: DatabaseSync, installationId: string, key: string): void {
  db.prepare(`DELETE FROM capability_cache WHERE installation_id = ? AND cache_key = ?`).run(
    installationId,
    key,
  );
}

export function insertNotification(
  db: DatabaseSync,
  input: {
    id: string;
    userId: string;
    installationId: string;
    appId: string;
    title: string;
    body?: string;
    now: Date;
  },
): void {
  db.prepare(
    `INSERT INTO local_notifications
      (id, user_id, installation_id, app_id, title, body, created_at, read_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
  ).run(
    input.id,
    input.userId,
    input.installationId,
    input.appId,
    input.title,
    input.body ?? null,
    iso(input.now),
  );
}

export function recordFixtureUsage(
  db: DatabaseSync,
  input: {
    id: string;
    capability: string;
    fixtureId: string;
    installationId?: string;
    appId?: string;
    detail?: JsonValue;
    now: Date;
  },
): void {
  db.prepare(
    `INSERT INTO capability_fixture_usage
      (id, capability, fixture_id, installation_id, app_id, detail_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.id,
    input.capability,
    input.fixtureId,
    input.installationId ?? null,
    input.appId ?? null,
    input.detail === undefined ? null : JSON.stringify(input.detail),
    iso(input.now),
  );
}

export function insertConfigVersion(
  db: DatabaseSync,
  input: {
    installationId: string;
    version: number;
    configDigest: string;
    values: Record<string, string>;
    createdBy: string;
    now: Date;
  },
): void {
  db.prepare(
    `INSERT INTO installation_config_versions
      (installation_id, version, config_digest, values_json, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    input.installationId,
    input.version,
    input.configDigest,
    JSON.stringify(input.values),
    input.createdBy,
    iso(input.now),
  );
}

export function nextConfigVersion(db: DatabaseSync, installationId: string): number {
  const row = db
    .prepare(
      `SELECT COALESCE(MAX(version), 0) AS v FROM installation_config_versions WHERE installation_id = ?`,
    )
    .get(installationId) as { v: number };
  return Number(row.v) + 1;
}
