/**
 * Cross-origin React guest host (ADR-0012).
 * App JS never runs on the shell origin; platform IO goes through postMessage → shell APIs.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Banner } from '@astryxdesign/core/Banner';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { Heading } from '@astryxdesign/core/Heading';
import { HStack } from '@astryxdesign/core/HStack';
import { Spinner } from '@astryxdesign/core/Spinner';
import { Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import { createHostBridgeClient, type ContributionEntry } from '@meitheal/guest';
import { ApiError, invokeFunction } from '../api';

export interface GuestFrameProps {
  readonly appId: string;
  readonly viewId: string;
  readonly title: string;
  readonly guestUrl: string;
  readonly csrfToken: string;
  readonly params?: Record<string, unknown>;
  readonly route?: string;
  /** Active contributions for in-page `<Slot>` nesting (host pages). */
  readonly contributions?: Record<string, readonly ContributionEntry[]>;
  readonly onHostNavigate?: (route: string) => void;
  readonly chrome?: 'host' | 'app';
}

function guestOriginOf(url: string): string {
  const u = new URL(url, window.location.href);
  return u.origin;
}

function nestedOriginsFrom(
  contributions: Record<string, readonly ContributionEntry[]> | undefined,
): string[] {
  if (!contributions) return [];
  const set = new Set<string>();
  for (const list of Object.values(contributions)) {
    for (const c of list) {
      try {
        set.add(guestOriginOf(c.guestUrl));
      } catch {
        /* ignore bad urls */
      }
    }
  }
  return [...set];
}

export function GuestFrame({
  appId,
  viewId,
  title,
  guestUrl,
  csrfToken,
  params,
  route,
  contributions,
  onHostNavigate,
  chrome = 'host',
}: GuestFrameProps) {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(480);
  const [ready, setReady] = useState(false);
  const [toast, setToast] = useState<{ message: string; tone?: string } | undefined>();
  const [error, setError] = useState<string | undefined>();
  const guestOrigin = useMemo(() => guestOriginOf(guestUrl), [guestUrl]);
  const nestedOrigins = useMemo(() => nestedOriginsFrom(contributions), [contributions]);

  const appIdRef = useRef(appId);
  const viewIdRef = useRef(viewId);
  const paramsRef = useRef(params);
  const routeRef = useRef(route);
  const contribRef = useRef(contributions);
  const csrfRef = useRef(csrfToken);
  const navigateRef = useRef(onHostNavigate);
  appIdRef.current = appId;
  viewIdRef.current = viewId;
  paramsRef.current = params;
  routeRef.current = route;
  contribRef.current = contributions;
  csrfRef.current = csrfToken;
  navigateRef.current = onHostNavigate;

  useEffect(() => {
    const iframe = iframeRef.current;
    if (!iframe) return;

    let bridge: ReturnType<typeof createHostBridgeClient> | undefined;

    const bind = () => {
      const win = iframe.contentWindow;
      if (!win) return;
      bridge?.stop();
      bridge = createHostBridgeClient({
        contentWindow: win,
        guestOrigin,
        nestedGuestOrigins: nestedOrigins,
        handlers: {
          onReady: () => {
            setReady(true);
            bridge?.sendInit({
              appId: appIdRef.current,
              viewId: viewIdRef.current,
              ...(paramsRef.current !== undefined ? { params: paramsRef.current } : {}),
              ...(routeRef.current !== undefined ? { route: routeRef.current } : {}),
              ...(contribRef.current !== undefined ? { contributions: contribRef.current } : {}),
            });
          },
          onInvoke: async ({ contractId, input }) => {
            try {
              const res = await invokeFunction(csrfRef.current, {
                contractId,
                input: input ?? {},
              });
              return { ok: true as const, output: res.output };
            } catch (err) {
              if (err instanceof ApiError) {
                return { ok: false as const, code: err.code, message: err.message };
              }
              return {
                ok: false as const,
                code: 'INTERNAL',
                message: err instanceof Error ? err.message : String(err),
              };
            }
          },
          onNavigate: (r) => navigateRef.current?.(r),
          onToast: (message, tone) =>
            setToast({ message, ...(tone !== undefined ? { tone } : {}) }),
          onResize: (heightPx) => setHeight(Math.max(120, Math.min(heightPx, 20_000))),
        },
      });
      bridge.start();
    };

    setReady(false);
    bind();
    iframe.addEventListener('load', bind);
    return () => {
      iframe.removeEventListener('load', bind);
      bridge?.stop();
    };
  }, [guestOrigin, guestUrl, nestedOrigins]);

  useEffect(() => {
    if (!ready) return;
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    win.postMessage(
      {
        channel: 'platform.guest-bridge',
        version: '1.0.0',
        type: 'init',
        appId,
        viewId,
        ...(params !== undefined ? { params } : {}),
        ...(route !== undefined ? { route } : {}),
        ...(contributions !== undefined ? { contributions } : {}),
      },
      guestOrigin,
    );
  }, [ready, appId, viewId, params, route, contributions, guestOrigin]);

  const showHostTitle = chrome === 'host';

  return (
    <VStack gap={4}>
      {showHostTitle ? (
        <HStack gap={2} align="center" justify="between">
          <Heading level={1}>{title}</Heading>
          {!ready ? (
            <HStack gap={2} align="center">
              <Spinner size="sm" />
              <Text color="secondary">Loading guest…</Text>
            </HStack>
          ) : null}
        </HStack>
      ) : null}

      {toast !== undefined ? (
        <Banner
          status={toast.tone === 'error' ? 'error' : toast.tone === 'warning' ? 'warning' : 'info'}
          title={toast.message}
          isDismissable
          onDismiss={() => setToast(undefined)}
        />
      ) : null}

      {error !== undefined ? (
        <EmptyState title="Guest error" description={error} />
      ) : (
        <iframe
          ref={iframeRef}
          title={title}
          src={guestUrl}
          sandbox="allow-scripts allow-forms allow-same-origin"
          referrerPolicy="no-referrer"
          height={height}
          className="shell-guest-frame"
          onError={() => setError('Failed to load guest frame')}
        />
      )}
    </VStack>
  );
}
