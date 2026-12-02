/**
 * In-page multi-app composition point (ADR-0012).
 * Renders active contributions as nested cross-origin iframes and pushes live
 * serializable props (+ bridged callbacks) into them.
 */
import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import {
  contributionGuestUrl,
  hostMsg,
  parseGuestToHost,
  type ContributionEntry,
} from '../index.js';
import { useGuestContext } from './context.js';
import { splitSlotProps } from './slot-props.js';

export interface SlotProps {
  readonly id: string;
  readonly children?: ReactNode;
  readonly className?: string;
  readonly style?: CSSProperties;
  /** Any extra props: JSON data and/or function callbacks for contributions. */
  readonly [key: string]: unknown;
}

function originOf(url: string): string {
  return new URL(url, window.location.href).origin;
}

function sortContribs(list: readonly ContributionEntry[]): ContributionEntry[] {
  return [...list].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
}

export function Slot(props: SlotProps) {
  const { id, children, className, style, ...rest } = props;
  const { contributions, shellOrigin, params, claimSlot, releaseSlot } = useGuestContext();
  const contribs = useMemo(() => sortContribs(contributions[id] ?? []), [contributions, id]);
  const split = splitSlotProps(rest as Record<string, unknown>);
  const propsJson = JSON.stringify(split.data);
  const callbackIdsKey = split.callbackIds.join('\0');
  // Stabilize callbacks via ref so identity churn doesn't remount iframes.
  const callbacksRef = useRef(split.callbacks);
  callbacksRef.current = split.callbacks;

  const iframeRefs = useRef(new Map<string, HTMLIFrameElement>());
  const [heights, setHeights] = useState<Record<string, number>>({});

  useEffect(() => {
    claimSlot(id);
    return () => releaseSlot(id);
  }, [claimSlot, releaseSlot, id]);

  // Listen for nested ready / resize / slotCallback from contribution iframes.
  useEffect(() => {
    const data = JSON.parse(propsJson) as Record<string, unknown>;
    const callbackIds = callbackIdsKey ? callbackIdsKey.split('\0') : [];
    const onMessage = (event: MessageEvent) => {
      const msg = parseGuestToHost(event.data);
      if (!msg) return;
      const allowed = new Set(contribs.map((c) => originOf(c.guestUrl)));
      if (!allowed.has(event.origin)) return;

      const key = [...iframeRefs.current.entries()].find(
        ([, el]) => el.contentWindow === event.source,
      )?.[0];

      if (msg.type === 'ready' && key) {
        const entry = contribs.find(
          (c) => `${c.appId}:${c.viewId}:${c.contributionId ?? ''}` === key,
        );
        const win = event.source as Window;
        if (!entry) return;
        win.postMessage(
          hostMsg('init', {
            appId: entry.appId,
            viewId: entry.viewId,
            params: {
              ...params,
              ...data,
            },
          }),
          event.origin,
        );
        win.postMessage(
          hostMsg('slotProps', {
            props: data,
            callbacks: callbackIds,
          }),
          event.origin,
        );
        return;
      }

      if (msg.type === 'resize' && key) {
        setHeights((h) => ({ ...h, [key]: Math.max(80, Math.min(msg.heightPx, 20_000)) }));
        return;
      }

      if (msg.type === 'slotCallback') {
        const fn = callbacksRef.current[msg.callbackId];
        const win = event.source as Window | null;
        if (!win) return;
        void (async () => {
          try {
            if (!fn) {
              win.postMessage(
                hostMsg('slotCallbackResult', {
                  correlationId: msg.correlationId,
                  ok: false,
                  error: { code: 'NOT_FOUND', message: `Unknown callback ${msg.callbackId}` },
                }),
                event.origin,
              );
              return;
            }
            const result = await Promise.resolve(fn(...(msg.args ?? [])));
            let safe: unknown = null;
            try {
              safe = result === undefined ? null : JSON.parse(JSON.stringify(result));
            } catch {
              safe = null;
            }
            win.postMessage(
              hostMsg('slotCallbackResult', {
                correlationId: msg.correlationId,
                ok: true,
                result: safe,
              }),
              event.origin,
            );
          } catch (err) {
            win.postMessage(
              hostMsg('slotCallbackResult', {
                correlationId: msg.correlationId,
                ok: false,
                error: {
                  code: 'CALLBACK_FAILED',
                  message: err instanceof Error ? err.message : String(err),
                },
              }),
              event.origin,
            );
          }
        })();
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
    // propsJson / callbackIdsKey keep handler in sync without remounting.
  }, [contribs, params, propsJson, callbackIdsKey]);

  // Push live prop updates without remounting iframes.
  useEffect(() => {
    const data = JSON.parse(propsJson) as Record<string, unknown>;
    const callbackIds = callbackIdsKey ? callbackIdsKey.split('\0') : [];
    for (const c of contribs) {
      const key = `${c.appId}:${c.viewId}:${c.contributionId ?? ''}`;
      const el = iframeRefs.current.get(key);
      const win = el?.contentWindow;
      if (!win) continue;
      win.postMessage(
        hostMsg('slotProps', {
          props: data,
          callbacks: callbackIds,
        }),
        originOf(c.guestUrl),
      );
    }
  }, [contribs, propsJson, callbackIdsKey]);

  const parentOrigin = typeof window !== 'undefined' ? window.location.origin : '';

  return (
    <div
      data-platform-slot={id}
      className={className}
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 12,
        width: '100%',
        ...style,
      }}
    >
      {children}
      {contribs.length === 0 ? null : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12, width: '100%' }}>
          {contribs.map((c) => {
            const key = `${c.appId}:${c.viewId}:${c.contributionId ?? ''}`;
            const src = contributionGuestUrl({
              baseGuestUrl: c.guestUrl,
              shellOrigin,
              parentOrigin,
            });
            const height = heights[key] ?? 160;
            return (
              <iframe
                key={key}
                ref={(el) => {
                  if (el) iframeRefs.current.set(key, el);
                  else iframeRefs.current.delete(key);
                }}
                title={c.title}
                src={src}
                sandbox="allow-scripts allow-forms allow-same-origin"
                referrerPolicy="no-referrer"
                height={height}
                className="platform-slot-contribution"
                style={{
                  width: '100%',
                  border: '0',
                  display: 'block',
                  background: 'transparent',
                }}
              />
            );
          })}
        </div>
      )}
    </div>
  );
}

/** @deprecated Use {@link Slot}. */
export const SlotOutlet = Slot;
