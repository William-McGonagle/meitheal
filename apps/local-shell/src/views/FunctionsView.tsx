import { useEffect, useMemo, useState } from 'react';
import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { Heading } from '@astryxdesign/core/Heading';
import { HStack } from '@astryxdesign/core/HStack';
import { List, ListItem } from '@astryxdesign/core/List';
import { Spinner } from '@astryxdesign/core/Spinner';
import { Text } from '@astryxdesign/core/Text';
import { TextArea } from '@astryxdesign/core/TextArea';
import { TextInput } from '@astryxdesign/core/TextInput';
import { VStack } from '@astryxdesign/core/VStack';
import {
  ApiError,
  getFunctionInfo,
  getFunctionLogs,
  getFunctions,
  getUsers,
  invokeFunction,
  type FunctionCatalogDetailView,
  type FunctionCatalogItemView,
  type FunctionLogEntryView,
} from '../api';
import {
  canSelectPersona,
  defaultInputJson,
  formatInvokeResult,
  formatSchemaSummary,
} from '../functions-model';
import { useAsync } from '../use-async';

function ErrorBanner({ error }: { error: Error }) {
  return <Banner status="error" title="Something went wrong" description={error.message} />;
}

function FunctionDetail({
  contractId,
  csrfToken,
  testMode,
  onBack,
}: {
  contractId: string;
  csrfToken: string;
  testMode: boolean;
  onBack: () => void;
}) {
  const detail = useAsync(() => getFunctionInfo(contractId), [contractId]);
  const logs = useAsync(() => getFunctionLogs({ limit: 40, contractId }), [contractId]);
  const users = useAsync(
    () =>
      canSelectPersona(testMode)
        ? getUsers().catch(() => ({ users: [] as Array<{ id: string }> }))
        : Promise.resolve({ users: [] as Array<{ id: string }> }),
    [testMode],
  );
  const fn: FunctionCatalogDetailView | undefined = detail.data?.function;
  const [inputText, setInputText] = useState('{\n  \n}');
  const [idemKey, setIdemKey] = useState('');
  const [persona, setPersona] = useState('');
  const [busy, setBusy] = useState(false);
  const [resultText, setResultText] = useState<string | null>(null);

  useEffect(() => {
    if (fn) setInputText(defaultInputJson(fn));
  }, [fn?.contractId, fn?.version]);

  const runInvoke = async () => {
    if (!fn) return;
    setBusy(true);
    setResultText(null);
    try {
      let parsed: unknown;
      try {
        parsed = JSON.parse(inputText) as unknown;
      } catch {
        setResultText(
          formatInvokeResult({
            ok: false,
            error: { code: 'VALIDATION_FAILED', message: 'Input must be valid JSON' },
          }),
        );
        return;
      }
      const body: {
        contractId: string;
        version: string;
        input: unknown;
        idempotencyKey?: string;
        as?: string;
      } = {
        contractId: fn.contractId,
        version: fn.version,
        input: parsed,
      };
      if (idemKey.trim() !== '') body.idempotencyKey = idemKey.trim();
      if (canSelectPersona(testMode) && persona.trim() !== '') body.as = persona.trim();
      const res = await invokeFunction(csrfToken, body);
      setResultText(
        formatInvokeResult({
          ok: true,
          output: res.output,
          correlationId: res.correlationId,
        }),
      );
      logs.reload();
    } catch (err) {
      const pe = err instanceof ApiError ? err : null;
      setResultText(
        formatInvokeResult({
          ok: false,
          error: {
            code: pe?.code ?? 'INTERNAL',
            message: pe?.message ?? (err as Error).message,
          },
        }),
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <VStack gap={4}>
      <HStack gap={2} align="center" justify="between">
        <Heading level={1}>{fn?.contractId ?? contractId}</Heading>
        <Button label="Back" variant="secondary" onClick={onBack} />
      </HStack>
      {detail.error ? <ErrorBanner error={detail.error} /> : null}
      {!fn && !detail.error ? (
        <HStack gap={2} align="center">
          <Spinner size="sm" />
          <Text>Loading…</Text>
        </HStack>
      ) : null}
      {fn ? (
        <>
          <Card padding={4}>
            <VStack gap={2}>
              <HStack gap={2} align="center">
                <Text weight="bold">
                  {fn.appId}@{fn.appVersion}
                </Text>
                <Badge label={fn.idempotent ? 'idempotent' : 'not idempotent'} />
                {fn.effects.map((e) => (
                  <Badge key={e} label={e} />
                ))}
              </HStack>
              <Text color="secondary">
                Deadline {fn.deadlineMs}ms (max {fn.maxDeadlineMs}ms) · version {fn.version}
              </Text>
              <Text>Input: {formatSchemaSummary(fn.inputSchema)}</Text>
              <Text>Output: {formatSchemaSummary(fn.outputSchema)}</Text>
            </VStack>
          </Card>
          <Card padding={4}>
            <VStack gap={2}>
              <Text weight="bold">Declared grants</Text>
              {fn.declaredGrants.length === 0 ? (
                <Text color="secondary">None.</Text>
              ) : (
                <List density="compact">
                  {fn.declaredGrants.map((g) => (
                    <ListItem
                      key={`${g.resource}:${g.operations.join('+')}`}
                      label={g.resource}
                      description={g.operations.join(', ')}
                    />
                  ))}
                </List>
              )}
            </VStack>
          </Card>
          <Card padding={4}>
            <VStack gap={3}>
              <Text weight="bold">Schemas</Text>
              <pre className="log-view" aria-label="Input JSON schema">
                {JSON.stringify(fn.inputSchemaFull, null, 2)}
              </pre>
              <pre className="log-view" aria-label="Output JSON schema">
                {JSON.stringify(fn.outputSchemaFull, null, 2)}
              </pre>
            </VStack>
          </Card>
          <Card padding={4}>
            <VStack gap={3}>
              <Text weight="bold">Test invocation</Text>
              <Text color="secondary">
                Calls POST /api/functions/invoke with your session cookie and CSRF token.
                {canSelectPersona(testMode)
                  ? ' Test mode: you may select an authorized persona.'
                  : ' Persona selection is unavailable outside test mode.'}
              </Text>
              <TextArea label="Input JSON" value={inputText} onChange={setInputText} rows={8} />
              <TextInput
                label="Idempotency key (optional)"
                value={idemKey}
                onChange={setIdemKey}
                isOptional
              />
              {canSelectPersona(testMode) ? (
                <TextInput
                  label="Persona user id (--as)"
                  value={persona}
                  onChange={setPersona}
                  {...(users.data && users.data.users.length > 0
                    ? {
                        description: `Known users: ${users.data.users.map((u) => u.id).join(', ')}`,
                      }
                    : {})}
                  isOptional
                />
              ) : null}
              <HStack gap={2}>
                <Button label={busy ? 'Invoking…' : 'Invoke'} onClick={() => void runInvoke()} />
              </HStack>
              {resultText ? (
                <pre className="log-view" aria-label="Invocation result">
                  {resultText}
                </pre>
              ) : null}
            </VStack>
          </Card>
          <Card padding={4}>
            <VStack gap={2}>
              <HStack gap={2} align="center" justify="between">
                <Text weight="bold">Recent logs</Text>
                <Button label="Refresh" variant="secondary" onClick={logs.reload} />
              </HStack>
              {logs.error ? <ErrorBanner error={logs.error} /> : null}
              {(logs.data?.logs ?? []).length === 0 ? (
                <Text color="secondary">No recent logs for this function.</Text>
              ) : (
                <List density="compact">
                  {(logs.data?.logs as FunctionLogEntryView[]).map((l, i) => (
                    <ListItem
                      key={`${l.at}:${l.message}:${i}`}
                      label={`[${l.level}] ${l.message}`}
                      description={[l.correlationId, l.at].filter(Boolean).join(' · ')}
                    />
                  ))}
                </List>
              )}
            </VStack>
          </Card>
        </>
      ) : null}
    </VStack>
  );
}

export function FunctionsView({ csrfToken }: { csrfToken: string }) {
  const inventory = useAsync(getFunctions, []);
  const [selected, setSelected] = useState<string | null>(null);
  const functions: FunctionCatalogItemView[] = inventory.data?.functions ?? [];
  const testMode = inventory.data?.testMode ?? false;
  const activeReleaseId = inventory.data?.activeReleaseId ?? null;

  const rows = useMemo(
    () =>
      functions.map((f) => ({
        id: f.contractId,
        label: `${f.contractId}@${f.version}`,
        description: `${f.appId} · ${f.effects.join(', ') || 'no effects'} · ${
          f.idempotent ? 'idempotent' : 'not idempotent'
        }`,
      })),
    [functions],
  );

  if (inventory.error instanceof ApiError && inventory.error.status === 403) {
    return (
      <EmptyState
        title="Functions unavailable"
        description="You do not have permission to browse workspace functions. An owner or developer can grant workspace/functions:read."
      />
    );
  }

  if (selected) {
    return (
      <FunctionDetail
        contractId={selected}
        csrfToken={csrfToken}
        testMode={testMode}
        onBack={() => setSelected(null)}
      />
    );
  }

  return (
    <VStack gap={4}>
      <HStack gap={2} align="center" justify="between">
        <Heading level={1}>Functions</Heading>
        <Button label="Refresh" onClick={inventory.reload} />
      </HStack>
      {inventory.error ? <ErrorBanner error={inventory.error} /> : null}
      <Text color="secondary">
        Active release {activeReleaseId ?? '(none)'} · catalog from the pinned release only.
      </Text>
      {!inventory.data && !inventory.error ? (
        <HStack gap={2} align="center">
          <Spinner size="sm" />
          <Text>Loading…</Text>
        </HStack>
      ) : null}
      {inventory.data && rows.length === 0 ? (
        <EmptyState
          title="No functions in the active release"
          description="Install and activate an app that provides functions, then refresh."
        />
      ) : null}
      {rows.length > 0 ? (
        <Card padding={2}>
          <List density="compact">
            {rows.map((r) => (
              <ListItem
                key={r.id}
                label={r.label}
                description={r.description}
                onClick={() => setSelected(r.id)}
              />
            ))}
          </List>
        </Card>
      ) : null}
    </VStack>
  );
}
