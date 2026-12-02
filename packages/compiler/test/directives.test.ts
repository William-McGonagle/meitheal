import { describe, expect, it } from 'vitest';
import { parseSourceDirectives } from '../src/directives.js';

describe('parseSourceDirectives', () => {
  it('returns nothing for empty / directive-free source', () => {
    expect(parseSourceDirectives('')).toEqual({ raw: [] });
    expect(parseSourceDirectives("import { z } from 'zod';\n")).toEqual({ raw: [] });
  });

  it.each([
    ['"use no-auth";', 'none', 'use no-auth'],
    ['"use api-key";', 'api-key', 'use api-key'],
    ['"use session";', 'session', 'use session'],
  ] as const)('maps %s to authMode %s', (src, mode, raw) => {
    expect(parseSourceDirectives(`${src}\nexport const x = 1;\n`)).toEqual({
      authMode: mode,
      raw: [raw],
    });
  });

  it('accepts single quotes and a missing semicolon', () => {
    expect(parseSourceDirectives(`'use no-auth';\nexport {};`).authMode).toBe('none');
    expect(parseSourceDirectives(`'use api-key'\nimport x from 'y';`).authMode).toBe('api-key');
    expect(parseSourceDirectives(`"use session"`).authMode).toBe('session');
  });

  it('last auth directive wins', () => {
    const r = parseSourceDirectives(`"use no-auth";\n"use api-key";\n"use session";\nimport 'x';`);
    expect(r.authMode).toBe('session');
    expect(r.raw).toEqual(['use no-auth', 'use api-key', 'use session']);
  });

  it('keeps unrelated directives in raw without affecting authMode', () => {
    const r = parseSourceDirectives(`"use client";\n"use strict";\nimport x from 'y';`);
    expect(r.authMode).toBeUndefined();
    expect(r.raw).toEqual(['use client', 'use strict']);
  });

  it('mixes unknown directives with auth directives', () => {
    const r = parseSourceDirectives(`"use strict";\n"use no-auth";`);
    expect(r).toEqual({ authMode: 'none', raw: ['use strict', 'use no-auth'] });
  });

  it('skips leading whitespace, BOM, shebang, line and block comments', () => {
    const src = [
      '\uFEFF#!/usr/bin/env node',
      '',
      '// header comment',
      '/* block',
      '   comment */',
      '  "use no-auth"; // trailing',
      '/* x */ "use session" /* y */;',
      "import a from 'b';",
    ].join('\n');
    const r = parseSourceDirectives(src);
    expect(r.raw).toEqual(['use no-auth', 'use session']);
    expect(r.authMode).toBe('session');
  });

  it('handles CRLF line endings', () => {
    expect(parseSourceDirectives('"use no-auth"\r\nimport x from "y";\r\n').authMode).toBe('none');
  });

  it('stops at the first import (directives after code are ignored)', () => {
    const r = parseSourceDirectives(`import { z } from 'zod';\n"use no-auth";\n`);
    expect(r).toEqual({ raw: [] });
  });

  it('stops at the first non-directive statement', () => {
    const r = parseSourceDirectives(`"use session";\nconst x = 1;\n"use no-auth";\n`);
    expect(r).toEqual({ authMode: 'session', raw: ['use session'] });
  });

  it('does not treat string expressions as directives', () => {
    expect(parseSourceDirectives(`"use no-auth".length;\n`).authMode).toBeUndefined();
    expect(parseSourceDirectives(`"use no-auth" + "x";\n`).authMode).toBeUndefined();
    expect(parseSourceDirectives(`"use no-auth"(1);\n`).authMode).toBeUndefined();
  });

  it('does not recognise a directive inside a comment or template literal', () => {
    expect(parseSourceDirectives(`// "use no-auth";\nexport {};`).authMode).toBeUndefined();
    expect(parseSourceDirectives('`use no-auth`;\n').authMode).toBeUndefined();
    expect(parseSourceDirectives(`/* "use no-auth"; */ export {};`).authMode).toBeUndefined();
  });

  it('is case- and whitespace-sensitive for recognised auth modes', () => {
    expect(parseSourceDirectives(`"use No-Auth";`)).toEqual({ raw: ['use No-Auth'] });
    expect(parseSourceDirectives(`"use  no-auth";`)).toEqual({ raw: ['use  no-auth'] });
    expect(parseSourceDirectives(`"use noauth";`).authMode).toBeUndefined();
  });

  it('ignores strings with escapes (not a plain directive literal)', () => {
    expect(parseSourceDirectives(`"use \\u006eo-auth";`)).toEqual({ raw: [] });
  });

  it('does not allow prototype keys to resolve an auth mode', () => {
    expect(parseSourceDirectives(`"constructor";\n"__proto__";`)).toEqual({
      raw: ['constructor', '__proto__'],
    });
  });

  it('accepts two directives on one line', () => {
    expect(parseSourceDirectives(`"use strict"; "use api-key";\n`)).toEqual({
      authMode: 'api-key',
      raw: ['use strict', 'use api-key'],
    });
  });

  it('is linear on large pathological inputs', () => {
    const big = '/* ' + 'x'.repeat(200_000) + ' */\n' + '"use session";\n' + ' '.repeat(100_000);
    const started = Date.now();
    expect(parseSourceDirectives(big).authMode).toBe('session');
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
