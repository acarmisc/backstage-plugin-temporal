/*
 * Copyright 2026 The Backstage Temporal plugin authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { Client, Connection, RawWorkflowExecutionInfo, ScheduleSummary } from '@temporalio/client';
import { NotFoundError } from '@backstage/errors';
import {
  ClusterHealth,
  ClusterSummary,
  parseWorkflowDefinition,
  PendingActivitySummary,
  RunDetail,
  RunStatus,
  RunSummary,
  ScheduleDetail,
  ScheduleListItem,
  ScheduleListResponse,
  ScheduleSpecView,
  StreamSummary,
  TemporalHistoryEvent,
  TemporalWorkflowSummary,
  WorkflowExecutionDetail,
  WorkflowGraph,
  WorkflowHistoryResponse,
  WorkflowListResponse,
  WorkflowLiveDetails,
} from '@acarmisc/backstage-plugin-temporal-common';
import { ClusterConfig, TemporalConfig } from './config';
import { TtlCache } from './cache';
import {
  deriveStages,
  decodeFirstPayload,
  HistoryEvent,
  PendingActivity,
  stageNamesOf,
  TimestampLike,
  timestampDate,
  toHistoryEvent,
  workflowInputOf,
  workflowStatusOf,
} from './history';
import { createRedactor, Redactor } from './redact';
import { OAuthTokenProvider } from './oauth';

const MAX_STREAM_SCAN = 500; // default scan bound; configured per cluster in TemporalConfig
const MAX_HISTORY_EVENTS = 2000;
const MAX_SCHEDULES = 200;
const LIVE_DETAILS_TIMEOUT_MS = 3000; // the query needs a live worker; do not hold the page for longer
const WORKFLOW_METADATA_QUERY = '__temporal_workflow_metadata'; // built-in query, returns currentDetails
const SCHEDULE_SUFFIX = /-\d{4}-\d{2}-\d{2}T[\d:.]+Z$/;

/** Statuses the workflow list can filter on. */
const LIST_STATUSES = [
  'RUNNING',
  'COMPLETED',
  'FAILED',
  'CANCELED',
  'TERMINATED',
  'TIMED_OUT',
  'CONTINUED_AS_NEW',
] as const;
export type ListStatus = (typeof LIST_STATUSES)[number];

// Visibility `ExecutionStatus` names.
const VISIBILITY_STATUS: Record<ListStatus, string> = {
  RUNNING: 'Running',
  COMPLETED: 'Completed',
  FAILED: 'Failed',
  CANCELED: 'Canceled',
  TERMINATED: 'Terminated',
  TIMED_OUT: 'TimedOut',
  CONTINUED_AS_NEW: 'ContinuedAsNew',
};

// WorkflowExecutionStatus enum values from the Temporal API.
const STATUS_BY_CODE: Record<number, string> = {
  1: 'RUNNING',
  2: 'COMPLETED',
  3: 'FAILED',
  4: 'CANCELED',
  5: 'TERMINATED',
  6: 'CONTINUED_AS_NEW',
  7: 'TIMED_OUT',
};

export function isListStatus(value: string): value is ListStatus {
  return (LIST_STATUSES as readonly string[]).includes(value);
}

export interface WorkflowListQuery {
  statuses: ListStatus[];
  workflowType?: string;
  /** ISO date: only workflows started at or after it. */
  startTime?: string;
  pageSize: number;
  /** Opaque token from the previous page. */
  nextPageToken?: string;
}

export interface TemporalServiceOptions {
  config: TemporalConfig;
  connect?: (cluster: ClusterConfig) => Promise<Connection>;
}

/**
 * Read-only access to Temporal, per configured cluster.
 * The browser never talks to Temporal: only this service does.
 */
export class TemporalService {
  private readonly connections = new Map<string, Promise<Connection>>();
  private readonly clients = new Map<string, Client>();
  private readonly cache: TtlCache;
  private readonly redactor: Redactor;
  private readonly clusters: Map<string, ClusterConfig>;

  constructor(private readonly options: TemporalServiceOptions) {
    this.cache = new TtlCache(options.config.cacheTtlMs);
    this.redactor = createRedactor({
      patterns: options.config.redaction.patterns,
      maxLength: options.config.redaction.maxTailLength,
    });
    this.clusters = new Map(options.config.clusters.map(c => [c.name, c]));
  }

