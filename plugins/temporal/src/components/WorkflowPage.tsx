/*
 * Copyright 2026 The Backstage Temporal plugin authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Content, Header, InfoCard, Link, Page, Table, type TableColumn } from '@backstage/core-components';
import { Accordion, AccordionDetails, AccordionSummary, Card, CardContent, Grid, Typography } from '@material-ui/core';
import ExpandMoreIcon from '@material-ui/icons/ExpandMore';
import type {
  PendingActivitySummary,
  ScheduleDetail,
  TemporalHistoryEvent,
  WorkflowExecutionDetail,
  WorkflowHistoryResponse,
  WorkflowLiveDetails,
} from '@acarmisc/backstage-plugin-temporal-common';
import { useTemporalApi } from '../api';
import { useLoad } from '../hooks';
import { formatDuration } from './format';
import { JsonViewer } from './JsonViewer';
import { RunStatusBadge } from './StatusBadge';
import { OwnerText, ownerOf, useStreamOwners } from './owners';
import { scheduleLink, useUrlParams, workflowLink, workflowsLink } from './links';
import { WorkflowFlow } from './WorkflowFlow';
import { WorkflowNotes } from './WorkflowNotes';

/** A running workflow is re-read this often. Each read brings the whole history. */
export const LIVE_INTERVAL_MS = 10_000;
const NO_PENDING: PendingActivitySummary[] = [];

type ScheduleAction = ScheduleDetail['recentActions'][number];
const NOT_AVAILABLE = 'Not available (requires temporal.run.read)';
const tableOptions = { paging: false, search: false, padding: 'dense' as const };

const when = (value?: string) => (value ? new Date(value).toLocaleString() : '—');

function Kpis({ items }: { items: [string, ReactNode][] }) {
  return (
    <Grid container spacing={2}>
      {items.map(([label, value]) => (
        <Grid item key={label} xs={12} sm={6} md={3}>
          <Card>
            <CardContent>
              <Typography variant="overline" color="textSecondary">
                {label}
              </Typography>
              <Typography variant="body1" component="div" style={{ wordBreak: 'break-all' }}>
                {value}
              </Typography>
            </CardContent>
          </Card>
        </Grid>
      ))}
    </Grid>
  );
}

/** A collapsed block holding one payload (input, result, calendar specs). */
function Payload({ label, value, missing }: { label: string; value: unknown; missing: string }) {
  return (
    <Accordion>
      <AccordionSummary expandIcon={<ExpandMoreIcon />}>
        <Typography variant="subtitle1">{label}</Typography>
      </AccordionSummary>
      <AccordionDetails style={{ display: 'block', minWidth: 0 }}>
        {value === undefined ? <Typography color="textSecondary">{missing}</Typography> : <JsonViewer value={value} />}
      </AccordionDetails>
    </Accordion>
  );
}

function ScheduleCards({ schedule, cluster, namespace }: { schedule: ScheduleDetail; cluster: string; namespace: string }) {
  const { spec } = schedule;
  const actions: TableColumn<ScheduleAction>[] = [
    { title: 'Taken at', render: a => when(a.takenAt) },
    {
      title: 'Workflow',
      render: a =>
        a.workflowId && a.runId ? (
          <Link to={workflowLink({ cluster, namespace, workflowId: a.workflowId, runId: a.runId })}>{a.workflowId}</Link>
        ) : (
          '—'
        ),
    },
  ];
  const meta: [string, ReactNode][] = [
    ['Schedule ID', <Link to={scheduleLink({ cluster, namespace, scheduleId: schedule.scheduleId })}>{schedule.scheduleId}</Link>],
    ['State', schedule.paused ? 'Paused' : 'Active'],
    ['Note', schedule.note ?? '—'],
    ['Cron', spec.cronExpressions?.join(', ') || '—'],
    ['Intervals', spec.intervals?.map(i => `every ${i.every}${i.offset ? ` offset ${i.offset}` : ''}`).join(', ') || '—'],
    ['Timezone', spec.timezone ?? '—'],
    ['Overlap policy', schedule.overlapPolicy ?? '—'],
    ['Workflow type', schedule.workflowType ?? '—'],
  ];
  return (
    <>
      <Grid item xs={12} md={4}>
        <InfoCard title="Schedule">
          <dl style={{ display: 'grid', gridTemplateColumns: 'max-content 1fr', gap: '4px 16px', margin: 0 }}>
            {meta.map(([k, v]) => (
              <Fragment key={k}>
                <dt style={{ opacity: 0.7 }}>{k}</dt>
                <dd style={{ margin: 0, wordBreak: 'break-all' }}>{v}</dd>
              </Fragment>
            ))}
          </dl>
          {spec.calendars && spec.calendars.length > 0 && (
            <div style={{ marginTop: 12 }}>
              <Payload label="Calendar specs" value={spec.calendars} missing={NOT_AVAILABLE} />
            </div>
          )}
        </InfoCard>
      </Grid>
      <Grid item xs={12} md={4}>
        <Table<ScheduleAction>
          title="Recent actions"
          options={tableOptions}
          columns={actions}
          data={schedule.recentActions}
          emptyContent={<Typography style={{ padding: 16 }}>No actions yet.</Typography>}
        />
      </Grid>
      <Grid item xs={12} md={4}>
        <Table<{ t: string }>
          title="Upcoming runs"
          options={tableOptions}
          columns={[{ title: 'Time', render: r => when(r.t) }]}
          data={schedule.nextActionTimes.map(t => ({ t }))}
          emptyContent={<Typography style={{ padding: 16 }}>None scheduled.</Typography>}
        />
      </Grid>
    </>
  );
}

