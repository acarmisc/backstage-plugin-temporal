/*
 * Copyright 2026 The Backstage Temporal plugin authors
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  PendingActivitySummary,
  RunStatus,
  StageState,
  TemporalHistoryEvent,
  WorkflowGraph,
  WorkflowNode,
} from '@acarmisc/backstage-plugin-temporal-common';

export interface HistoryGraph {
  graph: WorkflowGraph;
  /** State per node id, for WorkflowDiagram. */
  states: Record<string, StageState>;
}

export const OK = new Set(['ActivityTaskCompleted', 'ChildWorkflowExecutionCompleted', 'TimerFired']);
export const FAILED = new Set([
  'ActivityTaskFailed',
  'ActivityTaskTimedOut',
  'ChildWorkflowExecutionFailed',
  'ChildWorkflowExecutionTimedOut',
]);
export const WARN = new Set([
  'ActivityTaskCanceled',
  'ChildWorkflowExecutionCanceled',
  'ChildWorkflowExecutionTerminated',
  'TimerCanceled',
]);
export const STARTED = new Set(['ActivityTaskStarted', 'ChildWorkflowExecutionStarted']);

const text = (value: unknown): string | undefined =>
  typeof value === 'string' || typeof value === 'number' ? String(value) : undefined;
const typeName = (value: unknown): string | undefined =>
  typeof value === 'object' && value !== null && 'name' in value ? text(value.name) : undefined;

/** The id of the event that a later event refers to, if any. */
export function openerRef(event: TemporalHistoryEvent): string | undefined {
  const a = event.attributes;
  return text(a.scheduledEventId ?? a.initiatedEventId ?? a.startedEventId);
}

/**
 * The node an event opens, or undefined for events that do not start a unit of work.
 * A summary (user metadata of the step) is the main label; the type is the detail.
 */
export function nodeOpenedBy(event: TemporalHistoryEvent): WorkflowNode | undefined {
  const a = event.attributes;
  switch (event.eventType) {
    case 'ActivityTaskScheduled': {
      // Prefixed by kind so an activity id can never collide with an event id of another node.
      const activityId = text(a.activityId) ?? String(event.eventId);
      const type = typeName(a.activityType) ?? 'activity';
      return {
        id: `activity-${activityId}`,
        kind: 'activity',
        label: event.summary ?? type,
        detail: event.summary ? type : text(a.activityId) && `#${a.activityId}`,
      };
    }
    case 'StartChildWorkflowExecutionInitiated':
    case 'ChildWorkflowExecutionInitiated':
      return {
        id: `child-${event.eventId}`,
        kind: 'child',
        label: event.summary ?? typeName(a.workflowType) ?? 'child workflow',
      };
    case 'TimerStarted':
      return { id: `timer-${event.eventId}`, kind: 'timer', label: event.summary ?? 'timer', detail: text(a.timerId) };
    default:
      return undefined;
  }
}

/** A run that has ended: work without an outcome was cancelled, not still pending. */
export const isClosed = (status?: RunStatus) => status !== undefined && status !== 'RUNNING' && status !== 'UNKNOWN';

/** The state of an activity that has not closed, from the backend's pending list. */
function openActivityState(pending: PendingActivitySummary): StageState {
  // A retry waiting for its backoff is `scheduled` again, with a higher attempt.
  if (pending.attempt > 1) return 'retrying';
  return pending.state === 'scheduled' ? 'pending' : 'running';
}

function stateOf(
  node: WorkflowNode,
  later: string[],
  open: PendingActivitySummary | undefined,
  closed: boolean,
): StageState {
  if (later.some(type => OK.has(type))) return 'ok';
  if (later.some(type => FAILED.has(type))) return 'failed';
  if (later.some(type => WARN.has(type))) return 'warn';
  if (closed) return 'cancelled';
  if (open) return openActivityState(open);
  // A timer has no "started" event of its own: it is running until it fires.
  if (node.kind === 'timer' || later.some(type => STARTED.has(type))) return 'running';
  return 'pending';
}

/**
 * Turns a workflow history into a sequential graph of its activities, child
 * workflows and timers. Sequential because history order is the only order
 * the events give us; parallel branches show as a chain.
 *
 * Temporal writes `ActivityTaskStarted` only when an activity closes, so an
 * activity in flight is known from `pending` (the backend's live list). The
 * run status turns work without an outcome into `cancelled` once the run has ended.
 */
export function buildHistoryGraph(
  events: TemporalHistoryEvent[],
  pending: PendingActivitySummary[] = [],
  runStatus?: RunStatus,
): HistoryGraph {
  const nodes: WorkflowNode[] = [];
  const nodeOpenedAt = new Map<string, string>(); // opening event id -> node id
  for (const event of events) {
    const node = nodeOpenedBy(event);
    if (node) {
      nodes.push(node);
      nodeOpenedAt.set(String(event.eventId), node.id);
    }
  }

  // Later events point back at the event that opened them.
  const later = new Map<string, string[]>();
  for (const event of events) {
    const ref = openerRef(event);
    const id = ref === undefined ? undefined : nodeOpenedAt.get(ref);
    if (id) later.set(id, [...(later.get(id) ?? []), event.eventType]);
  }

  const open = new Map(pending.map(p => [`activity-${p.activityId}`, p]));
  const closed = isClosed(runStatus);
  const states: Record<string, StageState> = {};
  for (const node of nodes) states[node.id] = stateOf(node, later.get(node.id) ?? [], open.get(node.id), closed);

  const edges = nodes.slice(1).map((node, i) => ({ from: nodes[i].id, to: node.id }));
  return { graph: { id: 'history', name: 'history', nodes, edges }, states };
}
