import { mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { discoverFileRoutes, pathSegmentsToRoute } from '../src/file-routes.js';
import type { ProjectLayout } from '../src/project.js';

function fakeProject(rootDir: string): ProjectLayout {
  return {
    rootDir,
    appEntry: join(rootDir, 'app.ts'),
    packageJsonPath: join(rootDir, 'package.json'),
    lockfilePath: join(rootDir, 'pnpm-lock.yaml'),
    lockfileName: 'pnpm-lock.yaml',
    dirs: {},
    generatedDir: join(rootDir, 'generated', 'platform'),
  };
}

describe('file-routes', () => {
  it('maps [param] segments to :param routes', () => {
    expect(pathSegmentsToRoute(['customers', '[customerId]'])).toBe('/customers/:customerId');
    expect(pathSegmentsToRoute(['customers'])).toBe('/customers');
  });

  it('discovers page and slot files', async () => {
    const root = join(tmpdir(), `platform-file-routes-${Date.now()}`);
    await mkdir(join(root, 'routes', 'customers', '[customerId]'), { recursive: true });
    await mkdir(join(root, 'slots', 'notes-panel'), { recursive: true });
    await writeFile(join(root, 'routes', 'customers', 'page.tsx'), 'export default {}');
    await writeFile(
      join(root, 'routes', 'customers', '[customerId]', 'page.tsx'),
      'export default {}',
    );
    await writeFile(join(root, 'slots', 'notes-panel', 'slot.tsx'), 'export default {}');
    try {
      const found = discoverFileRoutes(fakeProject(root));
      expect(found.pages.map((p) => p.route).sort()).toEqual([
        '/customers',
        '/customers/:customerId',
      ]);
      expect(found.slots.map((s) => s.folderName)).toEqual(['notes-panel']);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
