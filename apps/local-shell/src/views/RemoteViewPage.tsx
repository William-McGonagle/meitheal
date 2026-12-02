import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { Heading } from '@astryxdesign/core/Heading';
import { HStack } from '@astryxdesign/core/HStack';
import { Spinner } from '@astryxdesign/core/Spinner';
import { Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import type { ActionRef } from '@meitheal/ui-protocol';
import {
  RemoteUiRenderer,
  RemoteUiSessionClient,
  type RemoteUiHostHandlers,
  type RemoteUiSessionSnapshot,
  type RemoteUiTransport,
  type ToastPayload,
} from '../remote-ui';

export interface RemoteViewPageProps {
  readonly appId: string;
  readonly viewId: string;
  readonly title: string;
  readonly transport: RemoteUiTransport;
  readonly params?: Record<string, unknown>;
  readonly route?: string;
  readonly onHostNavigate?: ((route: string) => void) | undefined;
  /**
   * `host` (default): shell owns the page H1 (platform embeds).
   * `app`: app tree owns chrome — no duplicate host title (full-bleed catalog routes).
   */
  readonly chrome?: 'host' | 'app';
}

export function RemoteViewPage({
  appId,
  viewId,
  title,
  transport,
  params,
  route,
  onHostNavigate,
  chrome = 'host',
}: RemoteViewPageProps) {
  const [snapshot, setSnapshot] = useState<RemoteUiSessionSnapshot | undefined>(undefined);
  const [toast, setToast] = useState<ToastPayload | undefined>(undefined);
  const clientRef = useRef<RemoteUiSessionClient | null>(null);

  const client = useMemo(() => {
    const session = new RemoteUiSessionClient({
      transport,
      onChange: setSnapshot,
      onToast: setToast,
      onNavigate: (payload) => onHostNavigate?.(payload.route),
      onNeedsResync: () => {
        void clientRef.current?.remount();
      },
    });
    clientRef.current = session;
    return session;
  }, [transport, onHostNavigate]);

  const paramsKey = JSON.stringify(params ?? null);

  useEffect(() => {
    const parsedParams =
      paramsKey === 'null' ? undefined : (JSON.parse(paramsKey) as Record<string, unknown>);
    void client.mount({
      appId,
      viewId,
      ...(route !== undefined ? { route } : {}),
      ...(parsedParams !== undefined ? { params: parsedParams } : {}),
    });
    return () => {
      void client.unmount();
    };
  }, [client, appId, viewId, route, paramsKey]);

  const handlers: RemoteUiHostHandlers = useMemo(
    () => ({
      formValues: snapshot?.formValues ?? {},
      onAction: (ref: ActionRef, formState) => {
        client.enqueueAction({
          type: 'action',
          actionId: ref.action,
          ...(ref.args !== undefined ? { args: ref.args } : {}),
          ...(formState !== undefined ? { formState } : {}),
        });
      },
      onInputChange: (nodeId, name, value) => {
        client.notifyInputChange(nodeId, name, value);
      },
      onFormSubmit: (ref, formState) => {
        client.enqueueAction({
          type: 'formSubmit',
          actionId: ref.action,
          formState,
        });
      },
      onNavigate: (route) => onHostNavigate?.(route),
    }),
    [client, snapshot?.formValues, onHostNavigate],
  );

  const remount = useCallback(() => {
    void client.remount();
  }, [client]);

  const status = snapshot?.status ?? 'mounting';

  const showHostTitle = chrome === 'host';
  const showRemount = status === 'expired' || status === 'error' || status === 'resync';

  return (
    <VStack gap={4}>
      {showHostTitle || showRemount ? (
        <HStack gap={2} align="center" justify="between">
          {showHostTitle ? <Heading level={1}>{title}</Heading> : <span />}
          {showRemount ? <Button label="Remount" variant="secondary" onClick={remount} /> : null}
        </HStack>
      ) : null}

      {toast !== undefined ? (
        <Banner
          status="info"
          title={toast.message}
          isDismissable
          onDismiss={() => setToast(undefined)}
        />
      ) : null}

      {status === 'mounting' || status === 'idle' ? (
        <HStack gap={2} align="center">
          <Spinner size="sm" label="Loading view…" />
        </HStack>
      ) : null}

      {status === 'expired' ? (
        <EmptyState
          title="Session expired"
          description="This remote UI session ended. Remount to continue."
          actions={<Button label="Remount view" onClick={remount} />}
        />
      ) : null}

      {status === 'error' ? (
        /permission|denied|403|PERMISSION_DENIED/i.test(snapshot?.errorMessage ?? '') ? (
          <EmptyState
            title="Access denied"
            description={
              snapshot?.errorMessage ??
              'You do not have permission to open this view. Ask a workspace owner to update grants.'
            }
          />
        ) : (
          <Banner
            status="error"
            title="Remote UI error"
            description={snapshot?.errorMessage ?? 'Unknown error'}
          />
        )
      ) : null}

      {status === 'resync' ? (
        <Banner
          status="warning"
          title="Resyncing"
          description={snapshot?.errorMessage ?? 'Sequence gap — remounting…'}
        />
      ) : null}

      {status === 'ready' && snapshot?.tree !== undefined ? (
        <RemoteUiRenderer tree={snapshot.tree} handlers={handlers} skipValidate />
      ) : null}

      {status === 'ready' && snapshot?.tree === undefined ? (
        <EmptyState title="Empty view" description="The app returned no UI tree." />
      ) : null}

      {status === 'unmounted' ? <Text color="secondary">View closed.</Text> : null}
    </VStack>
  );
}
