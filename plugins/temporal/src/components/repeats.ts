/*
 * Copyright 2026 The Backstage Temporal plugin authors
 * SPDX-License-Identifier: Apache-2.0
 */

import type { StageState, WorkflowNode } from '@acarmisc/backstage-plugin-temporal-common';
import type { HistoryGraph } from './historyGraph';

/** Longest cycle looked for, in steps: an activity and its timer make two. */
export const MAX_CYCLE = 8;

/** `count` repetitions of a cycle of `period` steps, covering `keys[from, to)`. */
export interface Repeat {
  from: number;
  to: number;
  period: number;
  count: number;
}

/**
 * The cycle of steps that repeats from `from`, if it repeats at least twice in full.
 * The longest stretch wins; on a tie the shorter cycle does.
 */
function cycleAt(keys: readonly string[], from: number): Repeat | undefined {
  let best: Repeat | undefined;
  for (let period = 1; period <= MAX_CYCLE && from + period <= keys.length; period++) {
    let to = from + period;
    while (to < keys.length && keys[to] === keys[to - period]) to++;
    const length = to - from;
    const full = Math.floor(length / period);
    if (full >= 2 && (!best || length > best.to - best.from)) {
      // The last cycle may be cut short by the end of the run: it still counts, as it is running.
      best = { from, to, period, count: Math.ceil(length / period) };
    }
  }
  return best;
}

/**
 * Finds the stretches of `keys` that repeat one short cycle, e.g. "review, timer"
 * thirty times while a workflow polls. Equal keys are the same step, so different
 * summaries never merge. Scans left to right; each position costs at most MAX_CYCLE
 * comparisons, and a found stretch is skipped, so the whole pass is linear in practice.
 */
export function findRepeats(keys: readonly string[]): Repeat[] {
  const repeats: Repeat[] = [];
  let i = 0;
  while (i < keys.length) {
    const found = cycleAt(keys, i);
    if (found) {
      repeats.push(found);
      i = found.to;
    } else {
      i += 1;
    }
  }
  return repeats;
}

/** A timer is the same step whatever its label; other steps are told apart by kind and label. */
const keyOf = (node: WorkflowNode) => (node.kind === 'timer' ? 'timer' : `${node.kind}:${node.label}`);

/**
 * The diagram node of one stretch: labelled with the cycle's steps, detailed with the
 * count and the failures inside the stretch.
 */
function groupNode(history: HistoryGraph, { from, to, period, count }: Repeat): WorkflowNode {
  const { nodes } = history.graph;
  const cycle = nodes.slice(from, from + period).filter(n => n.kind !== 'timer');
  const work = nodes.slice(from, to).filter(n => n.kind !== 'timer');
  const failed = work.filter(n => history.states[n.id] === 'failed').length;
  return {
    id: `repeat-${nodes[from].id}`,
    kind: cycle[0]?.kind ?? 'timer',
    label: cycle.map(n => n.label).join(' → ') || 'timer',
    detail: `×${count}${failed > 0 ? `, ${failed} failed` : ''}`,
  };
}

/**
 * The diagram with each stretch of repeated steps folded into one node, as
 * `findRepeats` finds them. A folded node takes the state of its latest work step.
 * The events table still lists every event.
 */
export function collapseRepeats(history: HistoryGraph): HistoryGraph {
  const { nodes } = history.graph;
  const repeats = new Map(findRepeats(nodes.map(keyOf)).map(r => [r.from, r]));
  const states: Record<string, StageState> = {};
  const folded: WorkflowNode[] = [];
  let i = 0;
  while (i < nodes.length) {
    const repeat = repeats.get(i);
    const to = repeat ? repeat.to : i + 1;
    const node = repeat ? groupNode(history, repeat) : nodes[i];
    const latest = nodes.slice(i, to).filter(n => n.kind !== 'timer').pop() ?? nodes[to - 1];
    const state = history.states[latest.id];
    if (state) states[node.id] = state;
    folded.push(node);
    i = to;
  }
  const edges = folded.slice(1).map((node, k) => ({ from: folded[k].id, to: node.id }));
  return { graph: { ...history.graph, nodes: folded, edges }, states };
}
