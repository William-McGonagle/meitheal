// Narrow public surface of `@meitheal/local-runner`. Internal services are intentionally not
// re-exported; import them from their domain folder (e.g. `./events/events-service.js`).

// CLI
export * from './cli/cli.js';
export * from './cli/commands.js';

// Runner
export { startRunner, LOOPBACK_HOST } from './runtime/runner.js';
export type { RunnerOptions, RunningRunner } from './runtime/runner.js';
export { fetchHealth } from './runtime/control.js';
export { SHELL_CSP } from './ui/shell-routes.js';

// Testing
export { createLocalTestWorkspace } from './testing.js';
export type { CreateLocalTestWorkspaceOptions, TestWorkspace } from './testing.js';

// Apps / MCP
export { scaffoldApp, resolveSdkSource } from './apps/app-scaffold.js';
export { startMcpCatalogAdapter } from './mcp/mcp-server.js';
