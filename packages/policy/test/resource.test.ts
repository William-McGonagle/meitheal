import { describe, expect, it } from 'vitest';
import {
  buildResourceId,
  parseResourceId,
  parseResourcePattern,
  resourceMatches,
} from '../src/index.js';

describe('resource IDs', () => {
  it('parses and builds exact resources', () => {
    expect(parseResourceId('workspace')).toEqual({ kind: 'workspace' });
    expect(buildResourceId({ kind: 'workspace' })).toBe('workspace');

    expect(parseResourceId('db/crm')).toEqual({ kind: 'db', alias: 'crm' });
    expect(buildResourceId({ kind: 'db', alias: 'crm' })).toBe('db/crm');

    expect(parseResourceId('db/crm/table/customers')).toEqual({
      kind: 'table',
      alias: 'crm',
      tableId: 'customers',
    });

    expect(parseResourceId('function/notes.create')).toEqual({
      kind: 'function',
      functionId: 'notes.create',
    });

    expect(parseResourceId('interface/billing.v1')).toEqual({
      kind: 'interface',
      interfaceId: 'billing.v1',
    });
  });

  it('rejects malformed resource ids', () => {
    for (const bad of [
      '',
      'DB/crm',
      'db/',
      'db/CRM',
      'db/a/table/',
      'db/a/table/../x',
      'fn/x',
      'workspace/extra',
      'db/a/*',
      'function/',
      '../etc',
    ]) {
      expect(parseResourceId(bad), bad).toBeNull();
    }
  });

  it('parses trailing /* patterns only', () => {
    expect(parseResourcePattern('db/crm/*')).toEqual({
      kind: 'wildcard',
      prefix: 'db/crm',
    });
    expect(parseResourcePattern('db/*')).toEqual({ kind: 'wildcard', prefix: 'db' });
    expect(parseResourcePattern('function/*')).toEqual({
      kind: 'wildcard',
      prefix: 'function',
    });
    expect(parseResourcePattern('workspace')).toEqual({
      kind: 'exact',
      resource: { kind: 'workspace' },
      id: 'workspace',
    });

    for (const bad of ['*', '*/x', 'db/*/table/x', 'db/a/**', 'db/a*/table/x', 'foo/*']) {
      expect(parseResourcePattern(bad), bad).toBeNull();
    }
  });
});

describe('resourceMatches wildcard boundaries', () => {
  it('exact match only for exact patterns', () => {
    expect(resourceMatches('db/crm', 'db/crm')).toBe(true);
    expect(resourceMatches('db/crm', 'db/crm/table/x')).toBe(false);
  });

  it('does not over-match across segment boundaries', () => {
    expect(resourceMatches('db/a/*', 'db/a')).toBe(true);
    expect(resourceMatches('db/a/*', 'db/a/table/x')).toBe(true);
    expect(resourceMatches('db/a/*', 'db/ab/table/x')).toBe(false);
    expect(resourceMatches('db/a/*', 'db/a2/table/x')).toBe(false);
    expect(resourceMatches('db/a/*', 'db/b/table/x')).toBe(false);
  });

  it('top-level wildcards stay on their kind', () => {
    expect(resourceMatches('db/*', 'db/crm')).toBe(true);
    expect(resourceMatches('db/*', 'db/crm/table/x')).toBe(true);
    expect(resourceMatches('db/*', 'function/x')).toBe(false);
    expect(resourceMatches('function/*', 'function/notes.create')).toBe(true);
    expect(resourceMatches('function/*', 'db/crm')).toBe(false);
  });

  it('supports workspace administrative areas', () => {
    expect(parseResourceId('workspace/logs')).toEqual({ kind: 'workspace-area', area: 'logs' });
    expect(buildResourceId({ kind: 'workspace-area', area: 'users' })).toBe('workspace/users');
    expect(parseResourceId('workspace/apps')).toEqual({ kind: 'workspace-area', area: 'apps' });
    expect(parseResourceId('workspace/releases')).toEqual({
      kind: 'workspace-area',
      area: 'releases',
    });
    expect(parseResourceId('workspace/functions')).toEqual({
      kind: 'workspace-area',
      area: 'functions',
    });
    expect(parseResourceId('workspace/interfaces')).toEqual({
      kind: 'workspace-area',
      area: 'interfaces',
    });
    expect(parseResourceId('workspace/secrets')).toBeNull();
    expect(resourceMatches('workspace/*', 'workspace')).toBe(true);
    expect(resourceMatches('workspace/*', 'workspace/logs')).toBe(true);
    expect(resourceMatches('workspace/logs', 'workspace/users')).toBe(false);
    expect(resourceMatches('workspace', 'workspace/logs')).toBe(false);
    expect(resourceMatches('workspace/*', 'db/crm')).toBe(false);
  });
});
