/*
 * Copyright 2026 The Backstage Temporal plugin authors
 * SPDX-License-Identifier: Apache-2.0
 */

import type { PendingActivitySummary, TemporalHistoryEvent } from '@acarmisc/backstage-plugin-temporal-common';
import { buildHistoryGraph } from './historyGraph';

const ev = (
  eventId: number,
  eventType: string,
  attributes: Record<string, unknown> = {},
  summary?: string,
): TemporalHistoryEvent => ({
  eventId,
  eventTime: '2026-01-01T00:00:00Z',
  eventType,
  attributes,
  summary,
});
const pendingOf = (activityId: string, state: PendingActivitySummary['state'], attempt = 1): PendingActivitySummary => ({
  activityId,
  state,
  attempt,
});

describe('buildHistoryGraph', () => {
  it('draws one activity node per scheduled activity, chained in order', () => {
    const { graph } = buildHistoryGraph([
      ev(1, 'WorkflowExecutionStarted'),
      ev(5, 'ActivityTaskScheduled', { activityId: 'a1', activityType: { name: 'fetch' } }),
      ev(9, 'ActivityTaskScheduled', { activityId: 'a2', activityType: { name: 'publish' } }),
    ]);
    expect(graph.nodes.map(n => [n.label, n.kind])).toEqual([
      ['fetch', 'activity'],
      ['publish', 'activity'],
    ]);
    expect(graph.edges).toEqual([{ from: 'activity-a1', to: 'activity-a2' }]);
  });

  it('colours each activity by the event that closes it', () => {
    const { states } = buildHistoryGraph([
      ev(5, 'ActivityTaskScheduled', { activityId: 'ok', activityType: { name: 'a' } }),
      ev(6, 'ActivityTaskStarted', { scheduledEventId: 5 }),
      ev(7, 'ActivityTaskCompleted', { scheduledEventId: 5 }),
      ev(8, 'ActivityTaskScheduled', { activityId: 'bad', activityType: { name: 'b' } }),
      ev(9, 'ActivityTaskStarted', { scheduledEventId: 8 }),
      ev(10, 'ActivityTaskFailed', { scheduledEventId: 8 }),
      ev(11, 'ActivityTaskScheduled', { activityId: 'run', activityType: { name: 'c' } }),
      ev(12, 'ActivityTaskStarted', { scheduledEventId: 11 }),
      ev(13, 'ActivityTaskScheduled', { activityId: 'wait', activityType: { name: 'd' } }),
    ]);
    expect(states).toEqual({
      'activity-ok': 'ok',
      'activity-bad': 'failed',
      'activity-run': 'running',
      'activity-wait': 'pending',
    });
  });

  it('adds child workflows and timers as nodes', () => {
    const { graph, states } = buildHistoryGraph([
      ev(3, 'ChildWorkflowExecutionInitiated', { workflowType: { name: 'child' } }),
      ev(4, 'ChildWorkflowExecutionStarted', { initiatedEventId: 3 }),
      ev(5, 'TimerStarted', { timerId: 't1' }),
      ev(6, 'TimerFired', { startedEventId: 5 }),
    ]);
    expect(graph.nodes.map(n => n.kind)).toEqual(['child', 'timer']);
    expect(states).toEqual({ 'child-3': 'running', 'timer-5': 'ok' });
  });

  it('has no nodes for a history without activities, children or timers', () => {
    expect(buildHistoryGraph([ev(1, 'WorkflowExecutionStarted')]).graph.nodes).toEqual([]);
  });

  it('labels activities and timers with their summary, and the activity type as the detail', () => {
    const { graph } = buildHistoryGraph([
      ev(5, 'ActivityTaskScheduled', { activityId: '1', activityType: { name: 'review' } }, 'Review MR !42'),
      ev(9, 'TimerStarted', { timerId: 't' }, 'Attendi 5 min'),
      ev(11, 'ActivityTaskScheduled', { activityId: '2', activityType: { name: 'fetch' } }),
    ]);
    expect(graph.nodes.map(n => [n.label, n.detail])).toEqual([
      ['Review MR !42', 'review'],
      ['Attendi 5 min', 't'],
      ['fetch', '#2'],
    ]);
  });

  describe('work in flight', () => {
    const scheduled = ev(5, 'ActivityTaskScheduled', { activityId: '1', activityType: { name: 'run' } });

    it('is running when the backend reports it started', () => {
      const { states } = buildHistoryGraph([scheduled], [pendingOf('1', 'started')], 'RUNNING');
      expect(states['activity-1']).toBe('running');
    });

    it('is pending while it waits for a worker', () => {
      const { states } = buildHistoryGraph([scheduled], [pendingOf('1', 'scheduled')], 'RUNNING');
      expect(states['activity-1']).toBe('pending');
    });

    it('is retrying from the second attempt, also while it waits for the backoff', () => {
      const started = buildHistoryGraph([scheduled], [pendingOf('1', 'started', 2)], 'RUNNING');
      const backoff = buildHistoryGraph([scheduled], [pendingOf('1', 'scheduled', 3)], 'RUNNING');
      expect(started.states['activity-1']).toBe('retrying');
      expect(backoff.states['activity-1']).toBe('retrying');
    });

    it('stays pending without pending information, as before the backend sent it', () => {
      expect(buildHistoryGraph([scheduled]).states['activity-1']).toBe('pending');
    });

    it('is cancelled in a run that has closed, but keeps the outcome of work that finished', () => {
      const events = [
        scheduled,
        ev(6, 'ActivityTaskCompleted', { scheduledEventId: 5 }),
        ev(7, 'ActivityTaskScheduled', { activityId: '2', activityType: { name: 'publish' } }),
        ev(8, 'TimerStarted', { timerId: 't' }),
      ];
      const { states } = buildHistoryGraph(events, [], 'TERMINATED');
      expect(states).toEqual({ 'activity-1': 'ok', 'activity-2': 'cancelled', 'timer-8': 'cancelled' });
    });

    it('keeps a timer running while the run is open, and fired timers are ok', () => {
      const events = [ev(8, 'TimerStarted', { timerId: 't' }), ev(9, 'TimerFired', { startedEventId: 8 })];
      expect(buildHistoryGraph(events, [], 'RUNNING').states).toEqual({ 'timer-8': 'ok' });
      expect(buildHistoryGraph([events[0]], [], 'RUNNING').states).toEqual({ 'timer-8': 'running' });
    });
  });
});