  listClusters(): ClusterSummary[] {
    return [...this.clusters.values()].map(cluster => ({
      name: cluster.name,
      namespaces: cluster.namespaces,
      uiBaseUrl: cluster.uiBaseUrl,
    }));
  }

  /** Throws if the cluster or namespace is not in the configured allow-list. */
  assertAllowed(clusterName: string, namespace: string): ClusterConfig {
    const cluster = this.clusters.get(clusterName);
    if (!cluster) {
      throw new NotFoundError(`unknown cluster "${clusterName}"`);
    }
    if (!cluster.namespaces.includes(namespace)) {
      throw new NotFoundError(`namespace "${namespace}" is not enabled for cluster "${clusterName}"`);
    }
    return cluster;
  }

  async health(): Promise<ClusterHealth[]> {
    return Promise.all(
      [...this.clusters.values()].map(async cluster => {
        try {
          const connection = await this.connection(cluster);
          const info = await withTimeout(
            connection.workflowService.getSystemInfo({}),
            5000,
          );
          return {
            cluster: cluster.name,
            reachable: true,
            serverVersion: info.serverVersion ?? undefined,
          };
        } catch (error) {
          // Report the error class only: the message may echo the address or credentials.
          return {
            cluster: cluster.name,
            reachable: false,
            error: (error as Error).name || 'Error',
          };
        }
      }),
    );
  }

  /** Streams of a namespace: last run, last success, recent statuses and schedule. */
  async listStreams(clusterName: string, namespace: string): Promise<StreamSummary[]> {
    const cluster = this.assertAllowed(clusterName, namespace);
    return this.cache.getOrLoad(`streams:${clusterName}:${namespace}`, async () => {
      const client = await this.client(cluster, namespace);
      const runsByStream = new Map<string, RunSummary[]>();
      let scanned = 0;
      for await (const info of client.workflow.list({
        query: this.visibilityQuery(cluster),
      })) {
        const stream = streamNameOf(info.workflowId, cluster.streamPrefix);
        if (stream === undefined) {
          continue;
        }
        const runs = runsByStream.get(stream) ?? [];
        runs.push(toRunSummary(info.workflowId, info));
        runsByStream.set(stream, runs);
        if (++scanned >= MAX_STREAM_SCAN) {
          break; // bound the visibility scan; see README on large namespaces
        }
      }

      const schedules = await this.schedules(client, cluster);
      // The scan keeps only the newest runs, so a rare (weekly) stream can drop out of it: ask
      // for the newest runs of each scheduled stream that has no success in the scan.
      const rare = [...schedules.keys()].filter(
        name => !(runsByStream.get(name) ?? []).some(run => run.status === 'COMPLETED'),
      );
      const extra = await mapLimit(rare, 5, name =>
        this.cache
          .getOrLoad(`stream-runs:${cluster.name}:${namespace}:${name}`, () =>
            this.recentRuns(client, cluster, name, 10, 100),
          )
          .catch(() => [] as RunSummary[]), // a failed lookup must not fail the whole page
      );
      rare.forEach((name, index) => {
        const current = runsByStream.get(name) ?? [];
        const seen = new Set(current.map(run => run.workflowId));
        runsByStream.set(name, [...current, ...extra[index].filter(run => !seen.has(run.workflowId))]);
      });

      const names = new Set([...runsByStream.keys(), ...schedules.keys()]);
      return [...names].sort().map((name): StreamSummary => {
        const runs = (runsByStream.get(name) ?? []).sort(byStartDesc);
        return {
          name,
          schedule: schedules.get(name),
          lastRun: runs[0],
          lastSuccess: runs.find(run => run.status === 'COMPLETED'),
          recentStatuses: runs.slice(0, 10).map(run => run.status),
        };
      });
    });
  }

  /** Runs of one stream, newest first. */
  async listRuns(
    clusterName: string,
    namespace: string,
    stream: string,
    limit: number,
  ): Promise<RunSummary[]> {
    const cluster = this.assertAllowed(clusterName, namespace);
    const client = await this.client(cluster, namespace);
    return this.recentRuns(client, cluster, stream, limit);
  }

