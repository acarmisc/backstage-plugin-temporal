/*
 * Copyright 2026 The Backstage Temporal plugin authors
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  RunStatus,
  StageRunState,
  StageState,
  TemporalHistoryEvent,
  WorkflowGraph,
} from '@acarmisc/backstage-plugin-temporal-common';

// Minimal structural view of Temporal history events. Kept loose so the
// derivation is testable without the SDK's protobuf classes.
export interface Payloads {
  payloads?: ReadonlyArray<{ data?: Uint8Array | string | null } | null> | null;
}

export interface HistoryEvent {
  eventId?: unknown;
  workflowExecutionStartedEventAttributes?: {
    input?: Payloads | null;
  } | null;
  workflowExecutionCompletedEventAttributes?: {
    result?: Payloads | null;
  } | null;
  workflowExecutionFailedEventAttributes?: {
    failure?: { message?: string | null } | null;
  } | null;
  activityTaskScheduledEventAttributes?: {
    activityId?: string;
    input?: Payloads | null;
  } | null;
  activityTaskStartedEventAttributes?: { scheduledEventId?: unknown } | null;
  activityTaskCompletedEventAttributes?: {
    scheduledEventId?: unknown;
    result?: Payloads | null;
  } | null;
  activityTaskFailedEventAttributes?: {
    scheduledEventId?: unknown;
    failure?: { message?: string | null } | null;
  } | null;
  activityTaskTimedOutEventAttributes?: {
    scheduledEventId?: unknown;
    failure?: { message?: string | null } | null;
  } | null;
  activityTaskCanceledEventAttributes?: { scheduledEventId?: unknown } | null;
}

/** A pending activity attempt, from DescribeWorkflowExecution. */
export interface PendingActivity {
  activityId?: string;
  attempt?: number;
  lastFailure?: { message?: string | null } | null;
}

/** What a kbflow activity returns: `{stage, status, exit, seconds, tail}`. */
interface ActivityResult {
  status?: string;
  exit?: number | null;
  seconds?: number;
  tail?: string;
}

