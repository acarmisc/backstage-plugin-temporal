/*
 * Copyright 2026 The Backstage Temporal plugin authors
 * SPDX-License-Identifier: Apache-2.0
 */

import type { TemporalHistoryEvent } from '@acarmisc/backstage-plugin-temporal-common';
import { buildTimeline } from './timeline';

const T0 = Date.parse('2026-11-16T10:00:00Z');
const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString();
const ev = (
  eventId: number,
  seconds: number,
  eventType: string,
  attributes: Record<string, unknown> = {},
  summary?: string,
): TemporalHistoryEvent => ({ eventId, eventTime: at(seconds), eventType, attributes, summary });

describe('buildTimeline', () => {
  it('shares one row between the polls of one step', () => {
    const events = [
      ev(5, 0, 'ActivityTaskScheduled', { activityId: 'a', activityType: { name: 'review' } }, 'Review MR !42'),
      ev(6, 1, 'ActivityTaskStarted', { scheduledEventId: 5 }),
      ev(7, 10, 'ActivityTaskCompleted', { scheduledEventId: 5 }),
      ev(8, 10, 'TimerStarted', { timerId: 't' }),
      ev(9, 70, 'TimerFired', { startedEventId: 8 }),
      ev(10, 70, 'ActivityTaskScheduled', { activityId: 'b', activityType: { name: 'review' } }, 'Review MR !42'),
      ev(11, 71, 'ActivityTaskStarted', { scheduledEventId: 10 }),
      ev(12, 80, 'ActivityTaskFailed', { scheduledEventId: 10 }),
    ];
    const { rows } = buildTimeline(events, [], 'RUNNING');
    expect(rows.map(r => [r.name, r.kind, r.bars.length])).toEqual([
      ['Review MR !42', 'activity', 2],
      ['timer', 'timer', 1],
    ]);
    expect(rows[0].bars.map(b => b.state)).toEqual(['ok', 'failed']);
  });

  it('starts the bar at the schedule and splits off the queue wait before the start', () => {
    const events = [
      ev(5, 0, 'ActivityTaskScheduled', { activityId: 'a', activityType: { name: 'build' } }),
      ev(6, 4, 'ActivityTaskStarted', { scheduledEventId: 5 }),
      ev(7, 16, 'ActivityTaskCompleted', { scheduledEventId: 5 }),
    ];
    const [bar] = buildTimeline(events, [], 'COMPLETED').rows[0].bars;
    expect(bar).toMatchObject({ scheduled: T0, started: T0 + 4000, end: T0 + 16000, state: 'ok' });
  });

  it('extends a running step to now, and leaves work that has not started without a start', () => {
    const now = T0 + 90_000;
    const events = [
      ev(5, 0, 'ActivityTaskScheduled', { activityId: 'run', activityType: { name: 'run' } }),
      ev(8, 30, 'ActivityTaskScheduled', { activityId: 'wait', activityType: { name: 'wait' } }),
    ];
    const pending = [
      { activityId: 'run', state: 'started' as const, attempt: 1, lastStartedTime: at(5) },
      { activityId: 'wait', state: 'scheduled' as const, attempt: 1 },
    ];
    const { rows, end } = buildTimeline(events, pending, 'RUNNING', now);
    const [run, wait] = [rows[0].bars[0], rows[1].bars[0]];
    expect(run).toMatchObject({ state: 'running', started: T0 + 5000, end: now });
    expect(wait).toMatchObject({ state: 'pending', started: undefined, end: now });
    expect(end).toBe(now);
  });

  it('reports the attempt of a step that is being retried', () => {
    const events = [ev(5, 0, 'ActivityTaskScheduled', { activityId: 'r', activityType: { name: 'publish' } })];
    const [bar] = buildTimeline(events, [{ activityId: 'r', state: 'scheduled', attempt: 3 }], 'RUNNING', T0 + 60_000).rows[0].bars;
    expect(bar).toMatchObject({ state: 'retrying', attempt: 3 });
  });

  it('ends cancelled work at the last event of a closed run, not at now', () => {
    const events = [
      ev(5, 0, 'ActivityTaskScheduled', { activityId: 'a', activityType: { name: 'a' } }),
      ev(6, 20, 'TimerStarted', { timerId: 't' }),
      ev(7, 40, 'WorkflowExecutionTerminated'),
    ];
    const { rows, end } = buildTimeline(events, [], 'TERMINATED', T0 + 600_000);
    expect(rows.flatMap(r => r.bars).map(b => [b.state, b.end])).toEqual([
      ['cancelled', T0 + 40_000],
      ['cancelled', T0 + 40_000],
    ]);
    expect(end).toBe(T0 + 40_000);
  });

  it('draws child workflows and timers as rows of their own, with the timer started when scheduled', () => {
    const events = [
      ev(3, 0, 'ChildWorkflowExecutionInitiated', { workflowType: { name: 'child' } }),
      ev(4, 2, 'ChildWorkflowExecutionStarted', { initiatedEventId: 3 }),
      ev(5, 5, 'TimerStarted', { timerId: 't' }, 'Attendi'),
      ev(6, 9, 'TimerFired', { startedEventId: 5 }),
    ];
    const { rows } = buildTimeline(events, [], 'COMPLETED');
    expect(rows.map(r => [r.kind, r.name])).toEqual([
      ['child', 'child'],
      ['timer', 'Attendi'],
    ]);
    expect(rows[1].bars[0]).toMatchObject({ started: T0 + 5000, end: T0 + 9000, state: 'ok' });
  });

  it('spans the axis over every bar, and gives an empty history a usable axis', () => {
    const events = [
      ev(5, 10, 'ActivityTaskScheduled', { activityId: 'a', activityType: { name: 'a' } }),
      ev(6, 25, 'ActivityTaskCompleted', { scheduledEventId: 5 }),
    ];
    expect(buildTimeline(events, [], 'COMPLETED')).toMatchObject({ start: T0 + 10_000, end: T0 + 25_000 });

    const empty = buildTimeline([ev(1, 0, 'WorkflowExecutionStarted')], [], 'RUNNING', T0);
    expect(empty.rows).toEqual([]);
    expect(empty.end).toBeGreaterThan(empty.start);
  });
});
