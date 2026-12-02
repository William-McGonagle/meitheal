/**
 * Next-like string directives at the top of a source file (ADR-0013):
 *
 * ```ts
 * "use no-auth";   // public
 * "use api-key";   // control-plane API key
 * "use session";   // signed-in session (default for functions/pages)
 * ```
 *
 * Only the directive prologue is read — string-literal expression statements before the first
 * import / non-directive statement (like `"use strict"`). Parsing is purely lexical: no code runs.
 */

import type { AuthMode } from '@meitheal/manifest';

export type { AuthMode };

export interface ParsedSourceDirectives {
  readonly authMode?: AuthMode;
  /** Every directive string in prologue order (without quotes), recognised or not. */
  readonly raw: readonly string[];
}

const DIRECTIVE_AUTH: Readonly<Record<string, AuthMode>> = {
  'use no-auth': 'none',
  'use api-key': 'api-key',
  'use session': 'session',
};

// Sticky matchers, applied at a moving index.
const TRIVIA = /(?:\s+|\/\/[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)+/y;
const DIRECTIVE = /(?:"([^"\\\n\r]*)"|'([^'\\\n\r]*)')[ \t]*(?:;|(?=\r?\n|$)|(?=\/\/|\/\*))/y;
const SHEBANG = /#![^\n]*(?:\n|$)/y;

/**
 * Parse the leading directive prologue of `source`.
 * Multiple auth directives: the last one wins. Unknown directives (e.g. `"use client"`) are kept
 * in `raw` but do not affect `authMode`.
 */
export function parseSourceDirectives(source: string): ParsedSourceDirectives {
  const raw: string[] = [];
  let authMode: AuthMode | undefined;
  let i = source.charCodeAt(0) === 0xfeff ? 1 : 0;

  SHEBANG.lastIndex = i;
  const shebang = SHEBANG.exec(source);
  if (shebang !== null) i = SHEBANG.lastIndex;

  for (;;) {
    TRIVIA.lastIndex = i;
    if (TRIVIA.exec(source) !== null) i = TRIVIA.lastIndex;

    DIRECTIVE.lastIndex = i;
    const m = DIRECTIVE.exec(source);
    if (m === null) break;
    const text = (m[1] ?? m[2])!;
    raw.push(text);
    const mode = Object.hasOwn(DIRECTIVE_AUTH, text) ? DIRECTIVE_AUTH[text] : undefined;
    if (mode !== undefined) authMode = mode;
    i = DIRECTIVE.lastIndex;
  }

  return { ...(authMode !== undefined ? { authMode } : {}), raw };
}
