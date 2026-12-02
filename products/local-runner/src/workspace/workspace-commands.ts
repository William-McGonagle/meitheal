/**
 * Workspace backup / restore / export / import CLI (Phase 14.05–14.09).
 */
import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { PlatformError } from '@meitheal/contracts';
import { resolveWorkspaceRoot } from '@meitheal/adapter-local';
import { UsageError, type CommandContext, type CommandDefinition } from '../cli/cli.js';
import {
  backupWorkspaceWithInstructions,
  exportWorkspaceBundle,
  importWorkspaceBundle,
  restoreWorkspaceBackup,
  type BundleDataMode,
} from './workspace-bundle.js';

function parseDataMode(raw: string | boolean | undefined): BundleDataMode {
  if (raw === undefined) return 'none';
  if (typeof raw !== 'string') throw new UsageError('--data expects none|mock|sample|snapshot');
  if (raw === 'none' || raw === 'mock' || raw === 'sample' || raw === 'snapshot') return raw;
  throw new UsageError('--data expects none|mock|sample|snapshot');
}

function requireDestDir(context: CommandContext, positionalIndex = 0): string {
  const arg = context.positionals[positionalIndex];
  if (arg === undefined) throw new UsageError('destination path is required');
  return resolve(context.io.cwd(), arg);
}

