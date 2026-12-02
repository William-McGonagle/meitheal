import { createWriteStream } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { gunzipSync } from 'node:zlib';
import {
  ARCHIVE_MAX_DEPTH,
  ARCHIVE_MAX_ENTRIES,
  ARCHIVE_MAX_ENTRY_BYTES,
  ARCHIVE_MAX_PATH_LENGTH,
  ARCHIVE_MAX_TOTAL_BYTES,
} from './constants.js';
import { CompilerError, diagnostic } from './errors.js';
import { isWindowsReservedName } from './paths.js';

export type ArchiveEntryKind = 'file' | 'directory';

export interface SafeArchiveEntry {
  readonly path: string;
  readonly kind: ArchiveEntryKind;
  readonly size: number;
  readonly offset: number;
  readonly data?: Uint8Array;
}

export interface ArchiveInspection {
  readonly ok: boolean;
  readonly entries: readonly SafeArchiveEntry[];
  readonly totalBytes: number;
  readonly errors: readonly string[];
}

export interface ExtractArchiveResult {
  readonly filesWritten: readonly string[];
  readonly dirsCreated: readonly string[];
}

function parseOctal(buf: Buffer, start: number, len: number): number {
  const raw = buf
    .subarray(start, start + len)
    .toString('utf8')
    .replace(/\0/g, '')
    .trim();
  if (raw.length === 0) return 0;
  const n = Number.parseInt(raw, 8);
  return Number.isFinite(n) ? n : 0;
}

function readCString(buf: Buffer, start: number, len: number): string {
  const slice = buf.subarray(start, start + len);
  const z = slice.indexOf(0);
  return slice.subarray(0, z === -1 ? slice.length : z).toString('utf8');
}

function checksumOk(header: Buffer): boolean {
  let sum = 0;
  for (let i = 0; i < 512; i++) {
    sum += i >= 148 && i < 156 ? 32 : header[i]!;
  }
  const recorded = parseOctal(header, 148, 8);
  return sum === recorded;
}

function normalizeEntryPath(name: string, prefix: string): string | null {
  const combined = prefix.length > 0 ? `${prefix}/${name}` : name;
  let p = combined.replace(/\\/g, '/');
  while (p.startsWith('./')) p = p.slice(2);
  if (p.startsWith('/') || posix.isAbsolute(p)) return null;
  if (p.includes('\0')) return null;
  const parts = p.split('/').filter((s) => s.length > 0 && s !== '.');
  if (parts.some((s) => s === '..')) return null;
  if (parts.some((s) => isWindowsReservedName(s))) return null;
  if (parts.join('/').length > ARCHIVE_MAX_PATH_LENGTH) return null;
  if (parts.length > ARCHIVE_MAX_DEPTH) return null;
  return parts.join('/');
}

function maybeGunzip(data: Uint8Array): Uint8Array {
  if (data.length >= 2 && data[0] === 0x1f && data[1] === 0x8b) {
    return gunzipSync(data);
  }
  return data;
}

/**
 * Pure archive validator for `.tar` / `.tar.gz`.
 * Never extracts or executes. Returns a safe-extraction plan or errors.
 */
