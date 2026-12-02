import { MAX_STRING_LENGTH } from './limits.js';

/**
 * C0 controls except tab / LF / CR. Lone surrogates are also rejected.
 * Text on the wire is always plain text — never HTML, never interpreted as markup.
 */
function hasUnsafeControl(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code === 0x09 || code === 0x0a || code === 0x0d) continue;
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function wellFormed(s: string): boolean {
  const fn = (s as unknown as { isWellFormed?: () => boolean }).isWellFormed;
  if (typeof fn === 'function') return fn.call(s);
  return !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);
}

/** True if `s` is safe plain text within length bounds (no unsafe controls, no lone surrogates). */
export function isSafePlainText(s: string, maxLength = MAX_STRING_LENGTH): boolean {
  if (typeof s !== 'string') return false;
  if (s.length > maxLength) return false;
  if (!wellFormed(s)) return false;
  if (hasUnsafeControl(s)) return false;
  return true;
}

/**
 * Strip unsafe control characters and truncate. Does NOT escape HTML — the renderer must
 * treat the result as text content only (never `innerHTML`). Idempotent for already-safe text.
 */
export function sanitizeText(input: unknown, maxLength = MAX_STRING_LENGTH): string {
  if (typeof input !== 'string') return '';
  let out = '';
  for (let i = 0; i < input.length && out.length < maxLength; i++) {
    const ch = input[i]!;
    const code = ch.charCodeAt(0);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = input[i + 1];
      if (next === undefined) break;
      const nextCode = next.charCodeAt(0);
      if (nextCode < 0xdc00 || nextCode > 0xdfff) continue;
      if (out.length + 2 > maxLength) break;
      out += ch + next;
      i++;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue;
    if (
      code <= 0x08 ||
      code === 0x0b ||
      code === 0x0c ||
      (code >= 0x0e && code <= 0x1f) ||
      code === 0x7f
    ) {
      continue;
    }
    out += ch;
  }
  return out;
}

function hasLeadingJsScheme(value: string): boolean {
  // Detect whitespace/control-smuggled javascript: without control-char regexes.
  let i = 0;
  while (i < value.length) {
    const code = value.charCodeAt(i);
    if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d || code <= 0x1f) {
      i++;
      continue;
    }
    break;
  }
  const slice = value.slice(i, i + 16).toLowerCase();
  return /^javascript\s*:/.test(slice);
}

/** Reject javascript:, data:, vbscript:, file:, blob:, and protocol-relative URLs. */
export function isUnsafeUrl(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0) return true;
  if (trimmed.startsWith('//')) return true;
  const lower = trimmed.toLowerCase();
  if (lower.startsWith('javascript:')) return true;
  if (lower.startsWith('data:')) return true;
  if (lower.startsWith('vbscript:')) return true;
  if (lower.startsWith('file:')) return true;
  if (lower.startsWith('blob:')) return true;
  if (hasLeadingJsScheme(trimmed)) return true;
  return false;
}

/** Internal app routes: must start with a single `/` and must not be protocol-relative or scheme-bearing. */
export function isInternalRoute(value: string): boolean {
  if (typeof value !== 'string') return false;
  if (value.length === 0 || value.length > 512) return false;
  if (!value.startsWith('/')) return false;
  if (value.startsWith('//')) return false;
  if (value.includes('\\')) return false;
  if (hasUnsafeControl(value)) return false;
  if (!wellFormed(value)) return false;
  if (/^[a-z][a-z0-9+.-]*:/i.test(value.slice(1))) return false;
  return !isUnsafeUrl(value);
}

/** External https URL allowed only when the host opts in. http and other schemes rejected. */
export function isAllowedExternalHttps(value: string): boolean {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) return false;
  if (isUnsafeUrl(value)) return false;
  try {
    const u = new URL(value);
    return u.protocol === 'https:';
  } catch {
    return false;
  }
}
