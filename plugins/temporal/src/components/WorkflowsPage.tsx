/*
 * Copyright 2026 The Backstage Temporal plugin authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useMemo, useState } from 'react';
import {
  Content,
  Header,
  Link,
  Page,
  Select,
} from '@backstage/core-components';
import { Button, Grid, TextField } from '@material-ui/core';
import {
  Cell,
  CellText,
  type ColumnConfig,
  type SortState,
} from '@backstage/ui';
import type {
  ClusterSummary,
  RunStatus,
  TemporalWorkflowSummary,
  WorkflowListResponse,
} from '@acarmisc/backstage-plugin-temporal-common';
import { useTemporalApi } from '../api';
import { useLoad } from '../hooks';
import { formatDuration } from './format';
import { OwnerText, ownerOf, useStreamOwners } from './owners';
import { RunStatusBadge } from './StatusBadge';
import { schedulesLink, useUrlParams, withQuery, workflowLink } from './links';
import { FilterBar } from './shared/FilterBar';
import { DataTable } from './shared/DataTable';

const STATUSES: RunStatus[] = [
  'RUNNING',
  'COMPLETED',
  'FAILED',
  'CANCELED',
  'TERMINATED',
  'TIMED_OUT',
];
const RANGE_KEYS = ['any', '24h', '7d', '30d', 'custom'] as const;
type Range = (typeof RANGE_KEYS)[number];
const RANGE_LABELS: Record<Range, string> = {
  any: 'Any',
  '24h': 'Last 24 hours',
  '7d': 'Last 7 days',
  '30d': 'Last 30 days',
  custom: 'Custom',
};
const RANGE_MS: Partial<Record<Range, number>> = {
  '24h': 864e5,
  '7d': 7 * 864e5,
  '30d': 30 * 864e5,
};
const PAGE_SIZES = [10, 25, 50, 100];

/** Everything the page shows that a link can carry. Mirrored in the URL. */
interface View {
  cluster?: string;
  namespace?: string;
  status: RunStatus[];
  workflowType: string;
  range: Range;
  customStart: string;
  pageSize: number;
}

function readView(params: URLSearchParams): View {
  const pageSize = Number(params.get('pageSize'));
  return {
    cluster: params.get('cluster') ?? undefined,
    namespace: params.get('namespace') ?? undefined,
    status: (params.get('status') ?? '')
      .split(',')
      .filter((s): s is RunStatus => (STATUSES as string[]).includes(s)),
    workflowType: params.get('workflowType') ?? '',
    range: RANGE_KEYS.find(r => r === params.get('range')) ?? 'any',
    customStart: params.get('customStart') ?? '',
    pageSize: PAGE_SIZES.includes(pageSize) ? pageSize : 25,
  };
}

/** Lower bound of the start time. Memoised by the caller so a re-render does not refetch. */
function startTimeFor(range: Range, customStart: string): string | undefined {
  if (range === 'custom') {
    const date = new Date(customStart);
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
  }
  const span = RANGE_MS[range];
  return span ? new Date(Date.now() - span).toISOString() : undefined;
}

const opts = (values: string[]) => values.map(v => ({ label: v, value: v }));

type Row = TemporalWorkflowSummary & { id: string };

/** Sortable columns and their keys. Sorting only reorders the loaded page. */
const SORT_KEYS: Record<string, (w: Row) => string | number> = {
  workflowId: w => w.workflowId,
  runId: w => w.runId,
  workflowType: w => w.workflowType,
  taskQueue: w => w.taskQueue,
  status: w => w.status,
  startTime: w => w.startTime,
  duration: w => w.durationSeconds ?? -1,
};

function sortRows(rows: Row[], sort: SortState['descriptor']): Row[] {
  const key = sort ? SORT_KEYS[String(sort.column)] : undefined;
  if (!sort || !key) return rows;
  const dir = sort.direction === 'descending' ? -1 : 1;
  const compare = (x: string | number, y: string | number) =>
    typeof x === 'number' && typeof y === 'number'
      ? x - y
      : String(x).localeCompare(String(y));
  return [...rows].sort((a, b) => dir * compare(key(a), key(b)));
}

