/*
 * Copyright 2026 The Backstage Temporal plugin authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { useMemo, useState, type ReactNode } from 'react';
import { HeaderTabs, InfoCard } from '@backstage/core-components';
import type { PendingActivitySummary, RunStatus, TemporalHistoryEvent } from '@acarmisc/backstage-plugin-temporal-common';
import { buildHistoryGraph } from './historyGraph';
import { collapseRepeats } from './repeats';
import { ExecutionTimeline } from './ExecutionTimeline';
import { buildTimeline } from './timeline';
import { useIsDark } from './useIsDark';
import { WorkflowDiagram } from './WorkflowDiagram';

const TABS = [
  { id: 'diagram', label: 'Diagram' },
  { id: 'timeline', label: 'Timeline' },
];

/**
 * The steps of a run, in two views: the diagram (repeated polls folded into one node)
 * and the timeline (one line per step, every poll as a bar).
 */
export function WorkflowFlow({
  events,
  pending,
  runStatus,
  loaded,
  error,
}: {
  events: TemporalHistoryEvent[];
  pending: PendingActivitySummary[];
  runStatus?: RunStatus;
  /** False until the history has arrived once. */
  loaded: boolean;
  error?: string;
}) {
  const dark = useIsDark();
  const [tab, setTab] = useState(0);
  const built = useMemo(() => buildHistoryGraph(events, pending, runStatus), [events, pending, runStatus]);
  const diagram = useMemo(() => collapseRepeats(built), [built]);

  let body: ReactNode;
  if (!loaded) {
    // The page reports the error itself; here only the reason the diagram is empty.
    body = <p>{error ? 'No history to draw.' : 'Loading history…'}</p>;
  } else if (tab === 1) {
    // Not memoised: the open bars end at the current time.
    body = <ExecutionTimeline timeline={buildTimeline(events, pending, runStatus)} dark={dark} />;
  } else if (diagram.graph.nodes.length === 0) {
    body = <p>No activities in this execution</p>;
  } else {
    body = (
      <div style={{ height: 360 }}>
        <WorkflowDiagram graph={diagram.graph} states={diagram.states} dark={dark} />
      </div>
    );
  }

  return (
    <InfoCard title="Workflow">
      <HeaderTabs tabs={TABS} selectedIndex={tab} onChange={setTab} />
      <div style={{ marginTop: 12 }}>{body}</div>
    </InfoCard>
  );
}