  /**
   * Newest runs of one stream from visibility, at most `limit`. `maxScan` bounds the rows read when
   * other streams share the name prefix (`crm` and `crm-jira`).
   */
  private async recentRuns(
    client: Client,
    cluster: ClusterConfig,
    stream: string,
    limit: number,
    maxScan = Infinity,
  ): Promise<RunSummary[]> {
    const prefix = `${cluster.streamPrefix}${stream}`;
    const query = `${this.visibilityQuery(cluster)} AND WorkflowId STARTS_WITH "${escapeQuery(prefix)}"`;
    const runs: RunSummary[] = [];
    let scanned = 0;
    for await (const info of client.workflow.list({ query })) {
      if (++scanned > maxScan) break;
      if (streamNameOf(info.workflowId, cluster.streamPrefix) !== stream) {
        continue;
      }
      runs.push(toRunSummary(info.workflowId, info));
      if (runs.length >= limit) {
        break;
      }
    }
    return runs.sort(byStartDesc);
  }

  /**
   * One run: the definition it executed (from its workflow input), the state of
   * each stage, and the error. Task output and parameters are included only when
   * `includeOutput` is set (the caller checked `temporal.run.read`).
   */
  async getRun(
    clusterName: string,
    namespace: string,
    workflowId: string,
    includeOutput: boolean,
  ): Promise<RunDetail> {
    const cluster = this.assertAllowed(clusterName, namespace);
    const client = await this.client(cluster, namespace);
    const handle = client.workflow.getHandle(workflowId);
    const description = await handle.describe();
    const { events } = await handle.fetchHistory();
    const history = events as HistoryEvent[];

    const raw = workflowInputOf(history);
    let graph: WorkflowGraph | undefined;
    try {
      graph = raw === undefined ? undefined : parseWorkflowDefinition(raw);
    } catch {
      graph = undefined; // unreadable definition: stages come from the history
    }

    const status = workflowStatusOf(description.status.name);
    const pending = (description.raw as { pendingActivities?: PendingActivity[] })
      .pendingActivities ?? [];
    const derived = deriveStages({
      stages: stageNamesOf(graph),
      optional: new Set(graph?.nodes.filter(n => n.optional).map(n => n.id)),
      gates: new Set(graph?.nodes.filter(n => n.gate).map(n => n.id)),
      history,
      pending,
      workflowStatus: status,
    });

    const stages = derived.stages.map(stage => ({
      ...stage,
      tail: includeOutput ? this.redactor.text(stage.tail) : undefined,
      error: this.redactor.text(stage.error),
    }));

    const summary = toRunSummary(workflowId, {
      status: description.status,
      startTime: description.startTime,
      closeTime: description.closeTime,
    });
    return {
      ...summary,
      stream: streamNameOf(workflowId, cluster.streamPrefix) ?? workflowId,
      // Parameters are a run-level detail: sent only with temporal.run.read, sensitive keys masked.
      graph: graph && sanitiseGraph(graph, this.redactor, includeOutput),
      stages,
      degraded: derived.degraded,
      uiUrl: uiUrlOf(cluster, namespace, workflowId, description.runId),
    };
  }

  /** Workflow executions in the namespace, from visibility. Not limited to stream workflows. */
  async listWorkflows(
    clusterName: string,
    namespace: string,
    query: WorkflowListQuery,
  ): Promise<WorkflowListResponse> {
    const cluster = this.assertAllowed(clusterName, namespace);
    const client = await this.client(cluster, namespace);
    const clauses: string[] = [];
    if (query.statuses.length > 0) {
      const names = query.statuses.map(status => `"${VISIBILITY_STATUS[status]}"`).join(', ');
      clauses.push(`ExecutionStatus IN (${names})`);
    }
    if (query.workflowType) {
      clauses.push(`WorkflowType = "${escapeQuery(query.workflowType)}"`);
    }
    if (query.startTime) {
      clauses.push(`StartTime >= "${new Date(query.startTime).toISOString()}"`);
    }
    const response = await client.workflowService.listWorkflowExecutions({
      namespace,
      pageSize: query.pageSize,
      nextPageToken: query.nextPageToken ? Buffer.from(query.nextPageToken, 'base64') : undefined,
      query: clauses.join(' AND '),
    });
    return {
      workflows: (response.executions ?? []).map(info => toWorkflowSummary(namespace, info)),
      nextPageToken: response.nextPageToken?.length
        ? Buffer.from(response.nextPageToken).toString('base64')
        : undefined,
    };
  }

