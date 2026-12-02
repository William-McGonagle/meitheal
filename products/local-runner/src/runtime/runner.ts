import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import { userInfo } from 'node:os';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { proxyToControlPlane } from './gateway-proxy.js';
import { createUiHost, isControlPlanePath } from '../ui/ui-host.js';
import { createGuestUiHost } from '../ui/guest-ui-host.js';
import { loadArtifactPath } from '@meitheal/adapter-sqlite';
import type { Digest } from '@meitheal/contracts';
import { isJsonValue, type JsonValue } from '@meitheal/contracts';
import {
  BusinessDatabaseManager,
  bootstrapOwner,
  createAppRegistry,
  createFunctionIdempotencyStore,
  openControlDbWithUpgrade,
  seedBuiltinGrants,
  type MigrationTestHooks,
  type MigrateTestHooks,
} from '@meitheal/adapter-sqlite';
import { createPolicyService } from '../auth/policy-service.js';
import { createDatabaseRoutes, type DatabaseRoutes } from '../data/database-routes.js';
import { createSchemaRoutes, type SchemaRoutes } from '../data/schema-routes.js';
import { createDataGateway } from '../data/data-gateway.js';
import { createDataRoutes, type DataRoutes } from '../data/data-routes.js';
import { createDataToolsRoutes, type DataToolsRoutes } from '../data/data-tools.js';
import { createAdapterStore } from '../data/adapter-store.js';
import { createAdapterRoutes, type AdapterRoutes } from '../data/adapter-routes.js';
import { createDatabaseHealthTracker } from '../data/database-health.js';
import {
  createMigrationRoutes,
  recoverMigrationsAtStartup,
  type MigrationRoutes,
} from '../data/migration-routes.js';
import {
  acquireRunnerLock,
  atomicWriteFile,
  adminKeyPath,
  readWorkspace,
  workspacePaths,
  type RunnerLock,
  type Workspace,
} from '@meitheal/adapter-local';
import { createProtocolHandler, type DispatcherPort } from '@meitheal/core';
import { createAuthRoutes, type AuthRoutes } from '../auth/auth-routes.js';
import { generateTokenKey } from './invocation-tokens.js';
import { createRpcRoutes, type RpcRoutes } from './rpc-routes.js';
import { createShellRoutes, resolveShellDir, type ShellRoutes } from '../ui/shell-routes.js';
import { createAppRegistryRoutes, type AppRegistryRoutes } from '../apps/app-registry-routes.js';
import { createAppHttpRoutes, type AppHttpRoutes } from '../apps/app-http-routes.js';
import { createApiKeyRoutes, type ApiKeyRoutes } from '../auth/api-key-routes.js';
import { RUNNER_VERSION, SERVER_INFO, createRunnerCapabilities } from './runtime-info.js';
import { errorBody, send } from './http-util.js';
import { createFileLogger, type Logger } from './logger.js';
import { createFunctionsRegistry } from '../functions/functions-registry.js';
import { createExecSupervisor } from '../exec/exec-supervisor.js';
import { createExecDataBridge } from '../exec/exec-data.js';
import { createFunctionInvoker, type FunctionInvoker } from '../functions/functions-invoke.js';
import { createFunctionRoutes, type FunctionRoutes } from '../functions/functions-routes.js';
import { createUiService } from '../ui/ui-service.js';
import { createUiRoutes, type UiRoutes } from '../ui/ui-routes.js';
import { createInterfacesService } from '../ui/interfaces-service.js';
import { createInterfacesRoutes, type InterfacesRoutes } from '../ui/interfaces-routes.js';
import {
  createEventsService,
  type EventsService,
  type EventsTestHooks,
  type EventsWorkflowsPort,
} from '../events/events-service.js';
import { createEventsRoutes, type EventsRoutes } from '../events/events-routes.js';
import type { FunctionInvokerEventsPort } from '../functions/functions-invoke.js';
import { createStorageService } from '../capabilities/storage-service.js';
import { createServiceFixtures } from '../capabilities/service-fixtures.js';
import { createRealtimeHub } from '../capabilities/realtime-hub.js';
import {
  createCapabilityRoutes,
  type CapabilityRoutes,
} from '../capabilities/capability-routes.js';
import {
  createWorkflowsService,
  type WorkflowsService,
  type WorkflowsTestHooks,
} from '../workflows/workflows-service.js';
import { createWorkflowsRoutes, type WorkflowsRoutes } from '../workflows/workflows-routes.js';
import { syncWorkflowsFromActiveRelease } from '../workflows/workflows-sync.js';

