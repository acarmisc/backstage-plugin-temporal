/*
 * Copyright 2026 The Backstage Temporal plugin authors
 * SPDX-License-Identifier: Apache-2.0
 */

import type { TemporalHistoryEvent, WorkflowNode } from '@acarmisc/backstage-plugin-temporal-common';
import { buildHistoryGraph, type HistoryGraph } from './historyGraph';
import { collapseRepeats, findRepeats } from './repeats';

const MR = 'Review MR !42';

describe('findRepeats', () => {
  it('finds nothing in steps that do not repeat', () => {
    expect(findRepeats(['a', 'b', 'c'])).toEqual([]);
    expect(findRepeats(['a', 'b', 'a', 'c'])).toEqual([]);
    expect(findRepeats(['a'])).toEqual([]);
  });

  it('folds one step repeated in a row', () => {
    expect(findRepeats(['x', 'a', 'a', 'a', 'y'])).toEqual([{ from: 1, to: 4, period: 1, count: 3 }]);
  });

  it('folds a short cycle, with its timer, thirty-one times', () => {
    const keys = Array.from({ length: 62 }, (_, i) => (i % 2 ? 'timer' : MR));
    expect(findRepeats(keys)).toEqual([{ from: 0, to: 62, period: 2, count: 31 }]);
  });

  it('counts a cycle cut short by the end of the run, which is still running', () => {
    expect(findRepeats(['a', 't', 'a', 't', 'a'])).toEqual([{ from: 0, to: 5, period: 2, count: 3 }]);
  });

  it('needs two full cycles', () => {
    expect(findRepeats(['a', 't', 'a'])).toEqual([]);
  });

  it('prefers the stretch that covers more steps, then the shorter cycle', () => {
    expect(findRepeats(['a', 'a', 'a', 'b', 'b'])).toEqual([
      { from: 0, to: 3, period: 1, count: 3 },
      { from: 3, to: 5, period: 1, count: 2 },
    ]);
  });

  it('keeps a repetition that sits between other steps apart from them', () => {
    expect(findRepeats(['x', 'a', 't', 'a', 't', 'y'])).toEqual([{ from: 1, to: 5, period: 2, count: 2 }]);
  });

  it('stays fast on a long history', () => {
    const keys = Array.from({ length: 2000 }, (_, i) => (i % 2 ? 'timer' : `step-${i % 4}`));
    const started = Date.now();
    const repeats = findRepeats(keys);
    expect(Date.now() - started).toBeLessThan(500);
    expect(repeats.reduce((sum, r) => sum + (r.to - r.from), 0)).toBe(2000);
  });
});

/** The history of a polling workflow: each round is the review, then a timer. */
function polling(rounds: number, failedRounds: number[] = [], running = false): HistoryGraph {
  const events: TemporalHistoryEvent[] = [];
  let id = 1;
  for (let round = 0; round < rounds; round++) {
    const activityId = `r${round}`;
    events.push({
      eventId: (id += 1),
      eventTime: '',
      eventType: 'ActivityTaskScheduled',
      attributes: { activityId, activityType: { name: 'review' } },
      summary: MR,
    });
    if (round < rounds - 1 || !running) {
      events.push({
        eventId: (id += 1),
        eventTime: '',
        eventType: failedRounds.includes(round) ? 'ActivityTaskFailed' : 'ActivityTaskCompleted',
        attributes: { scheduledEventId: id - 1 },
      });
    }
    if (round < rounds - 1) {
      events.push({ eventId: (id += 1), eventTime: '', eventType: 'TimerStarted', attributes: { timerId: 't' } });
      events.push({ eventId: (id += 1), eventTime: '', eventType: 'TimerFired', attributes: { startedEventId: id - 1 } });
    }
  }
  const pending = running ? [{ activityId: `r${rounds - 1}`, state: 'started' as const, attempt: 1 }] : [];
  return buildHistoryGraph(events, pending, 'RUNNING');
}

describe('collapseRepeats', () => {
  it('draws thirty-one polls as one node with the count and the latest state', () => {
    const history = polling(31);
    const { graph, states } = collapseRepeats(history);
    expect(graph.nodes).toHaveLength(1);
    expect(graph.nodes[0]).toMatchObject({ label: MR, kind: 'activity', detail: '×31' });
    expect(states[graph.nodes[0].id]).toBe('ok');
    expect(graph.edges).toEqual([]);
  });

  it('says how many polls failed, and keeps the state of the latest one', () => {
    const history = polling(31, [3, 20]);
    const { graph, states } = collapseRepeats(history);
    expect(graph.nodes[0].detail).toBe('×31, 2 failed');
    expect(states[graph.nodes[0].id]).toBe('ok');

    const failedLast = collapseRepeats(polling(5, [4]));
    expect(failedLast.graph.nodes[0].detail).toBe('×5, 1 failed');
    expect(failedLast.states[failedLast.graph.nodes[0].id]).toBe('failed');
  });

  it('colours the folded node by a latest poll that is still running', () => {
    const { graph, states } = collapseRepeats(polling(4, [], true));
    expect(states[graph.nodes[0].id]).toBe('running');
  });

  it('keeps different summaries as different steps, in order', () => {
    const events: TemporalHistoryEvent[] = [
      { eventId: 1, eventTime: '', eventType: 'ActivityTaskScheduled', attributes: { activityId: 'a', activityType: { name: 'fetch' } }, summary: 'Scarica' },
      { eventId: 2, eventTime: '', eventType: 'ActivityTaskCompleted', attributes: { scheduledEventId: 1 } },
      { eventId: 3, eventTime: '', eventType: 'ActivityTaskScheduled', attributes: { activityId: 'b', activityType: { name: 'publish' } }, summary: 'Pubblica' },
      { eventId: 4, eventTime: '', eventType: 'ActivityTaskCompleted', attributes: { scheduledEventId: 3 } },
    ];
    const { graph } = collapseRepeats(buildHistoryGraph(events));
    expect(graph.nodes.map(n => n.label)).toEqual(['Scarica', 'Pubblica']);
    expect(graph.edges).toEqual([{ from: graph.nodes[0].id, to: graph.nodes[1].id }]);
  });

  it('folds a cycle of two different steps, with the timer between them', () => {
    const node = (id: string, label: string): WorkflowNode => ({ id, label, kind: 'activity' });
    const timer: WorkflowNode = { id: 'timer-x', label: 'timer', kind: 'timer' };
    const history: HistoryGraph = {
      graph: {
        id: 'h',
        name: 'h',
        nodes: [
          node('a1', 'build'), timer, node('a2', 'test'), timer,
          node('a3', 'build'), timer, node('a4', 'test'), timer,
        ],
        edges: [],
      },
      states: { a1: 'ok', a2: 'ok', a3: 'ok', a4: 'failed' },
    };
    const { graph } = collapseRepeats(history);
    expect(graph.nodes).toHaveLength(1);
    expect(graph.nodes[0]).toMatchObject({ label: 'build → test', detail: '×2, 1 failed' });
  });
});
