/**
 * Regression: permission denials must render an EmptyState message, not a blank screen.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SRC = join(import.meta.dirname, '..', 'src', 'views');

describe('403 user-visible empty states', () => {
  it('Apps / Releases / Interfaces / Workflows / RemoteViewPage surface denial copy', () => {
    const apps = readFileSync(join(SRC, 'AppsView.tsx'), 'utf8');
    const releases = readFileSync(join(SRC, 'ReleasesView.tsx'), 'utf8');
    const interfaces = readFileSync(join(SRC, 'InterfacesView.tsx'), 'utf8');
    const workflows = readFileSync(join(SRC, 'WorkflowsView.tsx'), 'utf8');
    const remote = readFileSync(join(SRC, 'RemoteViewPage.tsx'), 'utf8');
    const composed = readFileSync(join(SRC, 'ComposedInterfacePage.tsx'), 'utf8');

    for (const [name, src] of [
      ['AppsView', apps],
      ['ReleasesView', releases],
      ['InterfacesView', interfaces],
      ['WorkflowsView', workflows],
    ] as const) {
      expect(src, name).toMatch(/status === 403/);
      expect(src, name).toMatch(/EmptyState/);
      expect(src, name).toMatch(/do not have permission/i);
    }

    expect(remote).toMatch(/Access denied/);
    expect(remote).toMatch(/PERMISSION_DENIED|permission|denied|403/i);
    expect(composed).toMatch(/status === 403/);
    expect(composed).toMatch(/EmptyState/);
  });
});