  /**
   * One execution: summary, input, result and failure message. Input, result and
   * memo are sent only when `includePayloads` is set (the caller checked `temporal.run.read`).
   */
  async getWorkflow(
    clusterName: string,
    namespace: string,
    workflowId: string,
    runId: string,
    includePayloads: boolean,
  ): Promise<WorkflowExecutionDetail> {
    const cluster = this.assertAllowed(clusterName, namespace);
    const client = await this.client(cluster, namespace);
    const handle = client.workflow.getHandle(workflowId, runId);
    const description = await handle.describe();
    const history = ((await handle.fetchHistory()).events ?? []) as HistoryEvent[];
    const completed = history.find(event => event.workflowExecutionCompletedEventAttributes)
      ?.workflowExecutionCompletedEventAttributes;
    const failed = history.find(event => event.workflowExecutionFailedEventAttributes)
      ?.workflowExecutionFailedEventAttributes;
    // Copy through JSON so Dates become ISO strings. Not redacted: attribute names are schema, not user data.
    const searchAttributes = JSON.parse(
      JSON.stringify(description.searchAttributes ?? {}),
    ) as Record<string, unknown>;
    const scheduled = Array.isArray(searchAttributes.TemporalScheduledById)
      ? searchAttributes.TemporalScheduledById[0]
      : undefined;
    // Decoded by the data converter: a payload that does not decode is dropped, not fatal.
    const staticSummary = includePayloads
      ? await description.staticSummary().catch(() => undefined)
      : undefined;
    const staticDetails = includePayloads
      ? await description.staticDetails().catch(() => undefined)
      : undefined;

    return {
      ...toRunSummary(workflowId, {
        status: description.status,
        startTime: description.startTime,
        closeTime: description.closeTime,
      }),
      namespace,
      runId: description.runId,
      workflowType: description.type,
      taskQueue: description.taskQueue,
      scheduledBy: typeof scheduled === 'string' ? scheduled : undefined,
      historyLength: description.historyLength,
      searchAttributes,
      failure: this.redactor.text(failed?.failure?.message ?? undefined),
      input: includePayloads ? this.redactor.deep(workflowInputOf(history)) : undefined,
      result: includePayloads
        ? this.redactor.deep(decodeFirstPayload(completed?.result))
        : undefined,
      staticSummary: typeof staticSummary === 'string' ? this.redactor.text(staticSummary) : undefined,
      // Details can be long: masked, not truncated.
      staticDetails: typeof staticDetails === 'string' ? (this.redactor.deep(staticDetails) as string) : undefined,
      memo: includePayloads && description.memo
        ? (this.redactor.deep(description.memo) as Record<string, unknown>)
        : undefined,
      uiUrl: uiUrlOf(cluster, namespace, workflowId, description.runId),
    };
  }

  /** Event history of one run, capped at MAX_HISTORY_EVENTS. Payloads are decoded only with `includePayloads`. */
  async getHistory(
    clusterName: string,
    namespace: string,
    workflowId: string,
    runId: string,
    includePayloads: boolean,
  ): Promise<WorkflowHistoryResponse> {
    const cluster = this.assertAllowed(clusterName, namespace);
    const client = await this.client(cluster, namespace);
    const handle = client.workflow.getHandle(workflowId, runId);
    const [history, pendingActivities] = await Promise.all([
      handle.fetchHistory(),
      // Pending activities are not in the history until they close. A failed describe leaves the list empty.
      handle.describe().then(
        description =>
          pendingActivitiesOf(
            (description.raw.pendingActivities ?? []) as RawPendingActivity[],
            this.redactor,
          ),
        () => [],
      ),
    ]);
    const events = history.events ?? [];
    return {
      events: events.slice(0, MAX_HISTORY_EVENTS).map((event): TemporalHistoryEvent => {
        const mapped = toHistoryEvent(event, includePayloads);
        return {
          ...mapped,
          attributes: this.redactor.deep(mapped.attributes) as Record<string, unknown>,
          summary: this.redactor.text(mapped.summary),
        };
      }),
      truncated: events.length > MAX_HISTORY_EVENTS,
      pendingActivities,
    };
  }

