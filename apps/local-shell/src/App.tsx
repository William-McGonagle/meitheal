import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { AppShell } from '@astryxdesign/core/AppShell';
import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { Heading } from '@astryxdesign/core/Heading';
import { HStack } from '@astryxdesign/core/HStack';
import { SideNav, SideNavHeading, SideNavItem, SideNavSection } from '@astryxdesign/core/SideNav';
import { Spinner } from '@astryxdesign/core/Spinner';
import { Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import type { CapabilityDescriptor } from '@meitheal/sdk';
import {
  ApiError,
  createRemoteUiTransport,
  createShellTransport,
  currentSession,
  exchangeCode,
  getDevStatus,
  getLogs,
  getUsers,
  getAccess,
  getWorkspace,
  listUiViews,
  signOut,
  type SessionInfo,
  type WorkspaceOverview,
} from './api';
import { matchAppRoute, parsePlatformPath, platformPath, type AppRouteEntry } from './app-routes';
import { DEV_RELOAD_POLL_MS, createDevReloadPoller } from './dev-reload';
import { visibleRemoteViews, visibleViews, type ViewId } from './nav';
import { useAsync } from './use-async';

const DatabasesView = lazy(async () => {
  const mod = await import('./views/DatabasesView');
  return { default: mod.DatabasesView };
});
const SchemasView = lazy(async () => {
  const mod = await import('./views/SchemasView');
  return { default: mod.SchemasView };
});
const AppsView = lazy(async () => {
  const mod = await import('./views/AppsView');
  return { default: mod.AppsView };
});
const ReleasesView = lazy(async () => {
  const mod = await import('./views/ReleasesView');
  return { default: mod.ReleasesView };
});
const FunctionsView = lazy(async () => {
  const mod = await import('./views/FunctionsView');
  return { default: mod.FunctionsView };
});
const InterfacesView = lazy(async () => {
  const mod = await import('./views/InterfacesView');
  return { default: mod.InterfacesView };
});
const WorkflowsView = lazy(async () => {
  const mod = await import('./views/WorkflowsView');
  return { default: mod.WorkflowsView };
});
const AppViewMount = lazy(async () => {
  const mod = await import('./views/AppViewMount');
  return { default: mod.AppViewMount };
});
const ComposedInterfacePage = lazy(async () => {
  const mod = await import('./views/ComposedInterfacePage');
  return { default: mod.ComposedInterfacePage };
});

/** Views that exist in this build. Feature views are added when they become real. */
const IMPLEMENTED: ReadonlySet<ViewId> = new Set<ViewId>([
  'workspace',
  'logs',
  'settings',
  'databases',
  'schemas',
  'apps',
  'releases',
  'functions',
  'interfaces',
  'workflows',
]);

type ShellSelection =
  | { kind: 'builtin'; id: ViewId }
  | {
      kind: 'app-route';
      entry: AppRouteEntry;
      params: Record<string, string>;
    };

type Auth =
  | { state: 'loading' }
  | { state: 'signed-out'; reason?: string }
  | { state: 'signed-in'; session: SessionInfo };

function ErrorBanner({ error }: { error: Error }) {
  return <Banner status="error" title="Something went wrong" description={error.message} />;
}

function ViewFallback() {
  return (
    <HStack gap={2} align="center">
      <Spinner size="sm" />
      <Text>Loading…</Text>
    </HStack>
  );
}

function WorkspaceView({ overview }: { overview: WorkspaceOverview }) {
  const seconds = Math.round(overview.runner.uptimeMs / 1000);
  return (
    <VStack gap={4}>
      <Heading level={1}>{overview.workspace.name ?? 'Workspace'}</Heading>
      <Card padding={4}>
        <VStack gap={2}>
          <Text weight="bold">Workspace</Text>
          <Text>ID: {overview.workspace.id}</Text>
          <Text>Created: {overview.workspace.createdAt}</Text>
        </VStack>
      </Card>
      <Card padding={4}>
        <VStack gap={2}>
          <Text weight="bold">Runner</Text>
          <Text>
            Version {overview.runner.version} · epoch {overview.runner.epoch} · up {seconds}s
          </Text>
        </VStack>
      </Card>
      <Card padding={4}>
        <VStack gap={2}>
          <Text weight="bold">You</Text>
          <HStack gap={2} align="center">
            <Text>{overview.user.displayName}</Text>
            {overview.user.roles.map((role) => (
              <Badge key={role} label={role} />
            ))}
          </HStack>
        </VStack>
      </Card>
    </VStack>
  );
}

function LogsView() {
  const logs = useAsync(() => getLogs(200), []);
  useEffect(() => {
    const timer = window.setInterval(logs.reload, 5000);
    return () => window.clearInterval(timer);
  }, [logs.reload]);
  return (
    <VStack gap={3}>
      <HStack gap={2} align="center" justify="between">
        <Heading level={1}>Logs</Heading>
        <Button label="Refresh" onClick={logs.reload} />
      </HStack>
      {logs.error ? <ErrorBanner error={logs.error} /> : null}
      <pre className="log-view" aria-label="Runner log">
        {(logs.data?.lines ?? []).join('\n') || 'No log entries yet.'}
      </pre>
    </VStack>
  );
}

function SettingsView({ session, onSignOut }: { session: SessionInfo; onSignOut: () => void }) {
  const access = useAsync(getAccess, []);
  const canSeeUsers = access.data?.permissions.includes('workspace/users:read') ?? false;
  const users = useAsync(
    () => (canSeeUsers ? getUsers() : Promise.resolve({ users: [] })),
    [canSeeUsers],
  );
  return (
    <VStack gap={4}>
      <Heading level={1}>Settings</Heading>
      <Card padding={4}>
        <VStack gap={3}>
          <Text weight="bold">Session</Text>
          <Text>
            Signed in as {session.user.displayName} ({session.user.roles.join(', ')}). The session
            lives in an HttpOnly cookie and ends when you sign out, it expires, or the owner
            disables your user.
          </Text>
          <HStack gap={2}>
            <Button label="Sign out" variant="secondary" onClick={onSignOut} />
          </HStack>
        </VStack>
      </Card>
      {canSeeUsers ? (
        <Card padding={4}>
          <VStack gap={2}>
            <Text weight="bold">Local users</Text>
            {users.error ? <ErrorBanner error={users.error} /> : null}
            {(users.data?.users ?? []).map((u) => (
              <HStack key={u.id} gap={2} align="center">
                <Text>{u.displayName}</Text>
                {u.roles.map((r) => (
                  <Badge key={r} label={r} />
                ))}
                {u.disabled ? <Badge label="disabled" /> : null}
              </HStack>
            ))}
            <Text color="secondary">Add personas with “platform user add” in a terminal.</Text>
          </VStack>
        </Card>
      ) : null}
    </VStack>
  );
}

function SignedOut({ reason }: { reason: string | undefined }) {
  return (
    <VStack gap={4} padding={6} maxWidth={640}>
      {reason ? <Banner status="warning" title="Signed out" description={reason} /> : null}
      <EmptyState
        title="Sign in from your terminal"
        description="Run “platform open” in this workspace. It opens a single-use sign-in link for this browser."
      />
    </VStack>
  );
}

function SignedIn({
  session,
  onSignedOut,
}: {
  session: SessionInfo;
  onSignedOut: (reason?: string) => void;
}) {
  const [pathname, setPathname] = useState(() => window.location.pathname || '/');
  const overview = useAsync(getWorkspace, []);
  const access = useAsync(getAccess, []);
  const [capabilities, setCapabilities] = useState<CapabilityDescriptor[]>([]);
  const uiViews = useAsync(
    () =>
      listUiViews(session.csrfToken).catch(() => ({
        views: [] as Array<{
          appId: string;
          viewId: string;
          title: string;
          navLabel?: string;
          route?: string;
          implementsInterface?: string;
          uiMode?: 'protocol' | 'react-guest';
          guestUrl?: string;
        }>,
      })),
    [session.csrfToken],
  );
  const remoteUiTransport = useMemo(
    () => createRemoteUiTransport(session.csrfToken),
    [session.csrfToken],
  );

  useEffect(() => {
    let cancelled = false;
    createShellTransport(session.csrfToken)
      .capabilities()
      .then((result) => {
        if (!cancelled && result.ok) setCapabilities(result.value.capabilities);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [session.csrfToken]);

  useEffect(() => {
    const onPop = () => setPathname(window.location.pathname || '/');
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  // Hot reload: when `platform dev` bumps overlay epoch, soft-reload the shell page.
  useEffect(() => {
    const poller = createDevReloadPoller({
      getEpoch: async () => (await getDevStatus()).reloadEpoch,
      reload: () => window.location.reload(),
    });
    const tick = () => void poller.tick();
    tick();
    const timer = window.setInterval(tick, DEV_RELOAD_POLL_MS);
    return () => {
      poller.cancel();
      window.clearInterval(timer);
    };
  }, []);

  const views = useMemo(
    () =>
      visibleViews({
        capabilities,
        permissions: access.data?.permissions ?? [],
        implemented: IMPLEMENTED,
      }),
    [capabilities, access.data],
  );
  const remoteViews = useMemo(
    () =>
      visibleRemoteViews({
        capabilities,
        views: uiViews.data?.views ?? [],
      }),
    [capabilities, uiViews.data],
  );

  const appRouteEntries = useMemo((): AppRouteEntry[] => {
    const out: AppRouteEntry[] = [];
    for (const v of uiViews.data?.views ?? []) {
      if (typeof v.route === 'string' && v.route.length > 0) {
        out.push({
          appId: v.appId,
          viewId: v.viewId,
          title: v.title,
          route: v.route,
          ...(v.implementsInterface !== undefined
            ? { implementsInterface: v.implementsInterface }
            : {}),
          ...(v.uiMode !== undefined ? { uiMode: v.uiMode } : {}),
          ...(v.guestUrl !== undefined ? { guestUrl: v.guestUrl } : {}),
        });
      }
    }
    return out;
  }, [uiViews.data]);

  const navigateTo = (path: string) => {
    if (path === pathname) return;
    window.history.pushState(null, '', path);
    setPathname(path);
  };

  // Resolve selection from URL (ADR-0010).
  const selection: ShellSelection = useMemo(() => {
    const platformView = parsePlatformPath(pathname);
    if (platformView !== undefined && IMPLEMENTED.has(platformView as ViewId)) {
      return { kind: 'builtin', id: platformView as ViewId };
    }
    const appMatch = matchAppRoute(pathname, appRouteEntries);
    if (appMatch) {
      return { kind: 'app-route', entry: appMatch.entry, params: appMatch.params };
    }
    // Legacy: remote view without route — stay under platform when path is / or unknown.
    if (pathname === '/' || pathname === '') {
      return { kind: 'builtin', id: 'workspace' };
    }
    return { kind: 'builtin', id: 'workspace' };
  }, [pathname, appRouteEntries]);

  // Normalize bare `/` to `/_platform`.
  useEffect(() => {
    if (pathname === '/' || pathname === '') {
      navigateTo(platformPath('workspace'));
    }
  }, [pathname]);

  const appRouteSelection = selection.kind === 'app-route' ? selection : undefined;
  const builtinId =
    appRouteSelection !== undefined
      ? undefined
      : selection.kind === 'builtin' && views.some((v) => v.id === selection.id)
        ? selection.id
        : 'workspace';
  const fullBleed = appRouteSelection !== undefined;

  const handleHostNavigate = (route: string) => {
    if (route.startsWith('/')) {
      navigateTo(route);
      return;
    }
  };

  const doSignOut = () => {
    signOut(session.csrfToken).finally(() => onSignedOut('You signed out.'));
  };

  const main = (
    <>
      {builtinId === 'workspace' ? (
        overview.error ? (
          <ErrorBanner error={overview.error} />
        ) : overview.data ? (
          <WorkspaceView overview={overview.data} />
        ) : (
          <Text>Loading…</Text>
        )
      ) : null}
      {builtinId === 'logs' ? <LogsView /> : null}
      {builtinId === 'settings' ? <SettingsView session={session} onSignOut={doSignOut} /> : null}
      {builtinId === 'databases' ? (
        <Suspense fallback={<ViewFallback />}>
          <DatabasesView csrfToken={session.csrfToken} />
        </Suspense>
      ) : null}
      {builtinId === 'schemas' ? (
        <Suspense fallback={<ViewFallback />}>
          <SchemasView />
        </Suspense>
      ) : null}
      {builtinId === 'apps' ? (
        <Suspense fallback={<ViewFallback />}>
          <AppsView />
        </Suspense>
      ) : null}
      {builtinId === 'releases' ? (
        <Suspense fallback={<ViewFallback />}>
          <ReleasesView />
        </Suspense>
      ) : null}
      {builtinId === 'functions' ? (
        <Suspense fallback={<ViewFallback />}>
          <FunctionsView csrfToken={session.csrfToken} />
        </Suspense>
      ) : null}
      {builtinId === 'interfaces' ? (
        <Suspense fallback={<ViewFallback />}>
          <InterfacesView csrfToken={session.csrfToken} />
        </Suspense>
      ) : null}
      {builtinId === 'workflows' ? (
        <Suspense fallback={<ViewFallback />}>
          <WorkflowsView csrfToken={session.csrfToken} />
        </Suspense>
      ) : null}
      {appRouteSelection !== undefined ? (
        <Suspense fallback={<ViewFallback />}>
          {appRouteSelection.entry.implementsInterface !== undefined ? (
            <ComposedInterfacePage
              interfaceId={appRouteSelection.entry.implementsInterface}
              hostAppId={appRouteSelection.entry.appId}
              hostViewId={appRouteSelection.entry.viewId}
              title={appRouteSelection.entry.title}
              params={appRouteSelection.params}
              csrfToken={session.csrfToken}
              transport={remoteUiTransport}
              onHostNavigate={handleHostNavigate}
              chrome="app"
            />
          ) : (
            <AppViewMount
              appId={appRouteSelection.entry.appId}
              viewId={appRouteSelection.entry.viewId}
              title={appRouteSelection.entry.title}
              transport={remoteUiTransport}
              csrfToken={session.csrfToken}
              params={appRouteSelection.params}
              route={appRouteSelection.entry.route}
              {...(appRouteSelection.entry.uiMode !== undefined
                ? { uiMode: appRouteSelection.entry.uiMode }
                : {})}
              {...(appRouteSelection.entry.guestUrl !== undefined
                ? { guestUrl: appRouteSelection.entry.guestUrl }
                : {})}
              onHostNavigate={handleHostNavigate}
              chrome="app"
            />
          )}
        </Suspense>
      ) : null}
    </>
  );

  if (fullBleed) {
    return (
      <div className="shell-root shell-full-bleed">
        <div className="shell-app-frame">
          <div className="shell-app-chrome">
            <HStack gap={2} align="center">
              <Button
                label="Platform"
                variant="secondary"
                onClick={() => navigateTo(platformPath('workspace'))}
              />
            </HStack>
          </div>
          {main}
        </div>
      </div>
    );
  }

  return (
    <AppShell
      contentPadding={6}
      sideNav={
        <SideNav header={<SideNavHeading heading="Platform" subheading="Local workspace" />}>
          {views.map((v) => (
            <SideNavItem
              key={v.id}
              label={v.label}
              isSelected={builtinId === v.id}
              onClick={() => navigateTo(platformPath(v.id))}
            />
          ))}
          {remoteViews.length > 0 ? (
            <SideNavSection title="Apps">
              {remoteViews.map((item) => {
                const catalog = (uiViews.data?.views ?? []).find(
                  (v) => v.appId === item.appId && v.viewId === item.viewId,
                );
                return (
                  <SideNavItem
                    key={item.key}
                    label={item.navLabel}
                    isSelected={Boolean(
                      catalog?.route && !catalog.route.includes(':') && pathname === catalog.route,
                    )}
                    onClick={() => {
                      if (catalog?.route) {
                        // Static routes without params navigate directly; dynamic stay under platform mount.
                        if (!catalog.route.includes(':')) {
                          navigateTo(catalog.route);
                          return;
                        }
                      }
                      navigateTo(platformPath('apps'));
                    }}
                  />
                );
              })}
            </SideNavSection>
          ) : null}
        </SideNav>
      }
    >
      {main}
    </AppShell>
  );
}

const EXCHANGE_PREFIX = '#exchange=';

export function App() {
  const [auth, setAuth] = useState<Auth>({ state: 'loading' });

  useEffect(() => {
    let cancelled = false;
    const set = (a: Auth) => !cancelled && setAuth(a);
    const hash = window.location.hash;
    const code = hash.startsWith(EXCHANGE_PREFIX) ? hash.slice(EXCHANGE_PREFIX.length) : undefined;
    // Remove the single-use code from the address bar and history before doing anything else.
    if (code !== undefined) {
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
    }
    (code !== undefined ? exchangeCode(code) : currentSession()).then(
      (session) => set({ state: 'signed-in', session }),
      (error: Error) =>
        set({
          state: 'signed-out',
          ...(code !== undefined && error instanceof ApiError
            ? {
                reason:
                  'That sign-in link was invalid, expired or already used. Run “platform open” again.',
              }
            : {}),
        }),
    );
    return () => {
      cancelled = true;
    };
  }, []);

  // Detect expiry/revocation while the tab stays open.
  useEffect(() => {
    if (auth.state !== 'signed-in') return;
    const timer = window.setInterval(() => {
      currentSession().catch((error: unknown) => {
        if (error instanceof ApiError && error.status === 401) {
          setAuth({
            state: 'signed-out',
            reason: 'Your session ended. Run “platform open” to sign in again.',
          });
        }
      });
    }, 60_000);
    return () => window.clearInterval(timer);
  }, [auth.state]);

  if (auth.state === 'loading') return <div className="shell-root" aria-busy="true" />;
  if (auth.state === 'signed-out') {
    return (
      <div className="shell-root">
        <SignedOut reason={auth.reason} />
      </div>
    );
  }
  return (
    <div className="shell-root">
      <SignedIn
        session={auth.session}
        onSignedOut={(reason) => setAuth({ state: 'signed-out', ...(reason ? { reason } : {}) })}
      />
    </div>
  );
}
