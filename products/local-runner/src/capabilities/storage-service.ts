/**
 * Local content-addressed file storage (Phase 13.02).
 * Bytes under `.platform/files/sha256/<ab>/<digest>`; metadata in control DB.
 * Apps receive scoped expiring refs — never raw paths.
 */

import {
  createReadStream,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { PlatformError } from '@meitheal/contracts';
import {
  DEFAULT_DOWNLOAD_REF_TTL_SECONDS,
  MAX_DOWNLOAD_REF_TTL_SECONDS,
  MAX_STORAGE_BYTES,
  assertAllowedContentType,
  assertSafeFileName,
  deleteStorageFile,
  digestOfBytes,
  getStorageFile,
  hashToken,
  insertDownloadRef,
  insertStorageFile,
  newDownloadToken,
  newStorageFileId,
  purgeExpiredDownloadRefs,
  resolveDownloadRef,
  upsertStorageBlob,
  type StorageFileRow,
} from '@meitheal/adapter-sqlite';
import { ensurePrivateDir, PRIVATE_DIR_MODE, PRIVATE_FILE_MODE } from '@meitheal/adapter-local';

export interface StorageService {
  put(input: {
    installationId: string;
    appId: string;
    actorUserId: string | null;
    data: Uint8Array;
    contentType?: string;
    fileName?: string;
  }): Promise<{
    fileId: string;
    digest: string;
    size: number;
    contentType: string;
    fileName: string;
  }>;
  stat(installationId: string, fileId: string): StorageFileRow | undefined;
  createDownloadRef(
    installationId: string,
    fileId: string,
    ttlSeconds?: number,
  ): { ref: string; expiresAt: string };
  readByRef(installationId: string, ref: string): { bytes: Uint8Array; object: StorageFileRow };
  delete(installationId: string, fileId: string): void;
  openReadStream(digest: string): NodeJS.ReadableStream;
}

function blobPath(filesRoot: string, digest: string): string {
  if (!digest.startsWith('sha256:') || digest.length !== 71) {
    throw new PlatformError('VALIDATION_FAILED', 'Invalid content digest');
  }
  const hex = digest.slice('sha256:'.length);
  if (!/^[a-f0-9]{64}$/.test(hex)) {
    throw new PlatformError('VALIDATION_FAILED', 'Invalid content digest');
  }
  return join(filesRoot, 'sha256', hex.slice(0, 2), hex);
}

function assertInsideFilesRoot(filesRoot: string, candidate: string): void {
  // Normalize both sides through the same root realpath so macOS /var↔/private/var cannot diverge.
  let rootReal: string;
  try {
    rootReal = realpathSync(filesRoot);
  } catch {
    rootReal = resolve(filesRoot);
  }
  const resolvedRoot = resolve(filesRoot);
  const resolvedCandidate = resolve(candidate);
  if (resolvedCandidate !== resolvedRoot && !resolvedCandidate.startsWith(resolvedRoot + '/')) {
    throw new PlatformError('PERMISSION_DENIED', 'Path traversal denied');
  }
  let candidateReal: string;
  try {
    candidateReal = realpathSync(candidate);
  } catch {
    const suffix = resolvedCandidate.slice(resolvedRoot.length);
    candidateReal = resolve(rootReal + suffix);
  }
  if (candidateReal !== rootReal && !candidateReal.startsWith(rootReal + '/')) {
    throw new PlatformError('PERMISSION_DENIED', 'Path traversal denied');
  }
}

function assertNoUnsafeSymlink(path: string): void {
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink()) {
      throw new PlatformError('PERMISSION_DENIED', 'Symlink rejected');
    }
  } catch (err) {
    if (err instanceof PlatformError) throw err;
  }
}

