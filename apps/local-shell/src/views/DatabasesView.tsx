import { useMemo, useState } from 'react';
import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { Heading } from '@astryxdesign/core/Heading';
import { HStack } from '@astryxdesign/core/HStack';
import { List, ListItem } from '@astryxdesign/core/List';
import { Spinner } from '@astryxdesign/core/Spinner';
import { Table } from '@astryxdesign/core/Table';
import { Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import {
  getDatabases,
  getSchemaVersion,
  type DatabaseDeployment,
  type DatabaseInventoryItem,
  type SchemaTable,
} from '../api';
import { formatBytes, formatDateTime } from '../format';
import { useAsync } from '../use-async';
import { RecordBrowser } from './RecordBrowser';

export interface DatabasesViewProps {
  csrfToken: string;
}

type Selection =
  | { step: 'inventory' }
  | { step: 'database'; database: DatabaseInventoryItem }
  | {
      step: 'tables';
      database: DatabaseInventoryItem;
      deployment: DatabaseDeployment;
      tables: SchemaTable[];
    }
  | {
      step: 'records';
      database: DatabaseInventoryItem;
      deployment: DatabaseDeployment;
      tables: SchemaTable[];
      table: SchemaTable;
    };

function ErrorBanner({ error }: { error: Error }) {
  return <Banner status="error" title="Something went wrong" description={error.message} />;
}

export function DatabasesView({ csrfToken }: DatabasesViewProps) {
  const inventory = useAsync(getDatabases, []);
  const [selection, setSelection] = useState<Selection>({ step: 'inventory' });
  const [schemaError, setSchemaError] = useState<Error | undefined>();
  const [schemaLoading, setSchemaLoading] = useState(false);

  const byAlias = useMemo(() => {
    const map = new Map<string, DatabaseInventoryItem>();
    for (const db of inventory.data?.databases ?? []) map.set(db.alias, db);
    return map;
  }, [inventory.data]);

  const rows = useMemo(
    () =>
      (inventory.data?.databases ?? []).map((db) => ({
        alias: db.alias,
        status: db.status,
        size: formatBytes(db.sizeBytes),
        createdAt: formatDateTime(db.createdAt),
        deployed: db.deployments
          .map((d) => `${d.schemaId}@${d.version} (gen ${d.generation})`)
          .join(', '),
      })),
    [inventory.data],
  );

  const openDeployment = async (
    database: DatabaseInventoryItem,
    deployment: DatabaseDeployment,
  ) => {
    setSchemaLoading(true);
    setSchemaError(undefined);
    try {
      const { schema } = await getSchemaVersion(deployment.schemaId, deployment.version);
      setSelection({
        step: 'tables',
        database,
        deployment,
        tables: schema.definition.tables,
      });
    } catch (error) {
      setSchemaError(error instanceof Error ? error : new Error(String(error)));
    } finally {
      setSchemaLoading(false);
    }
  };

  if (selection.step === 'records') {
    return (
      <RecordBrowser
        csrfToken={csrfToken}
        database={selection.database.alias}
        schemaId={selection.deployment.schemaId}
        table={selection.table}
        onBack={() =>
          setSelection({
            step: 'tables',
            database: selection.database,
            deployment: selection.deployment,
            tables: selection.tables,
          })
        }
      />
    );
  }

  return (
    <VStack gap={4}>
      <HStack gap={2} align="center" justify="between">
        <Heading level={1}>Databases</Heading>
        <Button label="Refresh" variant="secondary" onClick={inventory.reload} />
      </HStack>

      <Text color="secondary">
        Logical database inventory. Record contents are only available through the authorized
        gateway.
      </Text>

      {inventory.error ? <ErrorBanner error={inventory.error} /> : null}
      {schemaError ? <ErrorBanner error={schemaError} /> : null}

      {inventory.loading && !inventory.data ? (
        <HStack gap={2} align="center">
          <Spinner size="sm" />
          <Text>Loading databases…</Text>
        </HStack>
      ) : null}

      {!inventory.loading && (inventory.data?.databases.length ?? 0) === 0 ? (
        <EmptyState
          title="No databases"
          description="Create a logical database with the workspace CLI to see it here."
        />
      ) : null}

      {rows.length > 0 && selection.step === 'inventory' ? (
        <div className="data-table-wrap">
          <Table
            data={rows}
            idKey="alias"
            density="compact"
            dividers="rows"
            hasHover
            textOverflow="truncate"
            columns={[
              {
                key: 'alias',
                header: 'Alias',
                renderCell: (row) => (
                  <Button
                    label={String(row.alias)}
                    variant="ghost"
                    onClick={() => {
                      const database = byAlias.get(String(row.alias));
                      if (database) setSelection({ step: 'database', database });
                    }}
                  />
                ),
              },
              {
                key: 'status',
                header: 'Status',
                renderCell: (row) => (
                  <Badge
                    label={String(row.status)}
                    variant={row.status === 'active' ? 'success' : 'neutral'}
                  />
                ),
              },
              { key: 'size', header: 'Size' },
              { key: 'createdAt', header: 'Created' },
              { key: 'deployed', header: 'Deployed schemas' },
            ]}
          />
        </div>
      ) : null}

      {selection.step === 'database' || selection.step === 'tables' ? (
        <Card padding={4}>
          <VStack gap={3}>
            <HStack gap={2} align="center" justify="between">
              <VStack gap={1}>
                <Heading level={2}>{selection.database.alias}</Heading>
                <HStack gap={2} align="center">
                  <Badge
                    label={selection.database.status}
                    variant={selection.database.status === 'active' ? 'success' : 'neutral'}
                  />
                  <Text color="secondary">
                    {formatBytes(selection.database.sizeBytes)} · created{' '}
                    {formatDateTime(selection.database.createdAt)}
                  </Text>
                </HStack>
              </VStack>
              <Button
                label="All databases"
                variant="secondary"
                onClick={() => setSelection({ step: 'inventory' })}
              />
            </HStack>

            <Text weight="bold">Deployments</Text>
            {selection.database.deployments.length === 0 ? (
              <Text color="secondary">No schemas deployed to this database.</Text>
            ) : (
              <List density="compact">
                {selection.database.deployments.map((dep) => {
                  const selected =
                    selection.step === 'tables' && selection.deployment.id === dep.id;
                  return (
                    <ListItem
                      key={dep.id}
                      label={`${dep.schemaId}@${dep.version}`}
                      description={`Generation ${dep.generation} · deployed ${formatDateTime(dep.deployedAt)}`}
                      endContent={selected ? <Badge label="selected" variant="info" /> : undefined}
                      onClick={() => void openDeployment(selection.database, dep)}
                    />
                  );
                })}
              </List>
            )}

            {schemaLoading ? (
              <HStack gap={2} align="center">
                <Spinner size="sm" />
                <Text>Loading schema tables…</Text>
              </HStack>
            ) : null}

            {selection.step === 'tables' ? (
              <VStack gap={2}>
                <Text weight="bold">Tables in {selection.deployment.schemaId}</Text>
                {selection.tables.length === 0 ? (
                  <Text color="secondary">This schema version has no tables.</Text>
                ) : (
                  <List density="compact">
                    {selection.tables.map((table) => (
                      <ListItem
                        key={table.id}
                        label={table.name}
                        description={`${table.id} · ${table.fields.length} fields`}
                        onClick={() =>
                          setSelection({
                            step: 'records',
                            database: selection.database,
                            deployment: selection.deployment,
                            tables: selection.tables,
                            table,
                          })
                        }
                      />
                    ))}
                  </List>
                )}
              </VStack>
            ) : null}
          </VStack>
        </Card>
      ) : null}
    </VStack>
  );
}
