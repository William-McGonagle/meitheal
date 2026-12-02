/** Default max characters shown for a single cell before truncation. */
export const DEFAULT_CELL_MAX = 120;

/** Distinct plain-text marker for null / missing wire values. */
export const NULL_LABEL = '∅';

function isUnsafeChar(code: number): boolean {
  return (
    (code >= 0x00 && code <= 0x1f) ||
    code === 0x7f ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069) ||
    code === 0xfeff
  );
}

/**
 * Replace C0 controls, DEL, bidi overrides and zero-widths with visible `\uXXXX`
 * escapes so hostile strings stay plain text and cannot hide content.
 */
export function sanitizeText(value: string): string {
  let out = '';
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    out += isUnsafeChar(code) ? `\\u${code.toString(16).padStart(4, '0')}` : ch;
  }
  return out;
}

export function truncateText(value: string, maxLength = DEFAULT_CELL_MAX): string {
  if (value.length <= maxLength) return value;
  if (maxLength <= 1) return '…';
  return `${value.slice(0, maxLength - 1)}…`;
}

function compactJson(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return '[unserializable]';
  }
}

/**
 * Format a gateway wire value as a plain string for React text nodes.
 * Never returns HTML markup; callers must render as text (no dangerouslySetInnerHTML).
 */
export function formatCellValue(value: unknown, maxLength = DEFAULT_CELL_MAX): string {
  if (value === null || value === undefined) return NULL_LABEL;
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return sanitizeText(String(value));
    return truncateText(String(value), maxLength);
  }
  if (typeof value === 'bigint') return truncateText(value.toString(), maxLength);
  if (typeof value === 'string') {
    // bigint / decimal / timestamp / uuid / text all arrive as strings on the wire
    return truncateText(sanitizeText(value), maxLength);
  }
  if (typeof value === 'object') {
    return truncateText(sanitizeText(compactJson(value)), maxLength);
  }
  return truncateText(sanitizeText(String(value)), maxLength);
}

/** Human-readable file size for inventory (null → em dash). */
export function formatBytes(sizeBytes: number | null | undefined): string {
  if (sizeBytes === null || sizeBytes === undefined || !Number.isFinite(sizeBytes)) return '—';
  if (sizeBytes < 0) return '—';
  if (sizeBytes < 1024) return `${Math.round(sizeBytes)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'] as const;
  let n = sizeBytes / 1024;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i += 1;
  }
  const rounded = n >= 10 ? n.toFixed(0) : n.toFixed(1);
  return `${rounded} ${units[i]}`;
}

/** Short ISO-ish display; keeps the original string if it is already short. */
export function formatDateTime(iso: string): string {
  const trimmed = iso.trim();
  if (trimmed.length === 0) return '—';
  const d = Date.parse(trimmed);
  if (Number.isNaN(d)) return truncateText(sanitizeText(trimmed), 40);
  return new Date(d)
    .toISOString()
    .replace('T', ' ')
    .replace(/\.\d{3}Z$/, ' UTC');
}
