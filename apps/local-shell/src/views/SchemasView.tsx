import { useEffect, useMemo, useState } from 'react';
import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { Heading } from '@astryxdesign/core/Heading';
import { HStack } from '@astryxdesign/core/HStack';
import { List, ListItem } from '@astryxdesign/core/List';
import { Selector } from '@astryxdesign/core/Selector';
import { Spinner } from '@astryxdesign/core/Spinner';
import { Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import {
  getDatabases,
  getSchemaDiff,
  getSchemas,
  getSchemaVersion,
  type SchemaCatalogItem,
  type SchemaChange,
  type SchemaDiffResult,
  type SchemaVersionDetail,
} from '../api';
import { formatDateTime } from '../format';
import {
  classificationBadgeVariant,
  classificationLabel,
  deriveBindings,
  formatDefault,
  formatFieldType,
  formatReference,
  groupDiffChanges,
  summarizeCheck,
} from '../schema-model';
import { useAsync } from '../use-async';

function ErrorBanner({ error }: { error: Error }) {
  return <Banner status="error" title="Something went wrong" description={error.message} />;
}

function ChangeGroup({
  title,
  variant,
  changes,
}: {
  title: string;
  variant: 'success' | 'warning' | 'error';
  changes: SchemaChange[];
}) {
  if (changes.length === 0) return null;
  return (
    <VStack gap={2}>
      <HStack gap={2} align="center">
        <Badge label={title} variant={variant} />
        <Text color="secondary">{changes.length}</Text>
      </HStack>
      <List density="compact">
        {changes.map((change) => (
          <ListItem
            key={`${change.code}:${change.path}:${change.preview}`}
            label={change.preview}
            description={`${change.code} · ${change.path}`}
            endContent={
              <Badge label={classificationLabel(change.classification)} variant={variant} />
            }
          />
        ))}
      </List>
    </VStack>
  );
}

function VersionDetail({ schema }: { schema: SchemaVersionDetail }) {
  return (
    <VStack gap={3}>
      <VStack gap={1}>
        <Text weight="bold">
          {schema.schemaId}@{schema.version}
        </Text>
        <Text color="secondary" type="supporting">
          Digest {schema.digest} · published {formatDateTime(schema.createdAt)}
        </Text>
        {schema.dependencies.length > 0 ? (
          <Text color="secondary" type="supporting">
            Depends on {schema.dependencies.map((d) => `${d.schemaId}@${d.version}`).join(', ')}
          </Text>
        ) : null}
      </VStack>

      {schema.definition.tables.map((table) => (
        <Card key={table.id} padding={4}>
          <VStack gap={3}>
            <VStack gap={1}>
              <Text weight="bold">{table.name}</Text>
              <Text color="secondary" type="supporting">
                {table.id} · primary key [{table.primaryKey.join(', ')}]
              </Text>
            </VStack>

            <VStack gap={2}>
              <Text weight="bold">Fields</Text>
              <List density="compact">
                {table.fields.map((field) => (
                  <ListItem
                    key={field.id}
                    label={field.name}
                    description={[
                      field.id,
                      formatFieldType(field.type),
                      field.nullable ? 'nullable' : 'required',
                      field.unique ? 'unique' : undefined,
                      `default ${formatDefault(field.default)}`,
                      `ref ${formatReference(field.references)}`,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  />
                ))}
              </List>
            </VStack>

            {table.indexes.length > 0 ? (
              <VStack gap={2}>
                <Text weight="bold">Indexes</Text>
                <List density="compact">
                  {table.indexes.map((index) => (
                    <ListItem
                      key={index.id}
                      label={index.name}
                      description={`${index.id} · [${index.fieldIds.join(', ')}]${index.unique ? ' · unique' : ''}`}
                    />
                  ))}
                </List>
              </VStack>
            ) : null}

            {table.checks.length > 0 ? (
              <VStack gap={2}>
                <Text weight="bold">Checks</Text>
                <List density="compact">
                  {table.checks.map((check) => (
                    <ListItem
                      key={check.id}
                      label={check.name}
                      description={`${check.id} · ${summarizeCheck(check.constraint)}`}
                    />
                  ))}
                </List>
              </VStack>
            ) : null}
          </VStack>
        </Card>
      ))}
    </VStack>
  );
}

export function SchemasView() {
  const catalog = useAsync(getSchemas, []);
  const databases = useAsync(getDatabases, []);
  const [selectedId, setSelectedId] = useState<string | undefined>();
  const [detailVersion, setDetailVersion] = useState<string | undefined>();
  const [detail, setDetail] = useState<SchemaVersionDetail | undefined>();
  const [detailError, setDetailError] = useState<Error | undefined>();
  const [detailLoading, setDetailLoading] = useState(false);

  const [diffFrom, setDiffFrom] = useState<string | undefined>();
  const [diffTo, setDiffTo] = useState<string | undefined>();
  const [diff, setDiff] = useState<SchemaDiffResult | undefined>();
  const [diffError, setDiffError] = useState<Error | undefined>();
  const [diffLoading, setDiffLoading] = useState(false);

  const selected: SchemaCatalogItem | undefined = useMemo(() => {
    const schemas = catalog.data?.schemas ?? [];
    if (selectedId !== undefined) {
      return schemas.find((s) => s.schemaId === selectedId);
    }
    return schemas[0];
  }, [catalog.data, selectedId]);

  useEffect(() => {
    if (selected === undefined) {
      setDetailVersion(undefined);
      setDiffFrom(undefined);
      setDiffTo(undefined);
      return;
    }
    const latest = selected.versions[selected.versions.length - 1]?.version;
    const first = selected.versions[0]?.version;
    setDetailVersion(latest);
    setDiffFrom(first);
    setDiffTo(latest);
  }, [selected?.schemaId]);

  useEffect(() => {
    if (selected === undefined || detailVersion === undefined) {
      setDetail(undefined);
      return;
    }
    let cancelled = false;
    setDetailLoading(true);
    setDetailError(undefined);
    getSchemaVersion(selected.schemaId, detailVersion).then(
      (res) => {
        if (!cancelled) {
          setDetail(res.schema);
          setDetailLoading(false);
        }
      },
      (error: Error) => {
        if (!cancelled) {
          setDetailError(error);
          setDetail(undefined);
          setDetailLoading(false);
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [selected?.schemaId, detailVersion]);

  useEffect(() => {
    if (selected === undefined || diffFrom === undefined || diffTo === undefined) {
      setDiff(undefined);
      return;
    }
    if (diffFrom === diffTo) {
      setDiff({ suggestedBump: 'none', changes: [] });
      setDiffError(undefined);
      return;
    }
    let cancelled = false;
    setDiffLoading(true);
    setDiffError(undefined);
    getSchemaDiff(selected.schemaId, diffFrom, diffTo).then(
      (res) => {
        if (!cancelled) {
          setDiff(res.diff);
          setDiffLoading(false);
        }
      },
      (error: Error) => {
        if (!cancelled) {
          setDiffError(error);
          setDiff(undefined);
          setDiffLoading(false);
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [selected?.schemaId, diffFrom, diffTo]);

  const bindings = useMemo(() => {
    if (selected === undefined) return [];
    return deriveBindings(databases.data?.databases ?? [], selected.schemaId);
  }, [databases.data, selected]);

  const grouped = useMemo(() => groupDiffChanges(diff?.changes ?? []), [diff]);

  const versionOptions = (selected?.versions ?? []).map((v) => ({
    value: v.version,
    label: v.version,
    description: v.digest,
  }));

  return (
    <VStack gap={4}>
      <HStack gap={2} align="center" justify="between">
        <Heading level={1}>Schemas</Heading>
        <Button
          label="Refresh"
          variant="secondary"
          onClick={() => {
            catalog.reload();
            databases.reload();
          }}
        />
      </HStack>

      <Banner
        status="info"
        title="Owner schema approval"
        description="Schema changes proposed by app install/upgrade require explicit owner approval via the CLI (--yes-schemas or --approve-all-proposed-schemas), independent of grant approval. Catalog, field details, version history and database bindings are below."
      />

      {catalog.error ? <ErrorBanner error={catalog.error} /> : null}
      {databases.error ? <ErrorBanner error={databases.error} /> : null}

      {catalog.loading && !catalog.data ? (
        <HStack gap={2} align="center">
          <Spinner size="sm" />
          <Text>Loading schemas…</Text>
        </HStack>
      ) : null}

      {!catalog.loading && (catalog.data?.schemas.length ?? 0) === 0 ? (
        <EmptyState
          title="No published schemas"
          description="Publish a schema with the workspace CLI to populate this catalog."
        />
      ) : null}

      {(catalog.data?.schemas.length ?? 0) > 0 ? (
        <HStack gap={4} align="start" wrap="wrap">
          <Card padding={4} className="schemas-catalog">
            <VStack gap={2}>
              <Text weight="bold">Catalog</Text>
              <List density="compact">
                {(catalog.data?.schemas ?? []).map((schema) => (
                  <ListItem
                    key={schema.schemaId}
                    label={schema.schemaId}
                    description={`${schema.versions.length} version${schema.versions.length === 1 ? '' : 's'}`}
                    endContent={
                      selected?.schemaId === schema.schemaId ? (
                        <Badge label="selected" variant="info" />
                      ) : undefined
                    }
                    onClick={() => setSelectedId(schema.schemaId)}
                  />
                ))}
              </List>
            </VStack>
          </Card>

          {selected ? (
            <VStack gap={4} className="schemas-detail">
              <Card padding={4}>
                <VStack gap={3}>
                  <Text weight="bold">Version history</Text>
                  <List density="compact">
                    {selected.versions.map((v) => (
                      <ListItem
                        key={v.version}
                        label={v.version}
                        description={`${v.digest} · ${formatDateTime(v.createdAt)}`}
                        endContent={
                          detailVersion === v.version ? (
                            <Badge label="viewing" variant="info" />
                          ) : undefined
                        }
                        onClick={() => setDetailVersion(v.version)}
                      />
                    ))}
                  </List>
                </VStack>
              </Card>

              <Card padding={4}>
                <VStack gap={3}>
                  <Text weight="bold">Bindings</Text>
                  {databases.loading && !databases.data ? (
                    <HStack gap={2} align="center">
                      <Spinner size="sm" />
                      <Text>Loading database bindings…</Text>
                    </HStack>
                  ) : null}
                  {bindings.length === 0 ? (
                    <Text color="secondary">No databases currently run this schema.</Text>
                  ) : (
                    <List density="compact">
                      {bindings.map((b) => (
                        <ListItem
                          key={b.deploymentId}
                          label={`${b.database} → ${b.version}`}
                          description={`Generation ${b.generation} · deployed ${formatDateTime(b.deployedAt)}`}
                        />
                      ))}
                    </List>
                  )}
                </VStack>
              </Card>

              <Card padding={4}>
                <VStack gap={3}>
                  <HStack gap={2} align="center" justify="between" wrap="wrap">
                    <Text weight="bold">Version detail</Text>
                    <Selector
                      label="Version"
                      isLabelHidden
                      width={180}
                      options={versionOptions}
                      value={detailVersion ?? ''}
                      onChange={(value) => setDetailVersion(value.length > 0 ? value : undefined)}
                    />
                  </HStack>
                  {detailLoading ? (
                    <HStack gap={2} align="center">
                      <Spinner size="sm" />
                      <Text>Loading definition…</Text>
                    </HStack>
                  ) : null}
                  {detailError ? <ErrorBanner error={detailError} /> : null}
                  {detail && !detailLoading ? <VersionDetail schema={detail} /> : null}
                </VStack>
              </Card>

              <Card padding={4}>
                <VStack gap={3}>
                  <Text weight="bold">Compare versions</Text>
                  <HStack gap={3} align="end" wrap="wrap">
                    <Selector
                      label="From"
                      width={160}
                      options={versionOptions}
                      value={diffFrom ?? ''}
                      onChange={(value) => setDiffFrom(value.length > 0 ? value : undefined)}
                    />
                    <Selector
                      label="To"
                      width={160}
                      options={versionOptions}
                      value={diffTo ?? ''}
                      onChange={(value) => setDiffTo(value.length > 0 ? value : undefined)}
                    />
                    {diff ? (
                      <Badge label={`suggested bump: ${diff.suggestedBump}`} variant="neutral" />
                    ) : null}
                  </HStack>
                  {diffLoading ? (
                    <HStack gap={2} align="center">
                      <Spinner size="sm" />
                      <Text>Computing diff…</Text>
                    </HStack>
                  ) : null}
                  {diffError ? <ErrorBanner error={diffError} /> : null}
                  {diff && !diffLoading ? (
                    diff.changes.length === 0 ? (
                      <Text color="secondary">No changes between these versions.</Text>
                    ) : (
                      <VStack gap={4}>
                        <ChangeGroup
                          title="Safe"
                          variant={classificationBadgeVariant('safe')}
                          changes={grouped.safe}
                        />
                        <ChangeGroup
                          title="Needs mapping"
                          variant={classificationBadgeVariant('needs-mapping')}
                          changes={grouped.needsMapping}
                        />
                        <ChangeGroup
                          title="Breaking"
                          variant={classificationBadgeVariant('breaking')}
                          changes={grouped.breaking}
                        />
                      </VStack>
                    )
                  ) : null}
                </VStack>
              </Card>
            </VStack>
          ) : null}
        </HStack>
      ) : null}
    </VStack>
  );
}
