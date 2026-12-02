import { join } from 'node:path';
import {
  CONTROL_SCHEMA_VERSION,
  diagnoseControlDb,
  upgradeControlDb,
} from '@meitheal/adapter-sqlite';
import { probeRunnerLock, resolveWorkspaceRoot, workspacePaths } from '@meitheal/adapter-local';
import { PlatformError } from '@meitheal/contracts';
import type { CommandDefinition } from '../cli/cli.js';
import { EXIT_FAILED } from '../cli/cli.js';

export const upgradeCommands: readonly CommandDefinition[] = [
  {
    path: ['upgrade'],
    summary:
      'Back up and apply pending control-database migrations (no silent auto-updates of the runner binary)',
    usage: 'platform upgrade [--dry-run] [--workspace <dir>] [--json]',
    options: {
      'dry-run': { type: 'boolean', default: false },
    },
    run: async (context) => {
      const root = resolveWorkspaceRoot({ explicit: context.workspace, cwd: context.io.cwd() });
      const paths = workspacePaths(root);
      const lock = probeRunnerLock(paths);
      if (lock.held) {
        throw new PlatformError(
          'CONFLICT',
          'Stop the runner before upgrading the control database (`platform stop`)',
          { details: { reason: 'runner-active' } },
        );
      }

      const diagnosis = diagnoseControlDb(paths.controlDb);
      if (diagnosis.kind === 'newer-than-supported') {
        throw new PlatformError('CONFLICT', diagnosis.message, {
          details: {
            reason: 'newer-database',
            supportedVersion: diagnosis.supportedVersion,
            ...(diagnosis.details ?? {}),
          },
        });
      }
      if (diagnosis.kind === 'drift' || diagnosis.kind === 'gap') {
        throw new PlatformError('CONFLICT', diagnosis.message, {
          details: { reason: diagnosis.kind, ...(diagnosis.details ?? {}) },
        });
      }

      const dryRun = context.values['dry-run'] === true;
      if (dryRun || diagnosis.kind === 'current' || diagnosis.kind === 'empty') {
        return {
          data: {
            diagnosis,
            supportedVersion: CONTROL_SCHEMA_VERSION,
            dryRun,
            upgraded: false,
            backedUp: false,
            backupPath: null,
          },
          text:
            diagnosis.kind === 'current'
              ? `Control database is already current (${CONTROL_SCHEMA_VERSION}).`
              : diagnosis.kind === 'empty'
                ? 'No control database yet; run platform init / start first.'
                : `Would apply ${diagnosis.pending.length} migration(s): ${diagnosis.pending.join(', ')}`,
          exitCode: 0,
        };
      }

      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const backupDir = join(paths.backupsDir, `control-upgrade-${stamp}`);
      const result = await upgradeControlDb({
        path: paths.controlDb,
        backupDir,
      });
      return {
        data: {
          diagnosis: result.diagnosis,
          supportedVersion: CONTROL_SCHEMA_VERSION,
          dryRun: false,
          upgraded: true,
          backedUp: result.backedUp,
          backupPath: result.backupPath,
          applied: result.state.applied,
        },
        text:
          `Upgraded control database to ${CONTROL_SCHEMA_VERSION}` +
          (result.backupPath ? `\nBackup: ${result.backupPath}` : ''),
      };
    },
  },
  {
    path: ['upgrade', 'diagnose'],
    summary: 'Report control-database compatibility without changing anything',
    usage: 'platform upgrade diagnose [--workspace <dir>] [--json]',
    run: async (context) => {
      const root = resolveWorkspaceRoot({ explicit: context.workspace, cwd: context.io.cwd() });
      const paths = workspacePaths(root);
      const diagnosis = diagnoseControlDb(paths.controlDb);
      const failed =
        diagnosis.kind === 'newer-than-supported' ||
        diagnosis.kind === 'drift' ||
        diagnosis.kind === 'gap';
      return {
        data: { diagnosis, supportedVersion: CONTROL_SCHEMA_VERSION },
        text: `${diagnosis.kind}: ${diagnosis.message}`,
        exitCode: failed ? EXIT_FAILED : 0,
      };
    },
  },
];
