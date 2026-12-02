import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { discoverApiRouteFiles, loadApiRoutes, resolveProject } from '../src/index.js';
import { makeTempProject, scaffoldMinimalApp } from './helpers.js';

function put(dir: string, rel: string, text: string): void {
  const abs = join(dir, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, text, 'utf8');
}

const ROUTE = (id: string, methods: string[] = ['GET'], header = ''): string =>
  `${header}
export const metadata = { id: '${id}', version: '2.1.0' };
${methods.map((m) => `export async function ${m}() { return new Response('${m}'); }`).join('\n')}
`;

describe('discoverApiRouteFiles', () => {
  it('maps api/**/route.* to public paths with [param] → :param', () => {
    const dir = makeTempProject('api-discover');
    scaffoldMinimalApp(dir);
    put(dir, 'api/route.ts', ROUTE('root'));
    put(dir, 'api/v1/customers/route.ts', ROUTE('customers.list'));
    put(dir, 'api/v1/customers/[customerId]/route.tsx', ROUTE('customers.get'));
    put(dir, 'api/v1/customers/helpers.ts', 'export const x = 1;');
    put(dir, 'api/.hidden/route.ts', ROUTE('hidden'));
    const found = discoverApiRouteFiles(resolveProject(dir));
    expect(found.map((f) => [f.relPath, f.path])).toEqual([
      ['api/route.ts', '/'],
      ['api/v1/customers/[customerId]/route.tsx', '/v1/customers/:customerId'],
      ['api/v1/customers/route.ts', '/v1/customers'],
    ]);
  });

  it('returns nothing when api/ is absent', () => {
    const dir = makeTempProject('api-none');
    scaffoldMinimalApp(dir);
    expect(discoverApiRouteFiles(resolveProject(dir))).toEqual([]);
  });

  it('rejects invalid segments and catch-alls', () => {
    const bad = makeTempProject('api-bad-seg');
    scaffoldMinimalApp(bad);
    put(bad, 'api/Bad_Seg/route.ts', ROUTE('x'));
    expect(() => discoverApiRouteFiles(resolveProject(bad))).toThrowError(/invalid path segment/);

    const rest = makeTempProject('api-catch-all');
    scaffoldMinimalApp(rest);
    put(rest, 'api/[...slug]/route.ts', ROUTE('x'));
    let caught: unknown;
    try {
      discoverApiRouteFiles(resolveProject(rest));
    } catch (e) {
      caught = e;
    }
    expect(caught).toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
  });
});

describe('loadApiRoutes', () => {
  it('collects method handlers, metadata and default api-key auth', async () => {
    const dir = makeTempProject('api-load');
    scaffoldMinimalApp(dir);
    put(dir, 'api/v1/customers/route.ts', ROUTE('customers.list', ['GET', 'POST', 'DELETE']));
    put(
      dir,
      'api/v1/customers/[customerId]/route.ts',
      ROUTE('customers.get', ['PATCH', 'HEAD', 'OPTIONS', 'PUT']),
    );
    const routes = await loadApiRoutes(resolveProject(dir));
    expect(routes.map((r) => r.route)).toEqual([
      {
        id: 'customers.get',
        version: '2.1.0',
        path: '/v1/customers/:customerId',
        methods: ['PUT', 'PATCH', 'HEAD', 'OPTIONS'],
        authMode: 'api-key',
        relPath: 'api/v1/customers/[customerId]/route.ts',
      },
      {
        id: 'customers.list',
        version: '2.1.0',
        path: '/v1/customers',
        methods: ['GET', 'POST', 'DELETE'],
        authMode: 'api-key',
        relPath: 'api/v1/customers/route.ts',
      },
    ]);
  });

  it('applies directive auth overrides and defaults version to 1.0.0', async () => {
    const dir = makeTempProject('api-auth');
    scaffoldMinimalApp(dir);
    put(dir, 'api/open/route.ts', ROUTE('open', ['GET'], '"use no-auth";'));
    put(dir, 'api/member/route.ts', ROUTE('member', ['GET'], "'use session';"));
    put(
      dir,
      'api/nover/route.ts',
      `export const metadata = { id: 'nover' };\nexport const GET = () => new Response('x');\n`,
    );
    const routes = await loadApiRoutes(resolveProject(dir));
    const by = Object.fromEntries(routes.map((r) => [r.route.id, r.route]));
    expect(by['open']?.authMode).toBe('none');
    expect(by['member']?.authMode).toBe('session');
    expect(by['nover']).toMatchObject({ authMode: 'api-key', version: '1.0.0' });
  });

  it('ignores non-function exports named like methods and non-HTTP exports', async () => {
    const dir = makeTempProject('api-nonfn');
    scaffoldMinimalApp(dir);
    put(
      dir,
      'api/x/route.ts',
      `export const metadata = { id: 'x' };\nexport const GET = () => new Response('ok');\nexport const POST = 'nope';\nexport const TRACE = () => new Response('t');\nexport const helper = () => 1;\n`,
    );
    const [route] = await loadApiRoutes(resolveProject(dir));
    expect(route?.route.methods).toEqual(['GET']);
  });

  it('requires metadata with an id', async () => {
    const dir = makeTempProject('api-nometa');
    scaffoldMinimalApp(dir);
    put(dir, 'api/x/route.ts', `export const GET = () => new Response('x');\n`);
    await expect(loadApiRoutes(resolveProject(dir))).rejects.toMatchObject({
      diagnostics: [expect.objectContaining({ code: 'API_ROUTE_METADATA' })],
    });

    const dir2 = makeTempProject('api-noid');
    scaffoldMinimalApp(dir2);
    put(
      dir2,
      'api/x/route.ts',
      `export const metadata = {};\nexport const GET = () => new Response('x');\n`,
    );
    await expect(loadApiRoutes(resolveProject(dir2))).rejects.toMatchObject({
      diagnostics: [expect.objectContaining({ code: 'API_ROUTE_METADATA' })],
    });
  });

  it('requires at least one HTTP handler', async () => {
    const dir = makeTempProject('api-nohandlers');
    scaffoldMinimalApp(dir);
    put(dir, 'api/x/route.ts', `export const metadata = { id: 'x' };\n`);
    await expect(loadApiRoutes(resolveProject(dir))).rejects.toMatchObject({
      diagnostics: [expect.objectContaining({ code: 'API_ROUTE_NO_HANDLERS' })],
    });
  });

  it('rejects duplicate route ids', async () => {
    const dir = makeTempProject('api-dupid');
    scaffoldMinimalApp(dir);
    put(dir, 'api/a/route.ts', ROUTE('same'));
    put(dir, 'api/b/route.ts', ROUTE('same'));
    await expect(loadApiRoutes(resolveProject(dir))).rejects.toMatchObject({
      diagnostics: [expect.objectContaining({ code: 'API_ROUTE_DUPLICATE_ID' })],
    });
  });
});
