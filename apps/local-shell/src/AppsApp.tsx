/**
 * Apps UI shell (separate port from control-plane admin).
 * Primary app (CRM) owns `/`; slot contributions compose onto its pages.
 */
import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { Banner } from '@astryxdesign/core/Banner';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { HStack } from '@astryxdesign/core/HStack';
import { Spinner } from '@astryxdesign/core/Spinner';
import { Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import {
  ApiError,
  createRemoteUiTransport,
  currentSession,
  exchangeCode,
  listUiViews,
  signOut,
  type SessionInfo,
} from './api';
import { matchAppRoute, type AppRouteEntry } from './app-routes';
import { appsPathToCatalog, catalogToAppsPath, pickHomeRoute } from './apps-mount';
import { useAsync } from './use-async';

const AppViewMount = lazy(async () => {
  const mod = await import('./views/AppViewMount');
  return { default: mod.AppViewMount };
});
const ComposedInterfacePage = lazy(async () => {
  const mod = await import('./views/ComposedInterfacePage');
  return { default: mod.ComposedInterfacePage };
});

type Auth =
  | { state: 'loading' }
  | { state: 'signed-out'; reason?: string }
  | { state: 'signed-in'; session: SessionInfo };

const EXCHANGE_PREFIX = '#exchange=';

function ViewFallback() {
  return (
    <HStack gap={2} align="center">
      <Spinner size="sm" />
      <Text>Loading…</Text>
    </HStack>
  );
}

function SignedOut({ reason }: { reason: string | undefined }) {
  return (
    <VStack gap={4} padding={6} maxWidth={640}>
      {reason ? <Banner status="warning" title="Signed out" description={reason} /> : null}
      <EmptyState
        title="Sign in to the apps UI"
        description="Open the apps sign-in link from the demo or `platform open` (apps port)."
      />
    </VStack>
  );
}

function AppsSignedIn({
  session,
  onSignedOut,
}: {
  session: SessionInfo;
  onSignedOut: (reason?: string) => void;
}) {
  const [pathname, setPathname] = useState(() => window.location.pathname || '/');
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
  const transport = useMemo(() => createRemoteUiTransport(session.csrfToken), [session.csrfToken]);

  useEffect(() => {
    const onPop = () => setPathname(window.location.pathname || '/');
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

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

  const homeRoute = useMemo(() => pickHomeRoute(appRouteEntries), [appRouteEntries]);

  const navigateTo = (appsPath: string) => {
    const next = appsPath || '/';
    if (next === pathname) return;
    window.history.pushState(null, '', next);
    setPathname(next);
  };

  const catalogPath = homeRoute
    ? appsPathToCatalog(pathname, homeRoute)
    : pathname === '/'
      ? ''
      : pathname;

  const match = catalogPath ? matchAppRoute(catalogPath, appRouteEntries) : undefined;

  const handleHostNavigate = (route: string) => {
    if (!route.startsWith('/')) return;
    const appsPath = homeRoute ? catalogToAppsPath(route, homeRoute) : route;
    navigateTo(appsPath);
  };

  if (!uiViews.data && !uiViews.error) {
    return <ViewFallback />;
  }

  if (uiViews.error) {
    return (
      <Banner status="error" title="Could not load app pages" description={uiViews.error.message} />
    );
  }

  if (!homeRoute || appRouteEntries.length === 0) {
    return (
      <EmptyState
        title="No app pages installed"
        description="Install an app that declares routes/…/page.tsx (for example CRM)."
      />
    );
  }

  if (!match) {
    return (
      <VStack gap={3} padding={6}>
        <EmptyState
          title="Page not found"
          description={`No app route for ${pathname}. Try / for the home app.`}
        />
        <Text>
          <button type="button" onClick={() => navigateTo('/')}>
            Go home
          </button>
        </Text>
        <Text>
          <button
            type="button"
            onClick={() => signOut(session.csrfToken).finally(() => onSignedOut('You signed out.'))}
          >
            Sign out
          </button>
        </Text>
      </VStack>
    );
  }

  return (
    <div className="shell-root shell-apps">
      <div className="shell-app-frame">
        <Suspense fallback={<ViewFallback />}>
          {match.entry.implementsInterface !== undefined ? (
            <ComposedInterfacePage
              interfaceId={match.entry.implementsInterface}
              hostAppId={match.entry.appId}
              hostViewId={match.entry.viewId}
              title={match.entry.title}
              params={match.params}
              csrfToken={session.csrfToken}
              transport={transport}
              onHostNavigate={handleHostNavigate}
              chrome="app"
            />
          ) : (
            <AppViewMount
              appId={match.entry.appId}
              viewId={match.entry.viewId}
              title={match.entry.title}
              transport={transport}
              csrfToken={session.csrfToken}
              params={match.params}
              route={match.entry.route}
              {...(match.entry.uiMode !== undefined ? { uiMode: match.entry.uiMode } : {})}
              {...(match.entry.guestUrl !== undefined ? { guestUrl: match.entry.guestUrl } : {})}
              onHostNavigate={handleHostNavigate}
              chrome="app"
            />
          )}
        </Suspense>
      </div>
    </div>
  );
}

export function AppsApp() {
  const [auth, setAuth] = useState<Auth>({ state: 'loading' });

  useEffect(() => {
    let cancelled = false;
    const set = (a: Auth) => !cancelled && setAuth(a);
    const hash = window.location.hash;
    const code = hash.startsWith(EXCHANGE_PREFIX) ? hash.slice(EXCHANGE_PREFIX.length) : undefined;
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
                  'That sign-in link was invalid, expired or already used. Run the demo again.',
              }
            : {}),
        }),
    );
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (auth.state !== 'signed-in') return;
    const timer = window.setInterval(() => {
      currentSession().catch((error: unknown) => {
        if (error instanceof ApiError && error.status === 401) {
          setAuth({
            state: 'signed-out',
            reason: 'Your session ended. Open a new apps sign-in link.',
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
    <AppsSignedIn
      session={auth.session}
      onSignedOut={(reason) => setAuth({ state: 'signed-out', ...(reason ? { reason } : {}) })}
    />
  );
}