export function inspectArchive(archive: Uint8Array | Buffer): ArchiveInspection {
  const errors: string[] = [];
  let bytes: Uint8Array;
  try {
    bytes = maybeGunzip(archive instanceof Buffer ? new Uint8Array(archive) : archive);
  } catch {
    return { ok: false, entries: [], totalBytes: 0, errors: ['invalid gzip/tar payload'] };
  }

  const buf = Buffer.from(bytes);
  const entries: SafeArchiveEntry[] = [];
  const seen = new Map<string, string>(); // lowercased → original
  let offset = 0;
  let totalBytes = 0;

  while (offset + 512 <= buf.length) {
    const header = buf.subarray(offset, offset + 512);
    offset += 512;

    // Two zero blocks = EOF
    if (header.every((b) => b === 0)) break;

    if (!checksumOk(header)) {
      errors.push(`invalid tar checksum at offset ${offset - 512}`);
      break;
    }

    const name = readCString(header, 0, 100);
    const prefix = readCString(header, 345, 155);
    const size = parseOctal(header, 124, 12);
    const typeflag = String.fromCharCode(header[156] ?? 0);
    const linkname = readCString(header, 157, 100);
    const dataOffset = offset;
    const padded = Math.ceil(size / 512) * 512;
    offset += padded;

    if (entries.length >= ARCHIVE_MAX_ENTRIES) {
      errors.push(`entry count exceeds ${ARCHIVE_MAX_ENTRIES}`);
      break;
    }
    if (size > ARCHIVE_MAX_ENTRY_BYTES) {
      errors.push(`entry ${name} exceeds per-entry size limit`);
      continue;
    }
    if (totalBytes + size > ARCHIVE_MAX_TOTAL_BYTES) {
      errors.push(`archive total size exceeds ${ARCHIVE_MAX_TOTAL_BYTES}`);
      break;
    }

    // Reject links and special files
    if (typeflag === '1' || typeflag === '2') {
      errors.push(`rejected link entry ${name} -> ${linkname}`);
      continue;
    }
    if (typeflag === '3' || typeflag === '4' || typeflag === '6') {
      errors.push(`rejected device/special entry ${name}`);
      continue;
    }
    // GNU long name / pax — reject for safety (tests use short ustar names)
    if (typeflag === 'L' || typeflag === 'K' || typeflag === 'x' || typeflag === 'g') {
      errors.push(`rejected extended tar header type ${typeflag} for ${name}`);
      continue;
    }

    const kind: ArchiveEntryKind | null =
      typeflag === '5' || (typeflag === '0' && name.endsWith('/'))
        ? 'directory'
        : typeflag === '0' || typeflag === '\0'
          ? 'file'
          : null;

    if (kind === null) {
      errors.push(`unsupported tar typeflag ${JSON.stringify(typeflag)} for ${name}`);
      continue;
    }

    const safePath = normalizeEntryPath(name.replace(/\/$/, ''), prefix);
    if (safePath === null) {
      errors.push(`rejected unsafe path: ${prefix}/${name}`);
      continue;
    }

    const lower = safePath.toLowerCase();
    const prior = seen.get(lower);
    if (prior !== undefined) {
      errors.push(
        prior === safePath
          ? `duplicate path: ${safePath}`
          : `case-colliding paths: ${prior} vs ${safePath}`,
      );
      continue;
    }
    seen.set(lower, safePath);

    // If linkname looks like a traversal even for non-links, ignore — already rejected links.

    let data: Uint8Array | undefined;
    if (kind === 'file') {
      if (dataOffset + size > buf.length) {
        errors.push(`truncated file data for ${safePath}`);
        continue;
      }
      data = new Uint8Array(buf.subarray(dataOffset, dataOffset + size));
      totalBytes += size;
    }

    const entry: SafeArchiveEntry = {
      path: safePath,
      kind,
      size: kind === 'file' ? size : 0,
      offset: dataOffset,
      ...(data !== undefined ? { data } : {}),
    };
    entries.push(entry);
  }

  return {
    ok: errors.length === 0,
    entries,
    totalBytes,
    errors,
  };
}

/**
 * Extract only regular files/dirs validated by {@link inspectArchive}.
 * NEVER executes archive contents or follows symlinks.
 */