  /**
   * Markdown the workflow sets while it runs, asked of its live worker. Without `includeDetails`
   * nothing is queried. Cached per run; `{}` when no worker answers in time or the query fails.
   */
  async getLiveDetails(
    clusterName: string,
    namespace: string,
    workflowId: string,
    runId: string,
    includeDetails: boolean,
  ): Promise<WorkflowLiveDetails> {
    const cluster = this.assertAllowed(clusterName, namespace);
    if (!includeDetails) {
      return {};
    }
    return this.cache.getOrLoad(`live:${cluster.name}/${namespace}/${workflowId}/${runId}`, async () => {
      try {
        const client = await this.client(cluster, namespace);
        // Raw call: Python workers answer in json/protobuf, which the SDK's handle.query() cannot decode.
        const { queryResult } = await withTimeout(
          client.workflowService.queryWorkflow({
            namespace,
            execution: { workflowId, runId },
            query: { queryType: WORKFLOW_METADATA_QUERY },
          }),
          LIVE_DETAILS_TIMEOUT_MS,
        );
        const metadata = decodeFirstPayload(queryResult) as { currentDetails?: unknown } | undefined;
        return typeof metadata?.currentDetails === 'string'
          ? { currentDetails: this.redactor.deep(metadata.currentDetails) as string }
          : {};
      } catch {
        return {}; // no answer from a worker, or the run cannot be queried
      }
    });
  }

  /** A schedule's spec, policies and recent actions. Its action arguments are never sent. */
  async getSchedule(
    clusterName: string,
    namespace: string,
    scheduleId: string,
  ): Promise<ScheduleDetail> {
    const cluster = this.assertAllowed(clusterName, namespace);
    const client = await this.client(cluster, namespace);
    const description = await client.schedule.getHandle(scheduleId).describe();
    return {
      scheduleId: description.scheduleId,
      paused: description.state.paused,
      note: description.state.note,
      spec: specViewOf(description.spec),
      overlapPolicy: description.policies.overlap,
      workflowType: description.action.workflowType,
      recentActions: description.info.recentActions.map(action => ({
        scheduledAt: action.scheduledAt.toISOString(),
        takenAt: action.takenAt.toISOString(),
        workflowId: action.action.workflow.workflowId,
        runId: action.action.workflow.firstExecutionRunId,
      })),
      nextActionTimes: description.info.nextActionTimes.map(time => time.toISOString()),
    };
  }

  /**
   * Schedules of the namespace with cadence, upcoming times and the newest run each started.
   * Built from the schedule list only: action arguments are never read.
   */
  async listSchedules(clusterName: string, namespace: string): Promise<ScheduleListResponse> {
    const cluster = this.assertAllowed(clusterName, namespace);
    return this.cache.getOrLoad(`schedules:${clusterName}:${namespace}`, async () => {
      const client = await this.client(cluster, namespace);
      const summaries: ScheduleSummary[] = [];
      for await (const summary of client.schedule.list()) {
        summaries.push(summary);
        if (summaries.length >= MAX_SCHEDULES) break;
      }
      // shortcut: last run status comes from one visibility page (newest 100 scheduled runs), so
      // quiet schedules may show none; upgrade to a per-schedule query if that matters.
      const lastRuns = new Map<string, TemporalWorkflowSummary>();
      try {
        const response = await client.workflowService.listWorkflowExecutions({
          namespace,
          pageSize: 100,
          query: 'TemporalScheduledById != ""',
        });
        for (const info of response.executions ?? []) {
          const run = toWorkflowSummary(namespace, info);
          if (run.scheduledBy && !lastRuns.has(run.scheduledBy)) lastRuns.set(run.scheduledBy, run);
        }
      } catch {
        // visibility without that search attribute: the cards just omit the last run
      }
      return {
        schedules: summaries
          .map((summary): ScheduleListItem => {
            const run = lastRuns.get(summary.scheduleId);
            const taken = summary.info?.recentActions?.slice(-1)[0]?.takenAt;
            return {
              scheduleId: summary.scheduleId,
              paused: summary.state?.paused ?? false,
              note: summary.state?.note,
              workflowType: summary.action?.workflowType,
              spec: specViewOf(summary.spec),
              nextActionTimes: (summary.info?.nextActionTimes ?? []).map(t => new Date(t).toISOString()),
              lastActionAt: taken ? new Date(taken).toISOString() : undefined,
              lastRun: run && {
                workflowId: run.workflowId,
                runId: run.runId,
                status: run.status,
                startTime: run.startTime,
              },
            };
          })
          .sort((a, b) => a.scheduleId.localeCompare(b.scheduleId)),
      };
    });
  }