export const LOOPBACK_HOST = '127.0.0.1';

export interface RunnerOptions {
  root: string;
  /**
   * Public **apps UI** port (CRM at `/`, plugins compose). 0 = OS-assigned (default).
   * This is {@link RunningRunner.url} — the product surface users open in the browser.
   */
  port?: number;
  /**
   * Public **control-plane UI** port (workspace admin shell). 0 = OS-assigned (default).
   * Separate server from the apps UI.
   */
  controlUiPort?: number;
  /**
   * Private control-plane **API** port. 0 = OS-assigned (default).
   * Not for browser cookies; both UI servers proxy here.
   */
  controlPort?: number;
  /**
   * Public **guest UI** port (cross-origin React guest assets, ADR-0012). 0 = OS-assigned (default).
   */
  guestPort?: number;
  logger?: Logger;
  /** Install SIGINT/SIGTERM handlers that trigger graceful shutdown (CLI use). */
  handleSignals?: boolean;
  /** Milliseconds to let in-flight requests finish before connections are force-closed. */
  shutdownGraceMs?: number;
  /**
   * Test-only, programmatic (deliberately not reachable from the CLI): allow admin callers to mint sessions
   * for any local persona, so tests can switch actors.
   */
  testMode?: boolean;
  /**
   * Test-only migration engine hooks. Ignored unless `testMode` is true; never accepted from HTTP bodies.
   */
  migrationTestHooks?: MigrationTestHooks;
  /**
   * Test-only control-DB migrate hooks (crash/disk-full injection). Ignored unless `testMode` is true.
   */
  controlMigrateTestHooks?: MigrateTestHooks;
  /**
   * Test-only events/jobs/schedules service knobs (injected clock/random, short leases, manual ticking).
   * Ignored unless `testMode` is true; never accepted from HTTP bodies or the CLI.
   */
  eventsTestHooks?: EventsTestHooks;
  /**
   * Test-only workflows service knobs (injected clock, manual effect driving).
   * Ignored unless `testMode` is true; never accepted from HTTP bodies or the CLI.
   */
  workflowsTestHooks?: WorkflowsTestHooks;
  /** Embedders/tests may supply the dispatcher; the default has no installed apps (every target is NOT_FOUND). */
  dispatcher?: DispatcherPort;
  /** Cap on concurrently executing invocations (default 64). */
  maxInFlightInvocations?: number;
  /** Directory with the built shell. Default: auto-detected; `null` serves no shell. */
  shellDir?: string | null;
}

export interface RunningRunner {
  /** Public apps UI origin (CRM at `/`). */
  readonly url: string;
  readonly port: number;
  /** Public control-plane admin UI origin. */
  readonly controlUiUrl: string;
  readonly controlUiPort: number;
  /** Private control-plane API origin (not for browser cookies). */
  readonly controlUrl: string;
  readonly controlPort: number;
  /** Cross-origin guest asset origin (React guests). */
  readonly guestUrl: string;
  readonly guestPort: number;
  readonly instanceId: string;
  readonly epoch: number;
  readonly workspace: Workspace;
  /** Resolves once the runner has fully stopped (lock released). */
  readonly stopped: Promise<void>;
  stop(reason?: string): Promise<void>;
  /** Phase 09 function invoker (tests / embedders). */
  readonly functions: FunctionInvoker;
  /** Phase 12 events/jobs/schedules service (tests / embedders). */
  readonly events: EventsService;
  /** Phase 12 durable workflows service (tests / embedders). */
  readonly workflows: WorkflowsService;
}

/**
 * Start the single runner for a workspace.
 * Order matters: take the exclusive workspace lock FIRST, only then migrate or serve, so a second runner
 * fails fast without touching anything.
 */
