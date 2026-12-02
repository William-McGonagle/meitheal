import { useCallback, useEffect, useMemo, useState } from 'react';
import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { Heading } from '@astryxdesign/core/Heading';
import { HStack } from '@astryxdesign/core/HStack';
import { InfoTip } from '@astryxdesign/core/InfoTip';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { Selector } from '@astryxdesign/core/Selector';
import { Spinner } from '@astryxdesign/core/Spinner';
import { Table } from '@astryxdesign/core/Table';
import { Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import { ApiError, queryData, type QueryRow, type SchemaField, type SchemaTable } from '../api';
import { formatCellValue, NULL_LABEL } from '../format';
import {
  buildCountQuery,
  buildPageQuery,
  canLoadMore,
  isSortableFieldType,
  MAX_PAGES,
  MAX_ROWS,
  PAGE_SIZE,
  type SortDirection,
} from '../records-query';

export interface RecordBrowserProps {
  csrfToken: string;
  database: string;
  schemaId: string;
  table: SchemaTable;
  onBack: () => void;
}

type LoadState =
  | { status: 'loading' }
  | { status: 'denied' }
  | { status: 'error'; error: Error }
  | {
      status: 'ready';
      rows: QueryRow[];
      nextCursor: string | undefined;
      pagesLoaded: number;
      totalCount: number | undefined;
    };

function CellText({ value }: { value: unknown }) {
  const text = formatCellValue(value);
  const isNull = value === null || value === undefined;
  return (
    <Text
      color={isNull ? 'secondary' : 'primary'}
      maxLines={1}
      hasTruncateTooltip
      className={isNull ? 'cell-null' : 'cell-text'}
    >
      {text === NULL_LABEL && isNull ? NULL_LABEL : text}
    </Text>
  );
}

export function RecordBrowser({
  csrfToken,
  database,
  schemaId,
  table,
  onBack,
}: RecordBrowserProps) {
  const sortableFields = useMemo(
    () => table.fields.filter((f) => isSortableFieldType(f.type.kind)),
    [table.fields],
  );
  const [sortField, setSortField] = useState<string | undefined>(() => sortableFields[0]?.id);
  const [sortDir, setSortDir] = useState<SortDirection>('asc');
  const [state, setState] = useState<LoadState>({ status: 'loading' });
  const [loadingMore, setLoadingMore] = useState(false);

  const orderBy = useMemo(() => {
    if (sortField === undefined) return undefined;
    if (!sortableFields.some((f) => f.id === sortField)) return undefined;
    return { field: sortField, direction: sortDir };
  }, [sortField, sortDir, sortableFields]);

  const loadInitial = useCallback(async () => {
    setState({ status: 'loading' });
    try {
      const pageQuery = buildPageQuery({
        table: table.id,
        limit: PAGE_SIZE,
        ...(orderBy !== undefined ? { orderBy } : {}),
      });
      const [pageRes, countRes] = await Promise.all([
        queryData(csrfToken, { database, schemaId, query: pageQuery }),
        queryData(csrfToken, { database, schemaId, query: buildCountQuery(table.id) }),
      ]);
      if (pageRes.result.kind !== 'rows') {
        throw new Error('Unexpected query result for findMany');
      }
      const totalCount = countRes.result.kind === 'count' ? countRes.result.count : undefined;
      setState({
        status: 'ready',
        rows: pageRes.result.rows,
        nextCursor: pageRes.result.nextCursor,
        pagesLoaded: 1,
        totalCount,
      });
    } catch (error) {
      if (error instanceof ApiError && error.code === 'PERMISSION_DENIED') {
        setState({ status: 'denied' });
        return;
      }
      setState({
        status: 'error',
        error: error instanceof Error ? error : new Error(String(error)),
      });
    }
  }, [csrfToken, database, schemaId, table.id, orderBy]);

  useEffect(() => {
    void loadInitial();
  }, [loadInitial]);

  const loadMore = async () => {
    if (state.status !== 'ready' || loadingMore) return;
    if (
      !canLoadMore({
        pagesLoaded: state.pagesLoaded,
        rowsLoaded: state.rows.length,
        nextCursor: state.nextCursor,
      })
    ) {
      return;
    }
    const cursor = state.nextCursor;
    if (cursor === undefined) return;
    setLoadingMore(true);
    try {
      const pageQuery = buildPageQuery({
        table: table.id,
        limit: PAGE_SIZE,
        cursor,
        ...(orderBy !== undefined ? { orderBy } : {}),
      });
      const pageRes = await queryData(csrfToken, { database, schemaId, query: pageQuery });
      if (pageRes.result.kind !== 'rows') {
        throw new Error('Unexpected query result for findMany');
      }
      setState({
        status: 'ready',
        rows: [...state.rows, ...pageRes.result.rows].slice(0, MAX_ROWS),
        nextCursor: pageRes.result.nextCursor,
        pagesLoaded: state.pagesLoaded + 1,
        totalCount: state.totalCount,
      });
    } catch (error) {
      if (error instanceof ApiError && error.code === 'PERMISSION_DENIED') {
        setState({ status: 'denied' });
      } else {
        setState({
          status: 'error',
          error: error instanceof Error ? error : new Error(String(error)),
        });
      }
    } finally {
      setLoadingMore(false);
    }
  };

  const columns = useMemo(
    () =>
      table.fields.map((field: SchemaField) => ({
        key: field.id,
        header: (
          <HStack gap={1} align="center">
            <Text weight="bold">{field.name}</Text>
            <InfoTip content={`Stable field id: ${field.id}`} label={`About ${field.name}`} />
          </HStack>
        ),
        renderCell: (row: QueryRow) => <CellText value={row[field.id]} />,
      })),
    [table.fields],
  );

  const tableData = useMemo(() => {
    if (state.status !== 'ready') return [];
    return state.rows.map((row, index) => ({
      ...row,
      __rowKey: `${index}:${String(row._platform_rev ?? '')}`,
    }));
  }, [state]);

  const moreAvailable =
    state.status === 'ready' &&
    canLoadMore({
      pagesLoaded: state.pagesLoaded,
      rowsLoaded: state.rows.length,
      nextCursor: state.nextCursor,
    });

  return (
    <VStack gap={4}>
      <HStack gap={2} align="center" justify="between">
        <VStack gap={1}>
          <Heading level={2}>{table.name}</Heading>
          <Text color="secondary" type="supporting">
            Table id {table.id} · database {database} · schema {schemaId}
          </Text>
        </VStack>
        <HStack gap={2}>
          <Button label="Back" variant="secondary" onClick={onBack} />
          <Button label="Refresh" variant="secondary" onClick={() => void loadInitial()} />
        </HStack>
      </HStack>

      <Banner
        status="info"
        title="Read-only record browser"
        description="Rows are read through the policy-enforced data gateway. Writes are not available here."
      />

      <Card padding={4}>
        <HStack gap={3} align="end" wrap="wrap">
          <Selector
            label="Sort by"
            width={220}
            options={sortableFields.map((f) => ({ value: f.id, label: f.name }))}
            value={sortField ?? ''}
            onChange={(value) => setSortField(value.length > 0 ? value : undefined)}
            isDisabled={sortableFields.length === 0}
            placeholder="No sortable columns"
          />
          <SegmentedControl
            label="Sort direction"
            value={sortDir}
            onChange={(value) => setSortDir(value as SortDirection)}
            isDisabled={sortableFields.length === 0}
          >
            <SegmentedControlItem value="asc" label="Asc" />
            <SegmentedControlItem value="desc" label="Desc" />
          </SegmentedControl>
          {state.status === 'ready' && state.totalCount !== undefined ? (
            <Badge label={`${state.totalCount} rows`} variant="neutral" />
          ) : null}
          {state.status === 'ready' ? (
            <Text color="secondary" type="supporting">
              Showing {state.rows.length}
              {state.totalCount !== undefined ? ` of ${state.totalCount}` : ''} (max {MAX_ROWS} /{' '}
              {MAX_PAGES} pages)
            </Text>
          ) : null}
        </HStack>
      </Card>

      {state.status === 'loading' ? (
        <HStack gap={2} align="center">
          <Spinner size="sm" />
          <Text>Loading rows…</Text>
        </HStack>
      ) : null}

      {state.status === 'denied' ? (
        <EmptyState
          title="You don't have access to this table"
          description="Your role is not granted read access for this table. Ask a workspace owner to update policy grants."
        />
      ) : null}

      {state.status === 'error' ? (
        <Banner status="error" title="Could not load rows" description={state.error.message} />
      ) : null}

      {state.status === 'ready' && state.rows.length === 0 ? (
        <EmptyState title="No rows" description="This table has no records visible to you." />
      ) : null}

      {state.status === 'ready' && state.rows.length > 0 ? (
        <div className="data-table-wrap">
          <Table
            data={tableData}
            idKey="__rowKey"
            columns={columns}
            density="compact"
            dividers="rows"
            textOverflow="truncate"
            hasHover
          />
        </div>
      ) : null}

      {moreAvailable ? (
        <HStack gap={2}>
          <Button
            label={loadingMore ? 'Loading…' : 'Load more'}
            onClick={() => void loadMore()}
            isDisabled={loadingMore}
          />
        </HStack>
      ) : null}
    </VStack>
  );
}