/** Reads the first payload as JSON. Undefined when it is missing or not JSON. */
export function decodeFirstPayload(payloads: Payloads | null | undefined): unknown {
  const data = payloads?.payloads?.[0]?.data;
  if (data === undefined || data === null) {
    return undefined;
  }
  const text = typeof data === 'string' ? data : Buffer.from(data).toString('utf8');
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

// Temporal event ids are Longs or numbers: compare them as strings.
const idOf = (value: unknown) => String(value);

/** Structural view of a protobuf Timestamp. `seconds` is a Long (or a number). */
export interface TimestampLike {
  seconds?: unknown;
  nanos?: number | null;
}

export function timestampDate(ts: TimestampLike): Date {
  return new Date(Number(String(ts.seconds ?? 0)) * 1000 + Math.floor((ts.nanos ?? 0) / 1e6));
}

/** Workflow input (its first argument) from the WorkflowExecutionStarted event. */
export function workflowInputOf(history: HistoryEvent[]): unknown {
  const started = history.find(event => event.workflowExecutionStartedEventAttributes);
  return decodeFirstPayload(started?.workflowExecutionStartedEventAttributes?.input);
}

function stageNameOf(input: Payloads | null | undefined): string | undefined {
  const stage = decodeFirstPayload(input) as { name?: unknown } | undefined;
  return typeof stage?.name === 'string' ? stage.name : undefined;
}

export function workflowStatusOf(name: string | undefined): RunStatus {
  switch (name) {
    case 'RUNNING':
    case 'COMPLETED':
    case 'FAILED':
    case 'CANCELED':
    case 'TERMINATED':
    case 'CONTINUED_AS_NEW':
    case 'TIMED_OUT':
      return name;
    case 'CANCELLED': // SDK spelling of CANCELED
      return 'CANCELED';
    default:
      return 'UNKNOWN';
  }
}

export interface DeriveInput {
  /** Stage names in declaration order. Used only by the positional fallback. */
  stages: string[];
  /** Stages that may fail without stopping the run (graph `optional`). */
  optional?: ReadonlySet<string>;
  /** Stages that wait for an approval signal before running (graph `gate`). */
  gates?: ReadonlySet<string>;
  history: HistoryEvent[];
  pending?: PendingActivity[];
  workflowStatus: RunStatus;
}

interface Attempt {
  stage: string;
  scheduledId: string;
  activityId?: string;
  started: boolean;
  result?: ActivityResult;
  failure?: string;
  canceled?: boolean;
}

const FINISHED: RunStatus[] = [
  'COMPLETED',
  'FAILED',
  'CANCELED',
  'TERMINATED',
  'TIMED_OUT',
  'CONTINUED_AS_NEW',
];

/**
 * Derives the state of every stage from the history of a run.
 *
 * Activities are matched to stages by the stage name in their input
 * (`input[0].name`), never by position, because a DAG runs activities in a
 * different order from the stage list. Position is used only when the payloads
 * are not readable JSON (a custom data converter); the result then carries
 * `degraded: 'positional-association'`.
 */
export function deriveStages(input: DeriveInput): {
  stages: StageRunState[];
  degraded?: 'positional-association';
} {
  // Pass 1: one attempt per ActivityTaskScheduled, named by its stage.
  const scheduled: Array<{
    scheduledId: string;
    activityId?: string;
    stage?: string;
  }> = [];
  for (const event of input.history) {
    const attrs = event.activityTaskScheduledEventAttributes;
    if (attrs) {
      scheduled.push({
        scheduledId: idOf(event.eventId),
        activityId: attrs.activityId,
        stage: stageNameOf(attrs.input),
      });
    }
  }

  let degraded: 'positional-association' | undefined;
  const attempts = new Map<string, Attempt>();
  scheduled.forEach((entry, index) => {
    let stage = entry.stage;
    if (stage === undefined) {
      degraded = 'positional-association';
      stage = input.stages[index];
    }
    if (stage !== undefined) {
      attempts.set(entry.scheduledId, {
        stage,
        scheduledId: entry.scheduledId,
        activityId: entry.activityId,
        started: false,
      });
    }
  });

  // Pass 2: outcomes, linked to their ActivityTaskScheduled event.
  for (const event of input.history) {
    const started = event.activityTaskStartedEventAttributes;
    const completed = event.activityTaskCompletedEventAttributes;
    const failed = event.activityTaskFailedEventAttributes;
    const timedOut = event.activityTaskTimedOutEventAttributes;
    const canceled = event.activityTaskCanceledEventAttributes;
    const outcome = started ?? completed ?? failed ?? timedOut ?? canceled;
    const attempt = outcome && attempts.get(idOf(outcome.scheduledEventId));
    if (!attempt) {
      continue;
    }
    if (started) {
      attempt.started = true;
    } else if (completed) {
      attempt.result = decodeFirstPayload(completed.result) as ActivityResult | undefined;
    } else if (canceled) {
      attempt.canceled = true;
    } else {
      const message = (failed ?? timedOut)?.failure?.message;
      attempt.failure = message ?? (timedOut ? 'timed out' : 'failed');
    }
  }

  // A stage runs once per workflow; keep the latest attempt if there are several.
  const latest = new Map<string, Attempt>();
  for (const attempt of attempts.values()) {
    const current = latest.get(attempt.stage);
    if (!current || Number(attempt.scheduledId) > Number(current.scheduledId)) {
      latest.set(attempt.stage, attempt);
    }
  }

  const pendingByActivity = new Map<string, PendingActivity>();
  for (const pending of input.pending ?? []) {
    if (pending.activityId) {
      pendingByActivity.set(pending.activityId, pending);
    }
  }

  const finished = FINISHED.includes(input.workflowStatus);
  const stages = input.stages.map((stage): StageRunState => {
    const attempt = latest.get(stage);
    const pending = attempt?.activityId
      ? pendingByActivity.get(attempt.activityId)
      : undefined;
    const base = {
      stage,
      optional: input.optional?.has(stage) ?? false,
    };

    if (attempt?.result) {
      // A kbflow result can report its own failure: that must not read as ok.
      let state: StageState = 'ok';
      if (attempt.result.status === 'warn') state = 'warn';
      if (attempt.result.status === 'failed') state = 'failed';
      return {
        ...base,
        state,
        exit: attempt.result.exit,
        seconds: attempt.result.seconds,
        tail: attempt.result.tail,
      };
    }
    if (attempt?.failure !== undefined) {
      return { ...base, state: 'failed', error: attempt.failure };
    }
    // The run closed before the activity reported: it was cut short, not still running.
    if (attempt && (attempt.canceled || finished)) {
      return { ...base, state: 'cancelled' };
    }
    if (attempt && pending && (pending.attempt ?? 1) > 1) {
      return {
        ...base,
        state: 'retrying',
        attempt: pending.attempt,
        error: pending.lastFailure?.message ?? undefined,
      };
    }
    if (attempt) {
      return { ...base, state: 'running', attempt: pending?.attempt };
    }
    const state: StageState =
      !finished && input.gates?.has(stage) ? 'waiting-approval' : 'pending';
    return { ...base, state };
  });

  return { stages, degraded };
}

/** Stage names of a graph, in declaration order. */
export function stageNamesOf(graph: WorkflowGraph | undefined): string[] {
  return graph?.nodes.map(node => node.id) ?? [];
}

const WITHHELD = '[withheld: needs temporal.run.read]';

/**
 * One history event: its type is the attribute key without `EventAttributes`
 * (`activityTaskScheduledEventAttributes` gives `ActivityTaskScheduled`).
 */
export function toHistoryEvent(event: object, includePayloads: boolean): TemporalHistoryEvent {
  const record = event as Record<string, unknown>;
  const key = Object.keys(record).find(name => name.endsWith('EventAttributes') && record[name]) ?? '';
  const type = key.slice(0, -'EventAttributes'.length);
  // The summary is the user metadata of an activity or timer: a payload, so it is withheld without payloads.
  const metadata = record.userMetadata as { summary?: { data?: Uint8Array | string | null } | null } | null | undefined;
  const decoded = includePayloads
    ? decodeFirstPayload({ payloads: [metadata?.summary ?? null] })
    : undefined;
  return {
    eventId: Number(String(record.eventId)),
    eventTime: timestampDate(record.eventTime as TimestampLike).toISOString(),
    eventType: type.charAt(0).toUpperCase() + type.slice(1),
    attributes: (plainValue(record[key], includePayloads) ?? {}) as Record<string, unknown>,
    summary: typeof decoded === 'string' ? decoded : undefined,
  };
}

/** Plain JSON from decoded protobuf. Bytes are dropped; `key` picks timestamps out from durations. */
function plainValue(value: unknown, includePayloads: boolean, key = ''): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (ArrayBuffer.isView(value)) {
    return undefined; // raw bytes are not shown
  }
  if (Array.isArray(value)) {
    return value.map(item => plainValue(item, includePayloads));
  }
  if (typeof (value as { toNumber?: unknown }).toNumber === 'function') {
    return (value as { toNumber(): number }).toNumber(); // Long
  }
  const record = value as Record<string, unknown>;
  if (Array.isArray(record.payloads)) {
    return includePayloads
      ? record.payloads.map(payload => decodeFirstPayload({ payloads: [payload] }))
      : WITHHELD;
  }
  // Only `...Time` fields are timestamps; `...Timeout` and friends are durations.
  if (key.endsWith('Time') && 'seconds' in record && 'nanos' in record) {
    return timestampDate(record as TimestampLike).toISOString();
  }
  return Object.fromEntries(
    Object.entries(record)
      .map(([name, item]) => [name, plainValue(item, includePayloads, name)] as const)
      .filter(([, item]) => item !== undefined),
  );
}
