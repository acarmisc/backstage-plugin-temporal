/*
 * Copyright 2026 The Backstage Temporal plugin authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { render, screen, within } from '@testing-library/react';
import { barLabel, ExecutionTimeline } from './ExecutionTimeline';
import type { TimelineBar, Timeline } from './timeline';

const T0 = Date.parse('2026-11-16T10:00:00Z');
const bar = (over: Partial<TimelineBar>): TimelineBar => ({
  nodeId: 'activity-1',
  name: 'Review MR !42',
  kind: 'activity',
  state: 'ok',
  scheduled: T0,
  started: T0 + 4000,
  end: T0 + 16000,
  attempt: 1,
  ...over,
});

describe('barLabel', () => {
  it('names the step, its state, when it was scheduled, how long it took, the queue and the attempt', () => {
    const label = barLabel(bar({ state: 'retrying', attempt: 3, end: T0 + 16000 }));
    expect(label).toContain('Review MR !42, retrying, scheduled ');
    expect(label).toContain('duration 16s');
    expect(label).toContain('waited 4s');
    expect(label).toContain('attempt 3');
  });

  it('leaves out the queue and the attempt when there are none', () => {
    const label = barLabel(bar({ started: undefined, state: 'pending' }));
    expect(label).not.toContain('waited');
    expect(label).not.toContain('attempt');
  });
});

describe('ExecutionTimeline', () => {
  const timeline: Timeline = {
    start: T0,
    end: T0 + 120_000,
    rows: [
      {
        key: 'activity:Review MR !42',
        name: 'Review MR !42',
        kind: 'activity',
        bars: [
          bar({ nodeId: 'a1', end: T0 + 16000 }),
          bar({ nodeId: 'a2', scheduled: T0 + 60000, started: T0 + 61000, end: T0 + 70000, state: 'failed', attempt: 2 }),
          bar({ nodeId: 'a3', scheduled: T0 + 100000, started: T0 + 100000, end: T0 + 120000, state: 'running' }),
        ],
      },
      {
        key: 'timer:timer',
        name: 'timer',
        kind: 'timer',
        bars: [bar({ nodeId: 't1', name: 'timer', kind: 'timer', started: T0, end: T0 + 30000, state: 'cancelled' })],
      },
    ],
  };

  it('gives every bar a text label that names the state', () => {
    render(<ExecutionTimeline timeline={timeline} dark={false} />);
    const labels = screen.getAllByRole('img').map(el => el.getAttribute('aria-label'));
    expect(labels).toHaveLength(4);
    expect(labels[1]).toContain('failed');
    expect(labels[2]).toContain('running');
    expect(labels[3]).toContain('cancelled');
  });

  it('shows one line per step, with the number of polls, the retries and the failures in it', () => {
    render(<ExecutionTimeline timeline={timeline} dark={false} />);
    const region = screen.getByRole('region', { name: 'Timeline of steps' });
    expect(within(region).getByText('activity · ×3 · 1 retry')).toBeInTheDocument();
    expect(within(region).getByText('1 failed')).toBeInTheDocument();
    expect(within(region).getAllByText('timer')).toHaveLength(2); // the name and the kind
  });

  it('scrolls inside its own container', () => {
    render(<ExecutionTimeline timeline={timeline} dark />);
    expect(screen.getByRole('region', { name: 'Timeline of steps' })).toHaveStyle({ overflow: 'auto' });
  });

  it('says so when there is nothing to draw', () => {
    render(<ExecutionTimeline timeline={{ rows: [], start: T0, end: T0 + 1000 }} dark={false} />);
    expect(screen.getByText('No steps to draw.')).toBeInTheDocument();
  });
});