  private visibilityQuery(cluster: ClusterConfig): string {
    const types = cluster.workflowTypes.map(type => `"${escapeQuery(type)}"`).join(', ');
    return `WorkflowType IN (${types}) AND WorkflowId STARTS_WITH "${escapeQuery(cluster.streamPrefix)}"`;
  }

  private async schedules(
    client: Client,
    cluster: ClusterConfig,
  ): Promise<Map<string, NonNullable<StreamSummary['schedule']>>> {
    const result = new Map<string, NonNullable<StreamSummary['schedule']>>();
    for await (const summary of client.schedule.list()) {
      const name = scheduleNameOf(summary.scheduleId, cluster.streamPrefix);
      if (name === undefined) {
        continue;
      }
      const next = summary.info?.nextActionTimes?.[0];
      // The cron expression is in the run input (graph.meta.schedule), not in the schedule summary.
      result.set(name, {
        paused: summary.state?.paused ?? false,
        nextRunTime: next ? new Date(next).toISOString() : undefined,
        intervalSeconds: intervalSecondsOf(summary.spec, summary.info?.nextActionTimes),
      });
    }
    return result;
  }

  private connection(cluster: ClusterConfig): Promise<Connection> {
    let connection = this.connections.get(cluster.name);
    if (!connection) {
      const connect = this.options.connect ?? defaultConnect;
      connection = connect(cluster).catch(error => {
        this.connections.delete(cluster.name); // allow a retry on the next request
        throw error;
      });
      this.connections.set(cluster.name, connection);
    }
    return connection;
  }

  private async client(cluster: ClusterConfig, namespace: string): Promise<Client> {
    const key = `${cluster.name}/${namespace}`;
    let client = this.clients.get(key);
    if (!client) {
      client = new Client({ connection: await this.connection(cluster), namespace });
      this.clients.set(key, client);
    }
    return client;
  }
}

export function streamNameOf(workflowId: string, prefix: string): string | undefined {
  if (!workflowId.startsWith(prefix)) {
    return undefined;
  }
  // Manual runs: <prefix><name>/<compact timestamp>. Schedule runs: <prefix><name>-<RFC 3339 UTC>.
  // Names may contain dashes, so only the known suffixes are removed.
  const rest = workflowId.slice(prefix.length);
  const slash = rest.indexOf('/');
  const name = (slash === -1 ? rest : rest.slice(0, slash)).replace(SCHEDULE_SUFFIX, '');
  return name === '' ? undefined : name;
}

/**
 * Stream name of a schedule. kbflow names schedules `stream-<name>` while its workflow ids
 * use `stream/<name>-<timestamp>`, so both forms of the prefix are accepted.
 */
export function scheduleNameOf(scheduleId: string, prefix: string): string | undefined {
  const dashed = prefix.endsWith('/') ? `${prefix.slice(0, -1)}-` : prefix;
  const matched = [prefix, dashed].find(candidate => scheduleId.startsWith(candidate));
  const name = matched === undefined ? '' : scheduleId.slice(matched.length);
  return name === '' ? undefined : name;
}

type Calendar = NonNullable<NonNullable<ScheduleSummary['spec']>['calendars']>[number];
type Ranges = ReadonlyArray<{ start: unknown; end?: unknown; step?: number }> | undefined;

const DAYS = ['SUNDAY', 'MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY'];
const MONTHS = [
  'JANUARY', 'FEBRUARY', 'MARCH', 'APRIL', 'MAY', 'JUNE',
  'JULY', 'AUGUST', 'SEPTEMBER', 'OCTOBER', 'NOVEMBER', 'DECEMBER',
];

