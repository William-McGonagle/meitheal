import { join } from 'node:path';
import type { JsonValue } from '@meitheal/contracts';
import { atomicWriteFile, ensurePrivateDir } from '@meitheal/adapter-local';

/** Persist non-secret config values for ctx.config.get (install path). */
export function writeNonSecretConfig(
  workspaceRoot: string,
  appId: string,
  key: string,
  value: JsonValue,
): void {
  const safeApp = appId.replace(/[^a-zA-Z0-9._-]/g, '_');
  const safeKey = key.replace(/[^a-zA-Z0-9._-]/g, '_');
  const dir = join(workspaceRoot, '.platform', 'config', safeApp);
  ensurePrivateDir(dir);
  atomicWriteFile(join(dir, `${safeKey}.json`), `${JSON.stringify(value)}\n`);
}
