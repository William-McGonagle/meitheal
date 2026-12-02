// Child process fixture: acquires the workspace lock and holds it until killed.
import { acquireRunnerLock, workspacePaths, readWorkspace } from '../../dist/index.js';
const root = process.argv[2];
const ws = readWorkspace(root);
const lock = acquireRunnerLock(workspacePaths(root), {
  workspaceId: ws.file.workspaceId,
  instanceId: 'child-instance-1',
});
process.stdout.write(`LOCKED epoch=${lock.info.epoch} pid=${process.pid}\n`);
setInterval(() => {}, 1000);
