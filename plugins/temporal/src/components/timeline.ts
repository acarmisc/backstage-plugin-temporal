/*
 * Copyright 2026 The Backstage Temporal plugin authors
 * SPDX-License-Identifier: Apache-2.0
 */

import type { PendingActivitySummary, RunStatus, StageState, TemporalHistoryEvent } from '@acarmisc/backstage-plugin-temporal-common';
import { buildHistoryGraph, FAILED, isClosed, nodeOpenedBy, openerRef, OK, STARTED, WARN } from './historyGraph';

/** One activity, child workflow or timer, from the moment it was scheduled to the moment it closed. */
export interface TimelineBar {
  nodeId: string;
  name: string;
  kind: string;
  state: StageState;
  /** Epoch ms when the step was scheduled. The bar starts here. */
  scheduled: number;
  /** Epoch ms a worker picked it up. Undefined while it waits in the queue. */
  started?: number;
  /** Epoch ms it closed; `now` while it is still open. */
  end: number;
  /** Attempt number, 1 for a first try. */
  attempt: number;
}

/** Everything that ran as the same step, e.g. each poll of "Review MR !42". */
export interface TimelineRow {
  key: string;
  name: string;
  kind: string;
  bars: TimelineBar[];
}

export interface Timeline {
  rows: TimelineRow[];
  /** The shared time axis, epoch ms. */
  start: number;
  end: number;
}

interface Unit {
  scheduled: number;
  started?: number;
  closed?: number;
  attempt: number;
}

const millis = (iso: string | undefined) => (iso ? Date.parse(iso) : Number.NaN);

/**
 * Rows of bars for the timeline tab. Steps with the same name share a row, so the
 * polls of a workflow show as several bars on one line. Events without a usable
 * time are left out. Open work ends at `now`; work without an outcome in a closed
 * run ends with the run's last event.
 */
export function buildTimeline(
  events: TemporalHistoryEvent[],
  pending: PendingActivitySummary[] = [],
  runStatus?: RunStatus,
  now = Date.now(),
): Timeline {
  const history = buildHistoryGraph(events, pending, runStatus);
  const nodeAt = new Map<string, string>(); // opening event id -> node id
  const units = new Map<string, Unit>();
  let lastEvent = Number.NEGATIVE_INFINITY;
  for (const event of events) {
    const at = millis(event.eventTime);
    if (!Number.isNaN(at)) lastEvent = Math.max(lastEvent, at);
    const node = nodeOpenedBy(event);
    if (node && !Number.isNaN(at)) {
      nodeAt.set(String(event.eventId), node.id);
      units.set(node.id, { scheduled: at, attempt: 1 });
    }
  }

  for (const event of events) {
    const ref = openerRef(event);
    const unit = ref === undefined ? undefined : units.get(nodeAt.get(ref) ?? '');
    if (!unit) continue;
    const at = millis(event.eventTime);
    if (STARTED.has(event.eventType) && unit.started === undefined) unit.started = at;
    if ((OK.has(event.eventType) || FAILED.has(event.eventType) || WARN.has(event.eventType)) && unit.closed === undefined) {
      unit.closed = at;
    }
    const attempt = Number(event.attributes.attempt);
    if (Number.isFinite(attempt)) unit.attempt = Math.max(unit.attempt, attempt);
  }

  for (const p of pending) {
    const unit = units.get(`activity-${p.activityId}`);
    if (!unit) continue;
    unit.attempt = Math.max(unit.attempt, p.attempt);
    const started = millis(p.lastStartedTime);
    if (p.state !== 'scheduled' && !Number.isNaN(started)) unit.started = started;
  }

  const open = !isClosed(runStatus);
  const bars: TimelineBar[] = [];
  for (const node of history.graph.nodes) {
    const unit = units.get(node.id);
    if (!unit) continue;
    const started = node.kind === 'timer' ? unit.scheduled : unit.started;
    const end = unit.closed ?? (open ? now : lastEvent);
    bars.push({
      nodeId: node.id,
      name: node.label,
      kind: node.kind,
      state: history.states[node.id] ?? 'pending',
      scheduled: unit.scheduled,
      started,
      end: Math.max(end, unit.scheduled),
      attempt: unit.attempt,
    });
  }
  bars.sort((a, b) => a.scheduled - b.scheduled);

  const rows = new Map<string, TimelineRow>();
  for (const bar of bars) {
    const key = `${bar.kind}:${bar.name}`;
    const row = rows.get(key) ?? { key, name: bar.name, kind: bar.kind, bars: [] };
    row.bars.push(bar);
    rows.set(key, row);
  }

  const start = bars.length ? bars[0].scheduled : now;
  const end = bars.reduce((latest, bar) => Math.max(latest, bar.end), start);
  return { rows: [...rows.values()], start, end: end > start ? end : start + 1000 };
}