/**
 * Keeps the previous events while a poll brings nothing new. History is append-only, so the
 * same count and last id mean the same list, and the event table keeps its expanded rows.
 */
function useStableEvents(events: TemporalHistoryEvent[] | undefined): TemporalHistoryEvent[] {
  const count = events?.length ?? 0;
  const last = events?.[count - 1]?.eventId;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => events ?? [], [count, last]);
}

/**
 * One workflow execution: metadata, the diagram or timeline of its steps, inputs, event
 * history, and the schedule that started it. The link selects the execution; changing it
 * remounts the view, so the data of the previous execution is never shown.
 */
export function WorkflowPage() {
  const params = useUrlParams();
  const cluster = params.get('cluster') ?? '';
  const namespace = params.get('namespace') ?? '';
  const workflowId = params.get('workflowId') ?? '';
  const runId = params.get('runId') ?? '';
  return (
    <WorkflowView
      key={[cluster, namespace, workflowId, runId].join('/')}
      cluster={cluster}
      namespace={namespace}
      workflowId={workflowId}
      runId={runId}
    />
  );
}

function WorkflowView({
  cluster,
  namespace,
  workflowId,
  runId,
}: {
  cluster: string;
  namespace: string;
  workflowId: string;
  runId: string;
}) {
  const api = useTemporalApi();
  const owners = useStreamOwners();
  const ready = Boolean(cluster && namespace && workflowId && runId);
  const path = `/workflows/${namespace}/${encodeURIComponent(workflowId)}/${runId}`;
  // Set from the status, one render later, as RunDetail does: the hooks below need it as an argument.
  const [live, setLive] = useState<number>();

  const detail = useLoad(
    () => (ready ? api.get<WorkflowExecutionDetail>(path, { cluster }) : undefined),
    [api, ready, path, cluster],
    live,
  );
  const d = detail.data;
  const running = d?.status === 'RUNNING';
  useEffect(() => {
    setLive(running ? LIVE_INTERVAL_MS : undefined);
  }, [running]);

  const history = useLoad(
    () => (ready ? api.get<WorkflowHistoryResponse>(`${path}/history`, { cluster }) : undefined),
    [api, ready, path, cluster],
    live,
  );
  // Read once for every run, and again at each refresh while it runs. It can take seconds and
  // is optional: it never holds up the rest of the page, and a failure hides only its card.
  const notes = useLoad(
    () => (ready ? api.get<WorkflowLiveDetails>(`${path}/live-details`, { cluster }) : undefined),
    [api, ready, path, cluster],
    live,
  );
  const currentDetails = notes.error ? undefined : notes.data?.currentDetails;

  // The last steps and the outcome arrive with the close: read the history and the notes once more.
  const wasRunning = useRef(false);
  const { reload: reloadHistory } = history;
  const { reload: reloadNotes } = notes;
  useEffect(() => {
    if (running) {
      wasRunning.current = true;
    } else if (wasRunning.current) {
      wasRunning.current = false;
      reloadHistory();
      reloadNotes();
    }
  }, [running, reloadHistory, reloadNotes]);

  const scheduledBy = d?.scheduledBy;
  const schedule = useLoad(
    () =>
      scheduledBy
        ? api.get<ScheduleDetail>(`/schedules/${encodeURIComponent(scheduledBy)}`, { cluster, namespace })
        : undefined,
    [api, scheduledBy, cluster, namespace],
  );

  const events = useStableEvents(history.data?.events);
  const pending = history.data?.pendingActivities ?? NO_PENDING;
  // The table keeps a row expanded across refreshes only when the row has an `id`.
  const eventRows = useMemo(() => events.map(e => ({ ...e, id: e.eventId })), [events]);

  const eventColumns: TableColumn<TemporalHistoryEvent>[] = [
    { title: 'Event ID', field: 'eventId', width: '120px' },
    { title: 'Time', render: e => when(e.eventTime) },
    { title: 'Type', field: 'eventType' },
    { title: 'Summary', render: e => e.summary ?? '—' },
  ];

  let scheduleSection: ReactNode;
  if (!scheduledBy) {
    scheduleSection = (
      <Grid item xs={12}>
        <InfoCard title="Schedule">Not started by a Temporal Schedule.</InfoCard>
      </Grid>
    );
  } else if (schedule.error) {
    scheduleSection = (
      <Grid item xs={12}>
        <InfoCard title="Schedule">
          <p role="alert">Could not load schedule: {schedule.error}</p>
        </InfoCard>
      </Grid>
    );
  } else if (!schedule.data) {
    scheduleSection = (
      <Grid item xs={12}>
        <InfoCard title="Schedule">Loading schedule…</InfoCard>
      </Grid>
    );
  } else {
    scheduleSection = <ScheduleCards schedule={schedule.data} cluster={cluster} namespace={namespace} />;
  }

  const crumbs = (
    <nav aria-label="Breadcrumb">
      <Link to="/temporal" color="inherit">
        Temporal
      </Link>{' '}
      ›{' '}
      <Link to={workflowsLink({ cluster, namespace })} color="inherit">
        Workflows
      </Link>{' '}
      › {workflowId}
    </nav>
  );

  return (
    <Page themeId="tool">
      <Header
        title={
          <>
            {workflowId || 'Workflow'} {d && <RunStatusBadge status={d.status} />}
          </>
        }
        subtitle={crumbs}
      />
      <Content>
        {!ready && <p role="alert">This page needs cluster, namespace, workflowId and runId in the link.</p>}
        {detail.error && <p role="alert">Could not load workflow: {detail.error}</p>}
        {ready && !d && !detail.error && <p>Loading workflow…</p>}

        {d && (
          <Grid container spacing={3}>
            {d.staticSummary && (
              <Grid item xs={12}>
                <Typography variant="subtitle1" component="p">
                  {d.staticSummary}
                </Typography>
              </Grid>
            )}
            {(d.staticDetails || currentDetails) && (
              <Grid item xs={12}>
                <WorkflowNotes details={d.staticDetails} current={currentDetails} running={running} />
              </Grid>
            )}

            <Grid item xs={12}>
              <Kpis
                items={[
                  ['Start Time', when(d.startTime)],
                  ['End Time', when(d.closeTime)],
                  ['Duration', formatDuration(d.durationSeconds)],
                  ['Run ID', d.runId],
                  ['Task Queue', d.taskQueue],
                  ['Workflow Type', d.workflowType],
                  ['Owner', <OwnerText owner={ownerOf(owners, workflowId)} />],
                  ['Scheduled By', d.scheduledBy ? <a href="#schedule">{d.scheduledBy}</a> : '—'],
                  ['History events', String(d.historyLength ?? (history.data ? events.length : '—'))],
                ]}
              />
              {d.uiUrl && (
                <p style={{ margin: '8px 0 0' }}>
                  <Link to={d.uiUrl}>Open in Temporal UI</Link>
                </p>
              )}
            </Grid>

            <Grid item xs={12}>
              <WorkflowFlow
                events={events}
                pending={pending}
                runStatus={d.status}
                loaded={Boolean(history.data)}
                error={history.error}
              />
              {d.failure && <p style={{ color: '#dc2626' }}>Failure: {d.failure}</p>}
            </Grid>
            <Grid item xs={12}>
              <Payload label="Input" value={d.input} missing={NOT_AVAILABLE} />
              <Payload label="Output" value={d.result} missing={d.status === 'RUNNING' ? 'Still running' : NOT_AVAILABLE} />
            </Grid>

            <Grid item xs={12}>
              {history.error && <p role="alert">Could not load history: {history.error}</p>}
              {history.data?.truncated && <p>History is truncated: only the first {events.length} events are shown.</p>}
              <Table<TemporalHistoryEvent>
                title="Event history"
                isLoading={!history.data && !history.error}
                options={{ search: false, padding: 'dense', pageSize: 25, pageSizeOptions: [25, 50, 100] }}
                columns={eventColumns}
                data={eventRows}
                detailPanel={({ rowData }) => (
                  <div style={{ padding: 16 }}>
                    {Object.keys(rowData.attributes).length > 0 ? (
                      <JsonViewer value={rowData.attributes} />
                    ) : (
                      <Typography color="textSecondary">{NOT_AVAILABLE}</Typography>
                    )}
                  </div>
                )}
              />
            </Grid>

            <Grid item xs={12} id="schedule">
              <Grid container spacing={3}>
                {scheduleSection}
              </Grid>
            </Grid>
          </Grid>
        )}
      </Content>
    </Page>
  );
}