/** Workflow browser: filters via FilterBar, a page of executions, token-based paging. */
export function WorkflowsPage() {
  const api = useTemporalApi();
  const initialParams = useUrlParams();
  const [view, setView] = useState(() => readView(initialParams));
  // Stack of page tokens: the last one is the current page, `undefined` the first.
  const [pages, setPages] = useState<(string | undefined)[]>([undefined]);
  const [sortBy, setSortBy] = useState<SortState['descriptor']>(null);
  const owners = useStreamOwners();
  const clusters = useLoad(() => api.get<ClusterSummary[]>('/clusters'), [api]);

  const cluster = view.cluster ?? clusters.data?.[0]?.name;
  const clusterInfo = clusters.data?.find(c => c.name === cluster);
  const namespace = view.namespace ?? clusterInfo?.namespaces[0];
  const statusKey = view.status.join(',');
  const startTime = useMemo(
    () => startTimeFor(view.range, view.customStart),
    [view.range, view.customStart],
  );
  const token = pages[pages.length - 1];

  // Requires cluster and namespace, which come from `/clusters`: asking earlier is a 400.
  const ready = Boolean(cluster && namespace);
  const list = useLoad(
    () =>
      cluster && namespace
        ? api.get<WorkflowListResponse>('/workflows', {
            cluster,
            namespace,
            status: statusKey || undefined,
            workflowType: view.workflowType || undefined,
            startTime,
            pageSize: view.pageSize,
            nextPageToken: token,
          })
        : undefined,
    [
      api,
      cluster,
      namespace,
      statusKey,
      view.workflowType,
      startTime,
      view.pageSize,
      token,
    ],
  );

  // Keeps the URL in step with the filters so the view can be shared.
  useEffect(() => {
    const url = withQuery(window.location.pathname, {
      cluster,
      namespace,
      status: statusKey || undefined,
      workflowType: view.workflowType || undefined,
      range: view.range === 'any' ? undefined : view.range,
      customStart:
        view.range === 'custom' && view.customStart
          ? view.customStart
          : undefined,
      pageSize: String(view.pageSize),
    });
    window.history.replaceState(window.history.state, '', url);
  }, [
    cluster,
    namespace,
    statusKey,
    view.workflowType,
    view.range,
    view.customStart,
    view.pageSize,
  ]);

  // Any filter change starts again from page 1.
  const update = (patch: Partial<View>) => {
    setView(v => ({ ...v, ...patch }));
    setPages([undefined]);
  };

  const failure = clusters.error ?? list.error;
  const pending = !failure && !list.data && (clusters.loading || ready);
  // Suggestions for the type filter: every type seen so far, so narrowing to one
  // type does not make the others disappear from the list.
  const [seenTypes, setSeenTypes] = useState<string[]>([]);
  useEffect(() => {
    const found = (list.data?.workflows ?? []).map(w => w.workflowType);
    if (found.length)
      setSeenTypes(prev =>
        found.every(t => prev.includes(t))
          ? prev
          : [...new Set([...prev, ...found])].sort(),
      );
  }, [list.data]);

  const rows = list.data
    ? sortRows(
        list.data.workflows.map(w => ({
          ...w,
          id: `${w.workflowId}:${w.runId}`,
        })),
        sortBy,
      )
    : undefined;

  const uiBase = clusterInfo?.uiBaseUrl;

  const detailLink = (w: TemporalWorkflowSummary) =>
    workflowLink({
      cluster: cluster!,
      namespace: w.namespace,
      workflowId: w.workflowId,
      runId: w.runId,
    });

  const columns: ColumnConfig<Row>[] = [
    {
      id: 'workflowId',
      label: 'Workflow ID',
      isSortable: true,
      isRowHeader: true,
      width: '2fr',
      minWidth: 220,
      cell: w => (
        <Cell>
          <Link to={detailLink(w)}>{w.workflowId}</Link>
        </Cell>
      ),
    },
    {
      id: 'runId',
      label: 'Run ID',
      isSortable: true,
      cell: w => <CellText title={w.runId.slice(0, 8)} description={w.runId} />,
    },
    {
      id: 'owner',
      label: 'Owner',
      cell: w => (
        <Cell>
          <OwnerText owner={ownerOf(owners, w.workflowId)} />
        </Cell>
      ),
    },
    {
      id: 'workflowType',
      label: 'Workflow Type',
      minWidth: 140,
      isSortable: true,
      cell: w => <CellText title={w.workflowType} />,
    },
    {
      id: 'taskQueue',
      label: 'Task Queue',
      isSortable: true,
      cell: w => <CellText title={w.taskQueue} />,
    },
    {
      id: 'status',
      label: 'Status',
      minWidth: 130,
      isSortable: true,
      cell: w => (
        <Cell>
          <RunStatusBadge status={w.status} />
        </Cell>
      ),
    },
    {
      id: 'startTime',
      label: 'Start Time',
      minWidth: 190,
      isSortable: true,
      cell: w => <CellText title={new Date(w.startTime).toLocaleString()} />,
    },
    {
      id: 'duration',
      label: 'Duration',
      isSortable: true,
      cell: w => <CellText title={formatDuration(w.durationSeconds)} />,
    },
    {
      id: 'actions',
      label: 'Actions',
      minWidth: 160,
      cell: w => (
        <Cell>
          <span style={{ display: 'grid', gap: 4 }}>
            {uiBase && (
              <Link
                to={`${uiBase}/namespaces/${
                  w.namespace
                }/workflows/${encodeURIComponent(w.workflowId)}/${
                  w.runId
                }/history`}
              >
                Open in Temporal UI
              </Link>
            )}
            <Link to={detailLink(w)}>Details</Link>
          </span>
        </Cell>
      ),
    },
  ];

  const hasFilters =
    Boolean(view.workflowType) ||
    view.status.length > 0 ||
    view.range !== 'any' ||
    Boolean(view.customStart);

  const selects = [
    ...(clusters.data && clusters.data.length > 1
      ? [
          {
            label: 'Cluster',
            options: clusters.data.map(c => ({ id: c.name, label: c.name })),
            value: cluster ? [cluster] : [],
            onChange: (next: string[]) =>
              update({ cluster: next[0], namespace: undefined }),
          },
        ]
      : []),
    ...(clusterInfo
      ? [
          {
            label: 'Namespace',
            options: clusterInfo.namespaces.map(n => ({ id: n, label: n })),
            value: namespace ? [namespace] : [],
            onChange: (next: string[]) => update({ namespace: next[0] }),
          },
        ]
      : []),
    {
      label: 'Status',
      placeholder: 'All',
      multiple: true,
      options: STATUSES.map(s => ({ id: s, label: s })),
      value: view.status,
      onChange: (next: string[]) => update({ status: next as RunStatus[] }),
    },
    {
      label: 'Start time',
      options: RANGE_KEYS.map(r => ({ id: r, label: RANGE_LABELS[r] })),
      value: [view.range],
      onChange: (next: string[]) => update({ range: next[0] as Range }),
    },
  ];

  return (
    <Page themeId="tool">
      <Header
        title="Temporal workflows"
        subtitle={cluster && namespace ? `${cluster} / ${namespace}` : ''}
      />
      <Content>
        <FilterBar
          search={view.workflowType}
          onSearch={v => update({ workflowType: v.trim() })}
          searchLabel="Workflow type"
          searchOptions={seenTypes}
          selects={selects}
          onClear={
            hasFilters
              ? () =>
                  update({
                    status: [],
                    workflowType: '',
                    range: 'any',
                    customStart: '',
                  })
              : undefined
          }
          resultCount={rows?.length ?? 0}
          resultLabel="workflows on this page"
        />
        {view.range === 'custom' && (
          <Grid container spacing={2} style={{ marginBottom: 16 }}>
            <Grid item xs={12} sm={6} md={3}>
              <TextField
                fullWidth
                type="datetime-local"
                variant="outlined"
                size="small"
                inputProps={{ 'aria-label': 'Start time from' }}
                value={view.customStart}
                onChange={e => update({ customStart: e.target.value })}
              />
            </Grid>
          </Grid>
        )}
        <Grid container justifyContent="flex-end" style={{ marginBottom: 8 }}>
          <Grid item>
            <Link to={schedulesLink({ cluster, namespace })}>Schedules</Link>
          </Grid>
        </Grid>

        {clusters.error && <p role="alert">{clusters.error}</p>}
        {list.error && (
          <p role="alert">Could not load workflows: {list.error}</p>
        )}
        <DataTable
          columns={columns}
          data={rows ?? (pending ? undefined : [])}
          isPending={pending}
          isStale={Boolean(list.data) && list.loading}
          emptyMessage={
            failure ? undefined : 'No workflows match these filters.'
          }
          sort={{ descriptor: sortBy, onSortChange: setSortBy }}
        />
        <Grid
          container
          spacing={2}
          alignItems="center"
          style={{ marginTop: 8 }}
        >
          <Grid item>
            <Button
              variant="outlined"
              disabled={pages.length === 1}
              onClick={() => setPages(p => p.slice(0, -1))}
            >
              Previous
            </Button>
          </Grid>
          <Grid item>Page {pages.length}</Grid>
          <Grid item>
            <Button
              variant="outlined"
              disabled={list.loading || !list.data?.nextPageToken}
              onClick={() => setPages(p => [...p, list.data?.nextPageToken])}
            >
              Next
            </Button>
          </Grid>
          <Grid item style={{ minWidth: 140 }}>
            <Select
              label="Page size"
              items={opts(PAGE_SIZES.map(String))}
              selected={String(view.pageSize)}
              onChange={v => update({ pageSize: Number(v) })}
            />
          </Grid>
        </Grid>
      </Content>
    </Page>
  );
}