export const workspaceCommands: readonly CommandDefinition[] = [
  {
    path: ['workspace', 'export'],
    summary: 'Export a portable workspace bundle (never includes tokens/secrets by default)',
    usage:
      'platform workspace export <dest.bundle> [--data none|mock|sample|snapshot] [--artifacts] [--workspace <dir>] [--json]',
    options: {
      data: { type: 'string', default: 'none' },
      artifacts: { type: 'boolean', default: false },
      'sample-limit': { type: 'string' },
    },
    run: async (context) => {
      if (context.positionals.length !== 1) {
        throw new UsageError('usage: platform workspace export <dest.bundle> [--data none|…]');
      }
      const root = resolveWorkspaceRoot({ explicit: context.workspace, cwd: context.io.cwd() });
      const dest = requireDestDir(context, 0);
      const sampleRaw = context.values['sample-limit'];
      const sampleLimit = typeof sampleRaw === 'string' ? Number(sampleRaw) : undefined;
      if (sampleLimit !== undefined && (!Number.isInteger(sampleLimit) || sampleLimit < 1)) {
        throw new UsageError('--sample-limit must be a positive integer');
      }
      const result = await exportWorkspaceBundle({
        workspaceRoot: root,
        destDir: dest,
        dataMode: parseDataMode(context.values['data']),
        includeArtifacts: context.values['artifacts'] === true,
        ...(sampleLimit !== undefined ? { sampleLimit } : {}),
      });
      return {
        data: {
          destDir: result.destDir,
          dataMode: result.manifest.dataMode,
          disclaimer: result.manifest.dataDisclaimer,
          files: result.manifest.checksums.length,
          sourceWorkspaceId: result.manifest.sourceWorkspaceId,
        },
        text: [
          `Exported workspace bundle → ${result.destDir}`,
          `  data mode: ${result.manifest.dataMode}`,
          `  files:     ${result.manifest.checksums.length}`,
          `  note:      ${result.manifest.dataDisclaimer}`,
        ].join('\n'),
      };
    },
  },
  {
    path: ['workspace', 'import'],
    summary: 'Import a workspace bundle into a new directory (dry-run validates only)',
    usage:
      'platform workspace import <bundle> --directory <dir> [--dry-run] [--trust-artifacts] [--workspace <ignored>] [--json]',
    options: {
      directory: { type: 'string', short: 'd' },
      'dry-run': { type: 'boolean', default: false },
      'trust-artifacts': { type: 'boolean', default: false },
    },
    run: async (context) => {
      if (context.positionals.length !== 1) {
        throw new UsageError(
          'usage: platform workspace import <bundle> --directory <dir> [--dry-run] [--trust-artifacts]',
        );
      }
      const bundle = resolve(context.io.cwd(), context.positionals[0]!);
      const dirFlag = context.values['directory'];
      if (typeof dirFlag !== 'string') throw new UsageError('--directory <dir> is required');
      const directory = resolve(context.io.cwd(), dirFlag);
      const result = await importWorkspaceBundle({
        bundleDir: bundle,
        directory,
        dryRun: context.values['dry-run'] === true,
        trustArtifacts: context.values['trust-artifacts'] === true,
      });
      const issueLines = result.issues.map(
        (i) => `  ${i.severity.toUpperCase()} ${i.code}: ${i.message}`,
      );
      if (!result.ok) {
        return {
          data: result,
          text: [`Import ${result.dryRun ? 'dry-run ' : ''}FAILED`, ...issueLines].join('\n'),
          exitCode: 1,
        };
      }
      return {
        data: result,
        text: result.dryRun
          ? [`Import dry-run OK`, ...issueLines, 'No files written.'].join('\n')
          : [
              `Imported workspace ${result.workspaceId}`,
              `  at ${result.workspaceDir}`,
              ...issueLines,
            ].join('\n'),
      };
    },
  },
  {
    path: ['workspace', 'backup'],
    summary: 'Consistent workspace backup with checksum manifest and recovery instructions',
    usage: 'platform workspace backup [--out <dir>] [--workspace <dir>] [--json]',
    options: { out: { type: 'string' } },
    run: async (context) => {
      if (context.positionals.length > 0) {
        throw new UsageError('usage: platform workspace backup [--out <dir>]');
      }
      const root = resolveWorkspaceRoot({ explicit: context.workspace, cwd: context.io.cwd() });
      const out = context.values['out'];
      const result = await backupWorkspaceWithInstructions({
        workspaceRoot: root,
        ...(typeof out === 'string' ? { destDir: resolve(context.io.cwd(), out) } : {}),
      });
      return {
        data: {
          destination: result.destination,
          files: result.manifest.files.length,
          sourceWorkspaceId: result.manifest.sourceWorkspaceId,
          recoveryInstructionsPath: result.recoveryInstructionsPath,
        },
        text: [
          `Backup written to ${result.destination}`,
          `  files: ${result.manifest.files.length}`,
          `  recovery: ${result.recoveryInstructionsPath}`,
        ].join('\n'),
      };
    },
  },
  {
    path: ['workspace', 'restore'],
    summary: 'Restore a backup into a NEW directory (requires --confirm; never overwrites live)',
    usage: 'platform workspace restore <backup-dir> --directory <dir> --confirm [--json]',
    options: {
      directory: { type: 'string', short: 'd' },
      confirm: { type: 'boolean', default: false },
    },
    run: (context) => {
      if (context.positionals.length !== 1) {
        throw new UsageError(
          'usage: platform workspace restore <backup-dir> --directory <dir> --confirm',
        );
      }
      const backupDir = resolve(context.io.cwd(), context.positionals[0]!);
      const dirFlag = context.values['directory'];
      if (typeof dirFlag !== 'string') throw new UsageError('--directory <dir> is required');
      if (!existsSync(backupDir) || !statSync(backupDir).isDirectory()) {
        throw new PlatformError('NOT_FOUND', `Backup directory not found: ${backupDir}`);
      }
      if (context.values['confirm'] !== true) {
        throw new UsageError('--confirm is required for restore');
      }
      const directory = resolve(context.io.cwd(), dirFlag);
      if (existsSync(directory) && readdirSync(directory).length > 0) {
        throw new PlatformError('CONFLICT', 'Restore target must be empty or new');
      }
      mkdirSync(directory, { recursive: true });
      const result = restoreWorkspaceBackup({
        backupDir,
        directory,
        confirm: true,
      });
      return {
        data: result,
        text: `Restored workspace ${result.sourceWorkspaceId} → ${result.workspaceDir}`,
      };
    },
  },
];