export function createStorageService(options: {
  db: DatabaseSync;
  filesRoot: string;
  now?: () => Date;
}): StorageService {
  const now = options.now ?? (() => new Date());
  ensurePrivateDir(options.filesRoot);

  function writeBlob(digest: string, bytes: Uint8Array): void {
    const target = blobPath(options.filesRoot, digest);
    assertInsideFilesRoot(options.filesRoot, target);
    if (existsSync(target)) {
      assertNoUnsafeSymlink(target);
      return;
    }
    const dir = dirname(target);
    mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
    assertInsideFilesRoot(options.filesRoot, dir);
    const tmp = join(dir, `.tmp-${randomBytes(6).toString('hex')}`);
    writeFileSync(tmp, bytes, { mode: PRIVATE_FILE_MODE, flag: 'wx' });
    try {
      chmodSync(tmp, PRIVATE_FILE_MODE);
    } catch {
      /* best-effort */
    }
    renameSync(tmp, target);
  }

  function readBlob(digest: string): Uint8Array {
    const target = blobPath(options.filesRoot, digest);
    assertInsideFilesRoot(options.filesRoot, target);
    if (!existsSync(target)) {
      throw new PlatformError('NOT_FOUND', 'Blob missing');
    }
    assertNoUnsafeSymlink(target);
    const st = lstatSync(target);
    if (!st.isFile()) {
      throw new PlatformError('PERMISSION_DENIED', 'Unsafe blob path');
    }
    return new Uint8Array(readFileSync(target));
  }

  return {
    async put(input) {
      if (input.data.byteLength > MAX_STORAGE_BYTES) {
        throw new PlatformError('RESOURCE_EXHAUSTED', 'File exceeds size limit');
      }
      const contentType = assertAllowedContentType(input.contentType);
      const fileName = assertSafeFileName(input.fileName ?? 'upload.bin');
      const digest = digestOfBytes(input.data);
      const t = now();
      upsertStorageBlob(options.db, {
        digest,
        sizeBytes: input.data.byteLength,
        contentType,
        now: t,
      });
      writeBlob(digest, input.data);
      const id = newStorageFileId();
      const row = insertStorageFile(options.db, {
        id,
        installationId: input.installationId,
        appId: input.appId,
        digest,
        fileName,
        contentType,
        sizeBytes: input.data.byteLength,
        createdBy: input.actorUserId,
        now: t,
      });
      return {
        fileId: row.id,
        digest: row.digest,
        size: row.sizeBytes,
        contentType: row.contentType,
        fileName: row.fileName,
      };
    },

    stat(installationId, fileId) {
      const row = getStorageFile(options.db, fileId);
      if (!row || row.installationId !== installationId) return undefined;
      return row;
    },

    createDownloadRef(installationId, fileId, ttlSeconds) {
      purgeExpiredDownloadRefs(options.db, now());
      const row = getStorageFile(options.db, fileId);
      if (!row || row.installationId !== installationId) {
        throw new PlatformError('NOT_FOUND', 'File not found');
      }
      const ttl = Math.min(
        Math.max(1, ttlSeconds ?? DEFAULT_DOWNLOAD_REF_TTL_SECONDS),
        MAX_DOWNLOAD_REF_TTL_SECONDS,
      );
      const t = now();
      const expiresAt = new Date(t.getTime() + ttl * 1000);
      const token = newDownloadToken();
      insertDownloadRef(options.db, {
        tokenHash: hashToken(token),
        fileId,
        installationId,
        expiresAt,
        now: t,
      });
      return { ref: token, expiresAt: expiresAt.toISOString() };
    },

    readByRef(installationId, ref) {
      purgeExpiredDownloadRefs(options.db, now());
      const row = resolveDownloadRef(options.db, ref, installationId, now());
      if (!row) {
        throw new PlatformError('NOT_FOUND', 'Download reference expired or invalid');
      }
      const bytes = readBlob(row.digest);
      return { bytes, object: row };
    },

    delete(installationId, fileId) {
      if (!deleteStorageFile(options.db, fileId, installationId)) {
        throw new PlatformError('NOT_FOUND', 'File not found');
      }
    },

    openReadStream(digest) {
      const target = blobPath(options.filesRoot, digest);
      assertInsideFilesRoot(options.filesRoot, target);
      assertNoUnsafeSymlink(target);
      return createReadStream(target);
    },
  };
}