export async function extractArchiveSafely(
  archive: Uint8Array | Buffer,
  destDir: string,
): Promise<ExtractArchiveResult> {
  const plan = inspectArchive(archive);
  if (!plan.ok) {
    throw new CompilerError('VALIDATION_FAILED', 'archive failed safety inspection', {
      diagnostics: plan.errors.map((e) => diagnostic('error', 'ARCHIVE_UNSAFE', e)),
      details: { errors: plan.errors },
    });
  }

  await mkdir(destDir, { recursive: true });
  const filesWritten: string[] = [];
  const dirsCreated: string[] = [];

  // Directories first (stable)
  const dirs = plan.entries
    .filter((e) => e.kind === 'directory')
    .sort((a, b) => a.path.localeCompare(b.path));
  const files = plan.entries
    .filter((e) => e.kind === 'file')
    .sort((a, b) => a.path.localeCompare(b.path));

  for (const d of dirs) {
    const target = join(destDir, ...d.path.split('/'));
    // Ensure still under dest
    if (!target.startsWith(destDir)) {
      await rm(destDir, { recursive: true, force: true }).catch(() => undefined);
      throw new CompilerError('VALIDATION_FAILED', 'path escape during extract', {
        diagnostics: [diagnostic('error', 'ARCHIVE_PATH_ESCAPE', d.path)],
      });
    }
    await mkdir(target, { recursive: true });
    dirsCreated.push(d.path);
  }

  for (const f of files) {
    const target = join(destDir, ...f.path.split('/'));
    if (!target.startsWith(destDir)) {
      await rm(destDir, { recursive: true, force: true }).catch(() => undefined);
      throw new CompilerError('VALIDATION_FAILED', 'path escape during extract', {
        diagnostics: [diagnostic('error', 'ARCHIVE_PATH_ESCAPE', f.path)],
      });
    }
    await mkdir(dirname(target), { recursive: true });
    if (f.data === undefined) {
      throw new CompilerError('INTERNAL', `missing data for ${f.path}`);
    }
    await pipeline(
      Readable.from([Buffer.from(f.data)]),
      createWriteStream(target, { flags: 'wx' }),
    );
    filesWritten.push(f.path);
  }

  return { filesWritten, dirsCreated };
}

/** Build a minimal ustar tarball (test helper, also usable for fixtures). */
export function buildUstarTar(
  entries: readonly {
    readonly path: string;
    readonly content?: Uint8Array | string;
    readonly typeflag?: string;
    readonly linkname?: string;
  }[],
): Buffer {
  const chunks: Buffer[] = [];
  for (const ent of entries) {
    const content =
      ent.content === undefined
        ? Buffer.alloc(0)
        : typeof ent.content === 'string'
          ? Buffer.from(ent.content, 'utf8')
          : Buffer.from(ent.content);
    const header = Buffer.alloc(512, 0);
    const name = ent.path.slice(0, 100);
    header.write(name, 0, 100, 'utf8');
    header.write('0000644\0', 100, 8, 'utf8'); // mode
    header.write('0000000\0', 108, 8, 'utf8'); // uid
    header.write('0000000\0', 116, 8, 'utf8'); // gid
    const sizeOct = content.length.toString(8).padStart(11, '0') + '\0';
    header.write(sizeOct, 124, 12, 'utf8');
    header.write('00000000000\0', 136, 12, 'utf8'); // mtime
    header.write('        ', 148, 8, 'utf8'); // checksum placeholder
    const tf = ent.typeflag ?? (ent.path.endsWith('/') ? '5' : '0');
    header.write(tf, 156, 1, 'utf8');
    if (ent.linkname) header.write(ent.linkname.slice(0, 100), 157, 100, 'utf8');
    header.write('ustar\0', 257, 6, 'utf8');
    header.write('00', 263, 2, 'utf8');

    let sum = 0;
    for (let i = 0; i < 512; i++) sum += header[i]!;
    const checksum = sum.toString(8).padStart(6, '0') + '\0 ';
    header.write(checksum, 148, 8, 'utf8');

    chunks.push(header);
    if (tf === '0' || tf === '\0') {
      chunks.push(content);
      const pad = (512 - (content.length % 512)) % 512;
      if (pad > 0) chunks.push(Buffer.alloc(pad, 0));
    }
  }
  chunks.push(Buffer.alloc(1024, 0)); // two zero blocks
  return Buffer.concat(chunks);
}