export async function startRunner(options: RunnerOptions): Promise<RunningRunner> {
  const workspace = readWorkspace(options.root);
  const paths = workspacePaths(workspace.paths.root);
  const logger = options.logger ?? createFileLogger(join(paths.logsDir, 'runner.log'));
  const instanceId = randomBytes(12).toString('hex');
  const startedAt = Date.now();

  const lock: RunnerLock = acquireRunnerLock(paths, {
    workspaceId: workspace.file.workspaceId,
    instanceId,
  });
  let controlServer: Server | undefined;
  let appsUiServer: Server | undefined;
  let controlUiServer: Server | undefined;
  let guestUiServer: Server | undefined;
  let controlDb: Awaited<ReturnType<typeof openControlDbWithUpgrade>>['db'] | undefined;
  let manager: BusinessDatabaseManager | undefined;
  try {
    const controlHooks =
      options.testMode === true && options.controlMigrateTestHooks !== undefined
        ? options.controlMigrateTestHooks
        : undefined;
    const opened = await openControlDbWithUpgrade(paths.controlDb, {
      backupDir: paths.backupsDir,
      ...(controlHooks !== undefined ? { testHooks: controlHooks } : {}),
    });
    controlDb = opened.db;
    if (opened.upgrade?.backedUp === true) {
      logger.log('info', 'control-db.upgraded', {
        applied: opened.state.applied.length,
        backupPath: opened.upgrade.backupPath,
        pendingWere: opened.upgrade.diagnosis.pending.length,
      });
    } else if (opened.state.applied.length > 0) {
      logger.log('info', 'control-db.ready', { applied: opened.state.applied.length });
    }

    seedBuiltinGrants(opened.db);
    const owner = bootstrapOwner(opened.db, { displayName: defaultOwnerName() });
    if (owner.created) logger.log('info', 'identity.owner.bootstrapped', { userId: owner.user.id });
    const adminKey = randomBytes(32).toString('base64url');

    const health = createDatabaseHealthTracker();
    const businessDatabases = new BusinessDatabaseManager({
      controlDb: opened.db,
      databasesDir: paths.databasesDir,
    });
    manager = businessDatabases;

    const testMode = options.testMode === true;
    const migrationHooks =
      testMode && options.migrationTestHooks !== undefined ? options.migrationTestHooks : undefined;

    // Recover interrupted data migrations before accepting traffic.
    await recoverMigrationsAtStartup({
      db: opened.db,
      manager: businessDatabases,
      logger,
      health,
      ...(migrationHooks !== undefined ? { testHooks: migrationHooks } : {}),
    });

    /** Public apps UI port (CRM at `/`). */
    let port = 0;
    /** Public control-plane admin UI port. */
    let controlUiPort = 0;
    /** Private control-plane API port. */
    let controlPort = 0;
    /** Public guest asset port (React guests). */
    let guestPort = 0;
    const live: {
      routes?: AuthRoutes;
      rpc?: RpcRoutes;
      shell?: ShellRoutes;
      databases?: DatabaseRoutes;
      schemas?: SchemaRoutes;
      adapters?: AdapterRoutes;
      migrations?: MigrationRoutes;
      data?: DataRoutes;
      dataTools?: DataToolsRoutes;
      apps?: AppRegistryRoutes;
      functions?: FunctionRoutes;
      appHttp?: AppHttpRoutes;
      apiKeys?: ApiKeyRoutes;
      ui?: UiRoutes;
      interfaces?: InterfacesRoutes;
      events?: EventsRoutes;
      workflows?: WorkflowsRoutes;
      capabilities?: CapabilityRoutes;
      appsUiHost?: ReturnType<typeof createUiHost>;
      controlUiHost?: ReturnType<typeof createUiHost>;
      guestUiHost?: ReturnType<typeof createGuestUiHost>;
    } = {};
    const allowedHosts = (): Set<string> => {
      const hosts = new Set<string>();
      for (const p of [port, controlUiPort, controlPort, guestPort]) {
        if (p > 0) {
          hosts.add(`${LOOPBACK_HOST}:${p}`);
          hosts.add(`localhost:${p}`);
        }
      }
      return hosts;
    };

    async function dispatchControl(
      req: IncomingMessage,
      res: ServerResponse,
      url: URL,
    ): Promise<boolean> {
      if (
        !live.routes ||
        !live.rpc ||
        !live.shell ||
        !live.databases ||
        !live.schemas ||
        !live.adapters ||
        !live.migrations ||
        !live.data ||
        !live.dataTools ||
        !live.apps ||
        !live.functions ||
        !live.appHttp ||
        !live.apiKeys ||
        !live.ui ||
        !live.interfaces ||
        !live.events ||
        !live.workflows ||
        !live.capabilities
      )
        return false;
      return (
        (await live.routes.handle(req, res, url)) ||
        (await live.databases.handle(req, res, url)) ||
        (await live.schemas.handle(req, res, url)) ||
        (await live.migrations.handle(req, res, url)) ||
        (await live.adapters.handle(req, res, url)) ||
        (await live.apps.handle(req, res, url)) ||
        (await live.capabilities.handle(req, res, url)) ||
        (await live.functions.handle(req, res, url)) ||
        (await live.appHttp.handle(req, res, url)) ||
        (await live.apiKeys.handle(req, res, url)) ||
        (await live.ui.handle(req, res, url)) ||
        (await live.interfaces.handle(req, res, url)) ||
        (await live.events.handle(req, res, url)) ||
        (await live.workflows.handle(req, res, url)) ||
        (await live.data.handle(req, res, url)) ||
        (await live.dataTools.handle(req, res, url)) ||
        (await live.rpc.handle(req, res, url)) ||
        // Shell routes: /api/* only (static shellDir is null — UI host serves assets).
        (await live.shell.handle(req, res, url))
      );
    }

    controlServer = createServer((req: IncomingMessage, res: ServerResponse) => {
      const host = req.headers.host;
      if (host === undefined || !allowedHosts().has(host.toLowerCase())) {
        send(res, 421, errorBody('PERMISSION_DENIED', 'Unexpected Host header'));
        return;
      }
      const url = new URL(req.url ?? '/', `http://${host}`);
      if (url.pathname === '/healthz') {
        if (req.method !== 'GET') {
          res.setHeader('allow', 'GET');
          send(res, 405, errorBody('INVALID_REQUEST', 'Method not allowed'));
          return;
        }
        send(res, 200, {
          ok: true,
          workspaceId: workspace.file.workspaceId,
          instanceId,
          epoch: lock.info.epoch,
          version: RUNNER_VERSION,
          uptimeMs: Date.now() - startedAt,
          role: 'control-plane',
        });
        return;
      }
      void dispatchControl(req, res, url)
        .then((handled) => {
          if (!handled && !res.headersSent) send(res, 404, errorBody('NOT_FOUND', 'Not found'));
        })
        .catch(() => {
          if (!res.headersSent) send(res, 500, errorBody('INTERNAL', 'Internal error'));
        });
    });
    controlServer.requestTimeout = 120_000;
    controlServer.headersTimeout = 5_000;
    controlServer.keepAliveTimeout = 5_000;
    controlServer.maxHeadersCount = 50;

    await new Promise<void>((resolve, reject) => {
      controlServer!.once('error', reject);
      controlServer!.listen({ host: LOOPBACK_HOST, port: options.controlPort ?? 0 }, () =>
        resolve(),
      );
    });
    controlPort = (controlServer.address() as AddressInfo).port;
    const controlOrigin = `http://${LOOPBACK_HOST}:${controlPort}`;

    function createPublicUiServer(kind: 'apps' | 'control'): Server {
      const server = createServer((req: IncomingMessage, res: ServerResponse) => {
        const host = req.headers.host;
        if (host === undefined || !allowedHosts().has(host.toLowerCase())) {
          send(res, 421, errorBody('PERMISSION_DENIED', 'Unexpected Host header'));
          return;
        }
        const url = new URL(req.url ?? '/', `http://${host}`);
        const publicPort = kind === 'apps' ? port : controlUiPort;
        if (isControlPlanePath(url.pathname)) {
          proxyToControlPlane(req, res, {
            controlOrigin,
            publicHost: `${LOOPBACK_HOST}:${publicPort || (server.address() as AddressInfo).port}`,
          });
          return;
        }
        const hostUi = kind === 'apps' ? live.appsUiHost : live.controlUiHost;
        if (!hostUi) {
          send(res, 503, errorBody('INTERNAL', 'UI host not ready'));
          return;
        }
        const handled = hostUi.handle(req, res, url);
        if (!handled && !res.headersSent) send(res, 404, errorBody('NOT_FOUND', 'Not found'));
      });
      server.requestTimeout = 120_000;
      server.headersTimeout = 5_000;
      server.keepAliveTimeout = 5_000;
      server.maxHeadersCount = 50;
      return server;
    }

    appsUiServer = createPublicUiServer('apps');
    await new Promise<void>((resolve, reject) => {
      appsUiServer!.once('error', reject);
      appsUiServer!.listen({ host: LOOPBACK_HOST, port: options.port ?? 0 }, () => resolve());
    });
    port = (appsUiServer.address() as AddressInfo).port;

    controlUiServer = createPublicUiServer('control');
    await new Promise<void>((resolve, reject) => {
      controlUiServer!.once('error', reject);
      controlUiServer!.listen({ host: LOOPBACK_HOST, port: options.controlUiPort ?? 0 }, () =>
        resolve(),
      );
    });
    controlUiPort = (controlUiServer.address() as AddressInfo).port;

    guestUiServer = createServer((req: IncomingMessage, res: ServerResponse) => {
      const host = req.headers.host;
      if (host === undefined || !allowedHosts().has(host.toLowerCase())) {
        send(res, 421, errorBody('PERMISSION_DENIED', 'Unexpected Host header'));
        return;
      }
      const url = new URL(req.url ?? '/', `http://${host}`);
      const guestHost = live.guestUiHost;
      if (!guestHost) {
        send(res, 503, errorBody('INTERNAL', 'Guest UI host not ready'));
        return;
      }
      const handled = guestHost.handle(req, res, url);
      if (!handled && !res.headersSent) send(res, 404, errorBody('NOT_FOUND', 'Not found'));
    });
    guestUiServer.requestTimeout = 120_000;
    guestUiServer.headersTimeout = 5_000;
    guestUiServer.keepAliveTimeout = 5_000;
    guestUiServer.maxHeadersCount = 50;
    await new Promise<void>((resolve, reject) => {
      guestUiServer!.once('error', reject);
      guestUiServer!.listen({ host: LOOPBACK_HOST, port: options.guestPort ?? 0 }, () => resolve());
    });
    guestPort = (guestUiServer.address() as AddressInfo).port;

    live.routes = createAuthRoutes({
      db: opened.db,
      adminKey,
      port: () => port,
      publicPorts: () => [port, controlUiPort],
      testMode,
      logger,
    });
    const policy = createPolicyService({ db: opened.db });
    const adapterStore = createAdapterStore(paths);
    const dataGateway = createDataGateway({
      db: opened.db,
      manager: businessDatabases,
      policy,
      adapters: adapterStore,
    });
    live.data = createDataRoutes({
      db: opened.db,
      auth: live.routes,
      gateway: dataGateway,
      logger,
    });
    live.dataTools = createDataToolsRoutes({
      db: opened.db,
      auth: live.routes,
      gateway: dataGateway,
      policy,
      logger,
    });
    live.schemas = createSchemaRoutes({
      db: opened.db,
      auth: live.routes,
      manager: businessDatabases,
      logger,
    });
    live.migrations = createMigrationRoutes({
      db: opened.db,
      auth: live.routes,
      manager: businessDatabases,
      paths,
      logger,
      health,
      ...(migrationHooks !== undefined ? { testHooks: migrationHooks } : {}),
    });
    live.adapters = createAdapterRoutes({
      db: opened.db,
      auth: live.routes,
      store: adapterStore,
      logger,
    });
    live.databases = createDatabaseRoutes({
      db: opened.db,
      auth: live.routes,
      manager: businessDatabases,
      paths,
      logger,
      health,
    });
    const appRegistry = createAppRegistry(opened.db);
    const resolveInstallationId = (appId: string, version: string): string | undefined => {
      const row = opened.db
        .prepare(
          `SELECT id FROM installations WHERE app_id = ? AND version = ? AND status = 'active'`,
        )
        .get(appId, version) as { id: string } | undefined;
      return row?.id;
    };
    const workflowsSyncRef: { current: (() => void) | undefined } = { current: undefined };
    live.apps = createAppRegistryRoutes({
      db: opened.db,
      auth: live.routes,
      manager: businessDatabases,
      paths,
      logger,
      onReleaseActivated: () => workflowsSyncRef.current?.(),
    });
    const functionsRegistry = createFunctionsRegistry({
      registry: appRegistry,
      resolveInstallationId,
    });
    const execSupervisor = createExecSupervisor();
    const eventsRef: { current: FunctionInvokerEventsPort | undefined } = {
      current: undefined,
    };
    const eventsWorkflowsRef: { current: EventsWorkflowsPort | undefined } = {
      current: undefined,
    };
    const workflowsRef: {
      current:
        | {
            start(input: {
              workflowId: string;
              version: string;
              installationId: string;
              appId: string;
              input?: JsonValue;
              actorUserId?: string;
              dedupeKey?: string;
              triggerKind?: 'ctx';
            }): Promise<{ runId: string; status: string }>;
          }
        | undefined;
    } = { current: undefined };
    const storageService = createStorageService({
      db: opened.db,
      filesRoot: paths.filesDir,
    });
    const serviceFixtures = createServiceFixtures({ db: opened.db });
    const realtimeHub = createRealtimeHub();
    const functionInvoker = createFunctionInvoker({
      db: opened.db,
      registry: appRegistry,
      functions: functionsRegistry,
      supervisor: execSupervisor,
      data: createExecDataBridge({ db: opened.db, manager: businessDatabases }),
      idempotency: createFunctionIdempotencyStore(opened.db),
      policy,
      artifactsRoot: paths.artifactsDir,
      workspaceRoot: paths.root,
      logger,
      manager: businessDatabases,
      eventsRef,
      workflowsRef,
      storage: storageService,
      fixtures: serviceFixtures,
      realtime: realtimeHub,
    });
    const eventsHooks = testMode ? options.eventsTestHooks : undefined;
    const eventsService = createEventsService({
      db: opened.db,
      registry: appRegistry,
      manager: businessDatabases,
      invoker: functionInvoker,
      resolveInstallationId,
      logger,
      workspaceId: workspace.file.workspaceId,
      environmentId: workspace.file.environmentId,
      ownerId: instanceId,
      workflowsRef: eventsWorkflowsRef,
      ...(eventsHooks?.clock !== undefined ? { clock: eventsHooks.clock } : {}),
      ...(eventsHooks?.random !== undefined ? { random: eventsHooks.random } : {}),
      ...(eventsHooks?.leaseMs !== undefined ? { leaseMs: eventsHooks.leaseMs } : {}),
      ...(eventsHooks?.pollIntervalMs !== undefined
        ? { pollIntervalMs: eventsHooks.pollIntervalMs }
        : {}),
    });
    eventsRef.current = {
      emit: (input) => eventsService.emit(input),
      enqueueJob: (input) => eventsService.enqueueJob(input),
    };
    if (eventsHooks?.autoStart !== false) eventsService.start();
    live.appHttp = createAppHttpRoutes({
      db: opened.db,
      auth: live.routes,
      policy,
      registry: appRegistry,
      invoker: functionInvoker,
      resolveInstallationId,
      workspaceId: workspace.file.workspaceId,
      environmentId: workspace.file.environmentId,
      logger,
    });
    live.apiKeys = createApiKeyRoutes({
      db: opened.db,
      auth: live.routes,
      registry: appRegistry,
      logger,
    });
    live.functions = createFunctionRoutes({
      db: opened.db,
      auth: live.routes,
      policy,
      invoker: functionInvoker,
      functions: functionsRegistry,
      workspaceId: workspace.file.workspaceId,
      environmentId: workspace.file.environmentId,
      logger,
      testMode,
    });
    const uiService = createUiService({
      db: opened.db,
      registry: appRegistry,
      supervisor: execSupervisor,
      invoker: functionInvoker,
      policy,
      artifactsRoot: paths.artifactsDir,
      workspaceId: workspace.file.workspaceId,
      environmentId: workspace.file.environmentId,
      resolveInstallationId,
      guestOrigin: () => (guestPort > 0 ? `http://${LOOPBACK_HOST}:${guestPort}` : undefined),
      shellOrigin: () => (port > 0 ? `http://${LOOPBACK_HOST}:${port}` : undefined),
    });
    live.ui = createUiRoutes({
      db: opened.db,
      auth: live.routes,
      ui: uiService,
      logger,
      testMode,
    });
    const interfacesService = createInterfacesService({
      db: opened.db,
      registry: appRegistry,
      supervisor: execSupervisor,
      policy,
      artifactsRoot: paths.artifactsDir,
      resolveInstallationId,
    });
    live.interfaces = createInterfacesRoutes({
      auth: live.routes,
      interfaces: interfacesService,
      logger,
    });
    live.events = createEventsRoutes({
      db: opened.db,
      auth: live.routes,
      events: eventsService,
      logger,
      resolveInstallation: (appId) => {
        const row = opened.db
          .prepare(
            `SELECT id, app_id, version FROM installations
             WHERE app_id = ? AND status = 'active'`,
          )
          .get(appId) as { id: string; app_id: string; version: string } | undefined;
        return row
          ? { installationId: row.id, appId: row.app_id, version: row.version }
          : undefined;
      },
    });
    const workflowsHooks = testMode ? options.workflowsTestHooks : undefined;
    const workflowsService = createWorkflowsService({
      db: opened.db,
      registry: appRegistry,
      invoker: functionInvoker,
      policy,
      logger,
      workspaceId: workspace.file.workspaceId,
      environmentId: workspace.file.environmentId,
      resolveInstallationId,
      ...(workflowsHooks !== undefined ? { testHooks: workflowsHooks } : {}),
      ...(eventsHooks?.clock !== undefined ? { clock: eventsHooks.clock } : {}),
    });
    workflowsRef.current = {
      start: (input) => workflowsService.start(input),
    };
    eventsWorkflowsRef.current = {
      onEvent: (input) =>
        workflowsService.onEvent({
          eventId: input.eventId,
          eventType: input.eventType,
          eventVersion: input.eventVersion,
          payload: isJsonValue(input.payload) ? input.payload : {},
        }),
    };
    workflowsSyncRef.current = () => {
      syncWorkflowsFromActiveRelease({
        db: opened.db,
        registry: appRegistry,
        artifactsRoot: paths.artifactsDir,
        store: workflowsService.store,
        register: (input) => workflowsService.registerDefinition(input),
        resolveInstallationId,
        logger,
      });
    };
    // Boot-time sync so restart restores installed-app workflow definitions.
    workflowsSyncRef.current();
    live.workflows = createWorkflowsRoutes({
      db: opened.db,
      auth: live.routes,
      workflows: workflowsService,
      policy,
      logger,
      testMode,
      resolveInstallation: (appId) => {
        const row = opened.db
          .prepare(
            `SELECT id, app_id, version FROM installations
             WHERE app_id = ? AND status = 'active'`,
          )
          .get(appId) as { id: string; app_id: string; version: string } | undefined;
        return row
          ? { installationId: row.id, appId: row.app_id, version: row.version }
          : undefined;
      },
    });
    live.capabilities = createCapabilityRoutes({
      db: opened.db,
      auth: live.routes,
      realtime: realtimeHub,
      logger,
    });
    live.rpc = createRpcRoutes({
      db: opened.db,
      policy,
      auth: live.routes,
      handler: createProtocolHandler({
        server: SERVER_INFO,
        capabilities: createRunnerCapabilities(),
        dispatcher: options.dispatcher ?? functionInvoker.asDispatcher(),
      }),
      workspaceId: workspace.file.workspaceId,
      environmentId: workspace.file.environmentId,
      tokenKey: generateTokenKey(),
      logger,
      ...(options.maxInFlightInvocations === undefined
        ? {}
        : { maxInFlight: options.maxInFlightInvocations }),
    });
    // Control-plane owns /api shell JSON; UI host owns static assets (ADR-0010).
    live.shell = createShellRoutes({
      db: opened.db,
      policy,
      auth: live.routes,
      workspace,
      logFile: join(paths.logsDir, 'runner.log'),
      shellDir: undefined,
      startedAt,
      instanceId,
      epoch: lock.info.epoch,
      logger,
      health,
      manager: businessDatabases,
      functions: functionsRegistry,
      invoker: functionInvoker,
      testMode,
    });
    const resolvedShellDir =
      options.shellDir === undefined ? resolveShellDir() : (options.shellDir ?? undefined);
    const guestOrigin = `http://${LOOPBACK_HOST}:${guestPort}`;
    live.guestUiHost = createGuestUiHost({
      resolver: {
        resolveArtifactDir(appId, version) {
          const published = appRegistry.getVersion(appId, version);
          if (!published) return undefined;
          const release = appRegistry.getActiveRelease();
          const pin = release?.apps.find((a) => a.appId === appId && a.version === version);
          if (!pin) return undefined;
          return loadArtifactPath(paths.artifactsDir, pin.artifactDigest as Digest);
        },
      },
      shellOrigins: () => [
        `http://${LOOPBACK_HOST}:${port}`,
        `http://${LOOPBACK_HOST}:${controlUiPort}`,
      ],
    });
    live.appsUiHost = createUiHost({
      shellDir: resolvedShellDir,
      indexFile: 'apps.html',
      guestFrameOrigins: [guestOrigin],
    });
    live.controlUiHost = createUiHost({
      shellDir: resolvedShellDir,
      indexFile: 'index.html',
      guestFrameOrigins: [guestOrigin],
    });
    // The admin key exists on disk only while this runner is up, readable only by the OS user.
    atomicWriteFile(adminKeyPath(paths), adminKey);
    lock.updateInfo({ port });
    logger.log('info', 'runner.started', {
      pid: process.pid,
      port,
      controlUiPort,
      controlPort,
      guestPort,
      epoch: lock.info.epoch,
      instanceId,
      version: RUNNER_VERSION,
    });

    let stopping: Promise<void> | undefined;
    let markStopped!: () => void;
    const stopped = new Promise<void>((resolve) => {
      markStopped = resolve;
    });
    const signalHandlers: Array<[NodeJS.Signals, () => void]> = [];
    const stop = (reason = 'requested'): Promise<void> => {
      stopping ??= (async () => {
        logger.log('info', 'runner.stopping', { reason });
        for (const [sig, fn] of signalHandlers) process.off(sig, fn);
        await eventsService.stop();
        await execSupervisor.shutdown();
        const closeServer = async (srv: Server | undefined) => {
          if (!srv) return;
          const closed = new Promise<void>((resolve) => srv.close(() => resolve()));
          srv.closeIdleConnections();
          const grace = setTimeout(
            () => srv.closeAllConnections(),
            options.shutdownGraceMs ?? 5000,
          );
          await closed;
          clearTimeout(grace);
        };
        await closeServer(appsUiServer);
        await closeServer(controlUiServer);
        await closeServer(guestUiServer);
        await closeServer(controlServer);
        rmSync(adminKeyPath(paths), { force: true });
        try {
          await manager?.closeAll();
          controlDb?.close();
        } finally {
          lock.release();
        }
        logger.log('info', 'runner.stopped', { uptimeMs: Date.now() - startedAt });
        markStopped();
      })();
      return stopping;
    };

    if (options.handleSignals) {
      for (const sig of ['SIGINT', 'SIGTERM'] as const) {
        const fn = () => void stop(sig);
        signalHandlers.push([sig, fn]);
        process.on(sig, fn);
      }
    }

    return {
      url: `http://${LOOPBACK_HOST}:${port}`,
      port,
      controlUiUrl: `http://${LOOPBACK_HOST}:${controlUiPort}`,
      controlUiPort,
      controlUrl: `http://${LOOPBACK_HOST}:${controlPort}`,
      controlPort,
      guestUrl: `http://${LOOPBACK_HOST}:${guestPort}`,
      guestPort,
      instanceId,
      epoch: lock.info.epoch,
      workspace,
      stopped,
      stop,
      functions: functionInvoker,
      events: eventsService,
      workflows: workflowsService,
    };
  } catch (error) {
    rmSync(adminKeyPath(paths), { force: true });
    appsUiServer?.close();
    controlUiServer?.close();
    guestUiServer?.close();
    controlServer?.close();
    await manager?.closeAll().catch(() => undefined);
    controlDb?.close();
    lock.release();
    logger.log('error', 'runner.start-failed', {
      code: (error as { code?: string }).code ?? 'UNKNOWN',
    });
    throw error;
  }
}

function defaultOwnerName(): string {
  try {
    const name = userInfo().username.trim();
    return name.length > 0 && name.length <= 200 ? name : 'Owner';
  } catch {
    return 'Owner';
  }
}
