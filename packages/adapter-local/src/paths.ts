import { join, resolve } from 'node:path';

export const WORKSPACE_FILE = 'platform.workspace.json';
export const LOCK_FILE = 'platform.lock.json';
export const STATE_DIR = '.platform';
export const GENERATED_DIR = '.platform-generated';

export interface WorkspacePaths {
  root: string;
  workspaceFile: string;
  lockFile: string;
  appsDir: string;
  stateDir: string;
  controlDb: string;
  databasesDir: string;
  artifactsDir: string;
  filesDir: string;
  stagingDir: string;
  logsDir: string;
  backupsDir: string;
  runDir: string;
  generatedDir: string;
  initMarker: string;
}

/** Every path derives from the workspace root; nothing is ever built from user-supplied aliases. */
export function workspacePaths(rootDir: string): WorkspacePaths {
  const root = resolve(rootDir);
  const stateDir = join(root, STATE_DIR);
  return {
    root,
    workspaceFile: join(root, WORKSPACE_FILE),
    lockFile: join(root, LOCK_FILE),
    appsDir: join(root, 'apps'),
    stateDir,
    controlDb: join(stateDir, 'control.sqlite'),
    databasesDir: join(stateDir, 'databases'),
    artifactsDir: join(stateDir, 'artifacts'),
    filesDir: join(stateDir, 'files'),
    stagingDir: join(stateDir, 'staging'),
    logsDir: join(stateDir, 'logs'),
    backupsDir: join(stateDir, 'backups'),
    runDir: join(stateDir, 'run'),
    generatedDir: join(root, GENERATED_DIR),
    initMarker: join(stateDir, 'init-in-progress.json'),
  };
}

/** Per-run admin credential for the local CLI. Exists only while a runner is up; never logged. */
export function adminKeyPath(paths: WorkspacePaths): string {
  return join(paths.runDir, 'admin.key');
}