/** Distinct values a calendar field matches within [min, max]. Day and month names map to numbers. */
function fieldSize(ranges: Ranges, min: number, max: number, names?: readonly string[]): number {
  const toNumber = (value: unknown) =>
    typeof value === 'number' ? value : (names?.indexOf(String(value)) ?? -1) + min;
  const values = new Set<number>();
  for (const range of ranges ?? []) {
    const end = toNumber(range.end === undefined ? range.start : range.end);
    for (let value = toNumber(range.start); value <= end; value += range.step || 1) {
      if (value >= min && value <= max) values.add(value);
    }
  }
  return values.size;
}

const matchesAll = (ranges: Ranges, min: number, max: number, names?: readonly string[]) =>
  fieldSize(ranges, min, max, names) === max - min + 1;
const matchesOne = (ranges: Ranges, min: number, max: number, names?: readonly string[]) =>
  fieldSize(ranges, min, max, names) === 1;

/** Period of a calendar that is plainly hourly, daily or weekly; undefined for anything else. */
function periodOfCalendar(calendar: Calendar): number | undefined {
  if (!matchesOne(calendar.second, 0, 59) || !matchesOne(calendar.minute, 0, 59)) return undefined;
  // The SDK decodes `*` as full ranges and an unset year as no range at all.
  if (!matchesAll(calendar.dayOfMonth, 1, 31) || !matchesAll(calendar.month, 1, 12, MONTHS)) return undefined;
  if (calendar.year?.length) return undefined;
  const everyDay = matchesAll(calendar.dayOfWeek, 0, 6, DAYS);
  if (everyDay && matchesAll(calendar.hour, 0, 23)) return 3600;
  if (everyDay && matchesOne(calendar.hour, 0, 23)) return 86400;
  if (matchesOne(calendar.dayOfWeek, 0, 6, DAYS) && matchesOne(calendar.hour, 0, 23)) return 604800;
  return undefined;
}

/** Interval from the spec alone: one `every` and nothing else, or one plain calendar. */
function intervalFromSpec(spec: ScheduleSummary['spec']): number | undefined {
  const intervals = spec?.intervals ?? [];
  const calendars = spec?.calendars ?? [];
  if (spec?.skip?.length) return undefined;
  if (intervals.length === 1 && calendars.length === 0) {
    return Math.round(intervals[0].every / 1000) || undefined;
  }
  if (calendars.length === 1 && intervals.length === 0) return periodOfCalendar(calendars[0]);
  return undefined;
}

/**
 * Cadence of a schedule in seconds: the longest gap between its upcoming times. With fewer than
 * two upcoming times (the list API may return few), only a simple spec is read; otherwise undefined.
 */
export function intervalSecondsOf(
  spec: ScheduleSummary['spec'],
  nextActionTimes: Array<Date | string> = [],
): number | undefined {
  const times = nextActionTimes.map(time => new Date(time).getTime()).sort((a, b) => a - b);
  if (times.length < 2) return intervalFromSpec(spec);
  const gap = Math.max(...times.slice(1).map((time, index) => time - times[index]));
  return gap > 0 ? Math.round(gap / 1000) : undefined;
}

function specViewOf(spec?: ScheduleSummary['spec']): ScheduleSpecView {
  return {
    // The SDK compiles cron strings into calendars when describing a schedule.
    calendars: spec?.calendars?.map(calendar => ({ ...calendar })),
    intervals: spec?.intervals?.map(interval => ({
      every: `${interval.every}ms`,
      offset: interval.offset ? `${interval.offset}ms` : undefined,
    })),
    timezone: spec?.timezone,
  };
}

function toRunSummary(
  workflowId: string,
  info: { status: { name?: string }; startTime: Date; closeTime?: Date | null },
): RunSummary {
  const start = new Date(info.startTime);
  const end = info.closeTime ? new Date(info.closeTime) : undefined;
  return {
    workflowId,
    status: workflowStatusOf(info.status.name) as RunStatus,
    startTime: start.toISOString(),
    closeTime: end?.toISOString(),
    durationSeconds: Math.round(((end ?? new Date()).getTime() - start.getTime()) / 1000),
  };
}

