/*
 * Copyright 2026 The Backstage Temporal plugin authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { formatDuration } from './format';
import { StageStateBadge, STAGE_COLORS } from './StatusBadge';
import type { Timeline, TimelineBar, TimelineRow } from './timeline';

const LABEL_WIDTH = 220;
const STATUS_WIDTH = 120;
const MIN_TRACK_WIDTH = 560;
const TICKS = 4;
// Steps that are still moving get stripes, so the bar is not only a colour.
const MOVING = new Set(['running', 'retrying']);

const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const seconds = (ms: number) => formatDuration(ms / 1000);

/** What a bar says, for screen readers and as a tooltip: name, state, start, duration, queue and attempts. */
export function barLabel(bar: TimelineBar): string {
  const parts = [bar.name, bar.state, `scheduled ${clock(bar.scheduled)}`, `duration ${seconds(bar.end - bar.scheduled)}`];
  if (bar.started !== undefined && bar.started > bar.scheduled) parts.push(`waited ${seconds(bar.started - bar.scheduled)}`);
  if (bar.attempt > 1) parts.push(`attempt ${bar.attempt}`);
  return parts.join(', ');
}

/** The first tick hangs off the left edge, the last one off the right edge, the others are centred. */
function tickShift(i: number): string | undefined {
  if (i === 0) return undefined;
  return i === TICKS ? 'translateX(-100%)' : 'translateX(-50%)';
}

/** Retries in a row: every attempt beyond the first, over all its bars. */
const retriesOf = (row: TimelineRow) => row.bars.reduce((sum, bar) => sum + bar.attempt - 1, 0);

function Bar({ bar, toPercent, dark }: { bar: TimelineBar; toPercent: (ms: number) => number; dark: boolean }) {
  const color = STAGE_COLORS[bar.state];
  const left = toPercent(bar.scheduled);
  const width = Math.max(toPercent(bar.end) - left, 0.5);
  // Queue wait (scheduled to started) is drawn lighter than the execution.
  const queue = bar.started === undefined ? 1 : Math.min(1, (bar.started - bar.scheduled) / (bar.end - bar.scheduled || 1));
  const moving = MOVING.has(bar.state)
    ? `repeating-linear-gradient(45deg, transparent 0 4px, ${dark ? '#0f172a66' : '#ffffff99'} 4px 8px)`
    : undefined;
  return (
    <div
      role="img"
      aria-label={barLabel(bar)}
      title={barLabel(bar)}
      style={{ position: 'absolute', top: 4, bottom: 4, left: `${left}%`, width: `${width}%`, minWidth: 3, display: 'flex' }}
    >
      <div style={{ flex: queue, background: color, opacity: 0.35, borderRadius: bar.started === undefined ? 4 : '4px 0 0 4px' }} />
      {bar.started !== undefined && (
        <div
          style={{
            flex: 1 - queue,
            background: moving ? `${moving}, ${color}` : color,
            borderRadius: queue > 0 ? '0 4px 4px 0' : 4,
            outline: bar.state === 'cancelled' ? `1px dashed ${color}` : undefined,
          }}
        />
      )}
    </div>
  );
}

/**
 * The steps of one run on a shared time axis, one line per step. Each bar has a text
 * label and the state is written next to each line, so colour is not the only signal.
 * The area scrolls on its own; the page does not widen.
 */
export function ExecutionTimeline({ timeline, dark }: { timeline: Timeline; dark: boolean }) {
  if (timeline.rows.length === 0) return <p>No steps to draw.</p>;
  const span = timeline.end - timeline.start;
  const toPercent = (ms: number) => ((ms - timeline.start) / span) * 100;
  const text = dark ? '#e2e8f0' : '#0f172a';
  const muted = dark ? '#94a3b8' : '#475569';
  const line = dark ? '#334155' : '#e2e8f0';
  const columns = `${LABEL_WIDTH}px minmax(${MIN_TRACK_WIDTH}px, 1fr) ${STATUS_WIDTH}px`;
  const ticks = Array.from({ length: TICKS + 1 }, (_, i) => timeline.start + (span * i) / TICKS);

  return (
    <div
      role="region"
      aria-label="Timeline of steps"
      // Focusable so that the keyboard can scroll it: its bars are not focusable themselves.
      // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
      tabIndex={0}
      style={{ overflow: 'auto', maxHeight: 420, color: text, fontFamily: 'Helvetica, Arial, sans-serif' }}
    >
      <div style={{ minWidth: LABEL_WIDTH + MIN_TRACK_WIDTH + STATUS_WIDTH, display: 'grid', gridTemplateColumns: columns }}>
        <div />
        <div style={{ position: 'relative', height: 22, fontSize: 11, color: muted }}>
          {ticks.map((ms, i) => (
            <span
              key={ms}
              style={{
                position: 'absolute',
                left: `${(i / TICKS) * 100}%`,
                transform: tickShift(i),
                whiteSpace: 'nowrap',
              }}
            >
              {clock(ms)}
            </span>
          ))}
        </div>
        <div />

        {timeline.rows.map(row => {
          const failed = row.bars.filter(bar => bar.state === 'failed').length;
          const retries = retriesOf(row);
          const last = row.bars[row.bars.length - 1];
          return (
            <div key={row.key} style={{ display: 'contents' }}>
              <div style={{ minWidth: 0, padding: '6px 8px', borderTop: `1px solid ${line}` }}>
                <div title={row.name} style={{ fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {row.name}
                </div>
                <div style={{ fontSize: 11, color: muted }}>
                  {row.kind}
                  {row.bars.length > 1 && ` · ×${row.bars.length}`}
                  {retries > 0 && ` · ${retries} ${retries === 1 ? 'retry' : 'retries'}`}
                </div>
              </div>
              <div style={{ position: 'relative', height: 32, borderTop: `1px solid ${line}` }}>
                {row.bars.map(bar => (
                  <Bar key={bar.nodeId} bar={bar} toPercent={toPercent} dark={dark} />
                ))}
              </div>
              <div style={{ padding: '6px 8px', borderTop: `1px solid ${line}`, fontSize: 12 }}>
                <StageStateBadge state={last.state} />
                {failed > 0 && <span style={{ marginLeft: 6, color: STAGE_COLORS.failed }}>{failed} failed</span>}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