function toWorkflowSummary(namespace: string, info: RawWorkflowExecutionInfo): TemporalWorkflowSummary {
  const run = toRunSummary(info.execution?.workflowId ?? '', {
    status: { name: STATUS_BY_CODE[info.status ?? 0] },
    startTime: timestampDate(info.startTime ?? {}),
    closeTime: info.closeTime ? timestampDate(info.closeTime) : undefined,
  });
  const scheduled = info.searchAttributes?.indexedFields?.TemporalScheduledById;
  const scheduledBy = decodeFirstPayload({ payloads: [scheduled ?? null] });
  return {
    ...run,
    namespace,
    runId: info.execution?.runId ?? '',
    workflowType: info.type?.name ?? '',
    taskQueue: info.taskQueue ?? '',
    scheduledBy: typeof scheduledBy === 'string' ? scheduledBy : undefined,
  };
}

function uiUrlOf(
  cluster: ClusterConfig,
  namespace: string,
  workflowId: string,
  runId: string,
): string | undefined {
  return cluster.uiBaseUrl
    ? `${cluster.uiBaseUrl.replace(/\/$/, '')}/namespaces/${namespace}/workflows/${workflowId}/${runId}/history`
    : undefined;
}

function byStartDesc(a: RunSummary, b: RunSummary) {
  return b.startTime.localeCompare(a.startTime);
}

function escapeQuery(value: string) {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function sanitiseGraph(
  graph: WorkflowGraph,
  redactor: Redactor,
  includeParams: boolean,
): WorkflowGraph {
  return {
    ...graph,
    nodes: graph.nodes.map(node => ({
      ...node,
      params: includeParams ? redactor.params(node.params) : undefined,
    })),
  };
}

async function defaultConnect(cluster: ClusterConfig): Promise<Connection> {
  const oauth = cluster.oauth ? new OAuthTokenProvider(cluster.oauth) : undefined;
  try {
    await oauth?.getToken();
    return await Connection.connect({
      address: cluster.address,
      tls: cluster.tls
        ? {
            serverNameOverride: cluster.tlsServerName,
            serverRootCACertificate: cluster.tlsCaData
              ? Buffer.from(cluster.tlsCaData, 'utf8')
              : undefined,
          }
        : undefined,
      apiKey: oauth ? () => oauth.currentToken() : cluster.apiKey,
    });
  } catch (error) {
    oauth?.close();
    throw error;
  }
}

/** PendingActivityInfo from DescribeWorkflowExecution. The state is the enum number or its name. */
interface RawPendingActivity {
  activityId?: string;
  state?: number | string;
  attempt?: number;
  lastStartedTime?: TimestampLike | null;
  lastFailure?: { message?: string | null } | null;
}

const PENDING_STATES: Partial<Record<string, PendingActivitySummary['state']>> = {
  1: 'scheduled',
  2: 'started',
  3: 'cancel-requested',
  4: 'scheduled', // paused: waiting, not running
  5: 'started', // pause requested: the attempt still runs
  PENDING_ACTIVITY_STATE_SCHEDULED: 'scheduled',
  PENDING_ACTIVITY_STATE_STARTED: 'started',
  PENDING_ACTIVITY_STATE_CANCEL_REQUESTED: 'cancel-requested',
  PENDING_ACTIVITY_STATE_PAUSED: 'scheduled',
  PENDING_ACTIVITY_STATE_PAUSE_REQUESTED: 'started',
};

function pendingActivitiesOf(raw: RawPendingActivity[], redactor: Redactor): PendingActivitySummary[] {
  return raw.flatMap((activity): PendingActivitySummary[] => {
    const state = PENDING_STATES[String(activity.state)];
    // Unknown states are left out rather than guessed.
    if (!state || !activity.activityId) return [];
    return [{
      activityId: activity.activityId,
      state,
      attempt: activity.attempt || 1,
      lastStartedTime: activity.lastStartedTime
        ? timestampDate(activity.lastStartedTime).toISOString()
        : undefined,
      lastFailure: redactor.text(activity.lastFailure?.message ?? undefined),
    }];
  });
}

/** Maps items with at most `limit` calls in flight, keeping the input order. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
