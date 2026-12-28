/*
 * Copyright 2026 The Backstage Temporal plugin authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { renderInTestApp } from '@backstage/test-utils';
import type {
  ScheduleDetail,
  StageState,
  TemporalHistoryEvent,
  WorkflowExecutionDetail,
  WorkflowGraph,
  WorkflowHistoryResponse,
  WorkflowLiveDetails,
} from '@acarmisc/backstage-plugin-temporal-common';

const get = jest.fn();
// Stable identity: a fresh object per render would retrigger every `useLoad`.
const api = { get };
const mockOwners = new Map();
const mockDiagram: { current?: { graph: WorkflowGraph; states?: Record<string, StageState> } } = {};
jest.mock('../api', () => ({ useTemporalApi: () => api }));
jest.mock('./owners', () => ({ ...jest.requireActual('./owners'), useStreamOwners: () => mockOwners }));
jest.mock('./useIsDark', () => ({ useIsDark: () => false }));
jest.mock('./WorkflowDiagram', () => ({
  WorkflowDiagram: (props: { graph: WorkflowGraph; states?: Record<string, StageState> }) => {
    mockDiagram.current = props;
    return <div data-testid="diagram" />;
  },
}));

import { WorkflowPage, LIVE_INTERVAL_MS } from './WorkflowPage';

const T0 = Date.parse('2026-11-16T10:00:00Z');
const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString();
const ev = (
  eventId: number,
  seconds: number,
  eventType: string,
  attributes: Record<string, unknown> = {},
  summary?: string,
): TemporalHistoryEvent => ({ eventId, eventTime: at(seconds), eventType, attributes, summary });

const PAGE = '/temporal/workflow?cluster=staging&namespace=kb&workflowId=order-a&runId=run-a';
const PATH = '/workflows/kb/order-a/run-a';

let detail: WorkflowExecutionDetail;
let history: WorkflowHistoryResponse | Error;
let live: WorkflowLiveDetails | Error;
let schedule: ScheduleDetail | Error | undefined;

/** Answers the page's requests from the fixtures above, as the backend would. */
function respond(value: unknown) {
  return value instanceof Error ? Promise.reject(value) : Promise.resolve(value);
}

function routesFor(path: string) {
  if (path === PATH) return respond(detail);
  if (path === `${PATH}/history`) return respond(history);
  if (path === `${PATH}/live-details`) return respond(live);
  if (path.startsWith('/schedules/')) return respond(schedule);
  return Promise.reject(new Error(`unexpected ${path}`));
}

function routes() {
  get.mockImplementation(routesFor);
}

const completed = (over: Partial<WorkflowExecutionDetail> = {}): WorkflowExecutionDetail => ({
  namespace: 'kb',
  workflowId: 'order-a',
  runId: 'run-a',
  workflowType: 'OrderWorkflow',
  taskQueue: 'orders',
  status: 'COMPLETED',
  startTime: at(0),
  closeTime: at(120),
  durationSeconds: 120,
  ...over,
});

const historyOf = (events: TemporalHistoryEvent[], over: Partial<WorkflowHistoryResponse> = {}): WorkflowHistoryResponse => ({
  events,
  truncated: false,
  pendingActivities: [],
  ...over,
});

/** The fixture of a poll loop: a review, then a timer, `count` times. `failed` lists the polls that fail. */
function polls(count: number, failed: number[] = []): TemporalHistoryEvent[] {
  const events: TemporalHistoryEvent[] = [];
  let id = 5;
  for (let i = 0; i < count; i++) {
    const s = i * 60;
    events.push(ev(id, s, 'ActivityTaskScheduled', { activityId: `p${i}`, activityType: { name: 'review' } }, 'Review MR !42'));
    events.push(ev(id + 1, s + 1, 'ActivityTaskStarted', { scheduledEventId: id }));
    events.push(ev(id + 2, s + 5, failed.includes(i) ? 'ActivityTaskFailed' : 'ActivityTaskCompleted', { scheduledEventId: id }));
    events.push(ev(id + 3, s + 5, 'TimerStarted', { timerId: `t${i}` }, 'Attendi 1 min'));
    events.push(ev(id + 4, s + 60, 'TimerFired', { startedEventId: id + 3 }));
    id += 5;
  }
  return events;
}

async function renderPage(url = PAGE) {
  return renderInTestApp(<WorkflowPage />, { routeEntries: [url] });
}

describe('WorkflowPage', () => {
  beforeEach(() => {
    get.mockReset();
    mockOwners.clear();
    mockDiagram.current = undefined;
    detail = completed();
    history = historyOf([ev(1, 0, 'WorkflowExecutionStarted')]);
    live = {};
    schedule = undefined;
    routes();
  });

  describe('loading and errors', () => {
    it('says what it is loading, first the workflow and then the history', async () => {
      get.mockImplementation((path: string) => (path === PATH ? respond(detail) : new Promise(() => {})));
      await renderPage();
      expect(await screen.findByText('Loading history…')).toBeInTheDocument();
      expect(screen.queryByText('Loading workflow…')).not.toBeInTheDocument();
    });

    it('says what it is loading before the workflow arrives', async () => {
      get.mockReturnValue(new Promise(() => {}));
      await renderPage();
      expect(screen.getByText('Loading workflow…')).toBeInTheDocument();
    });

    it('reports a failed workflow read instead of an empty page', async () => {
      get.mockImplementation((path: string) =>
        path === PATH ? Promise.reject(new Error('403: missing permission temporal.run.read')) : respond(history),
      );
      await renderPage();
      expect(await screen.findByRole('alert')).toHaveTextContent('Could not load workflow: 403: missing permission');
    });

    it('reports a failed history read in place of the diagram', async () => {
      history = new Error('500: history unavailable');
      routes();
      await renderPage();
      expect(await screen.findByRole('alert')).toHaveTextContent('Could not load history: 500: history unavailable');
      expect(screen.getByText('No history to draw.')).toBeInTheDocument();
    });

    it('asks for the four parts of the link when one is missing', async () => {
      await renderPage('/temporal/workflow?cluster=staging&namespace=kb');
      expect(screen.getByRole('alert')).toHaveTextContent('needs cluster, namespace, workflowId and runId');
      expect(get).not.toHaveBeenCalled();
    });
  });

  describe('payloads', () => {
    it('marks input and output as not available when the backend withholds them', async () => {
      await renderPage();
      await screen.findByText('Input');
      expect(screen.getAllByText('Not available (requires temporal.run.read)')).toHaveLength(2);
    });

    it('shows the input and output the backend sends', async () => {
      detail = completed({ input: { customer: 'alpha' }, result: { ok: true } });
      routes();
      await renderPage();
      await screen.findByText('Input');
      expect(screen.queryByText('Not available (requires temporal.run.read)')).not.toBeInTheDocument();
    });
  });

  describe('summaries and the header', () => {
    it('shows the static summary under the title and the static details as Markdown', async () => {
      detail = completed({ staticSummary: 'Review of !242', staticDetails: '**Reviewer**: team-a' });
      routes();
      await renderPage();
      expect(await screen.findByText('Review of !242')).toBeInTheDocument();
      expect(screen.getByText('Reviewer').tagName).toBe('STRONG');
    });

    it('renders the workflow text with HTML sanitised: no script, no event handler', async () => {
      detail = completed({ staticDetails: 'safe <img src="x" onerror="alert(1)"><script>alert(2)</script> text' });
      routes();
      await renderPage();
      await screen.findByText('Details');
      expect(screen.getByText(/safe/)).toBeInTheDocument();
      expect(document.querySelector('script')).toBeNull();
      expect(document.querySelector('[onerror]')).toBeNull();
    });

    it('hides the details card when there is nothing to say', async () => {
      await renderPage();
      await screen.findByText('Input');
      expect(screen.queryByText('Details')).not.toBeInTheDocument();
    });

    it('shows the live details of a running workflow as Now', async () => {
      detail = completed({ status: 'RUNNING', closeTime: undefined, durationSeconds: undefined });
      live = { currentDetails: '*Waiting for the review of MR !42*' };
      routes();
      await renderPage();
      expect(await screen.findByText('Waiting for the review of MR !42')).toBeInTheDocument();
      expect(screen.getByText('Now')).toBeInTheDocument();
    });

    it('shows the outcome of a closed run, not labelled as live, with its links and a scrolling box', async () => {
      detail = completed({ status: 'FAILED' });
      live = { currentDetails: 'Failed: quota exceeded. See [the log](https://logs.example/run-a).' };
      routes();
      await renderPage();
      expect(await screen.findByText(/Failed: quota exceeded/)).toBeInTheDocument();
      expect(screen.getByText('Outcome')).toBeInTheDocument();
      expect(screen.queryByText('Now')).not.toBeInTheDocument();
      expect(document.querySelector('a[href="https://logs.example/run-a"]')).toHaveTextContent('the log');
      expect(screen.getByText('Outcome').parentElement).toHaveStyle({ overflow: 'auto' });
    });

    it('reads the live details of a closed run once, and never again', async () => {
      jest.useFakeTimers();
      try {
        live = { currentDetails: 'Done.' };
        await renderPage();
        expect(await screen.findByText('Done.')).toBeInTheDocument();
        await act(async () => {
          jest.advanceTimersByTime(3 * LIVE_INTERVAL_MS);
        });
        expect(get.mock.calls.filter(([path]) => path === `${PATH}/live-details`)).toHaveLength(1);
      } finally {
        jest.useRealTimers();
      }
    });

    it('does not hold up the page while the live details are still on their way', async () => {
      get.mockImplementation((path: string) => (path === `${PATH}/live-details` ? new Promise(() => {}) : routesFor(path)));
      await renderPage();
      expect(await screen.findByText('Input')).toBeInTheDocument();
      expect(screen.getByText('History events')).toBeInTheDocument();
      expect(screen.queryByText('Details')).not.toBeInTheDocument();
    });

    it('treats a failed live-details read as no details, without an error', async () => {
      detail = completed({ status: 'RUNNING', closeTime: undefined, durationSeconds: undefined });
      live = new Error('503: no worker answered');
      routes();
      await renderPage();
      await screen.findByText('Input');
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(screen.queryByText('Details')).not.toBeInTheDocument();
    });

    it('shows the summary of each step in the event table', async () => {
      history = historyOf(polls(1));
      routes();
      await renderPage();
      expect(await screen.findByText('Review MR !42', { selector: 'td *, td' })).toBeInTheDocument();
      expect(screen.getByText('Attendi 1 min', { selector: 'td *, td' })).toBeInTheDocument();
    });
  });

  describe('diagram', () => {
    it('labels activities and timers by their summary, with the activity type as the detail', async () => {
      history = historyOf(polls(1));
      routes();
      await renderPage();
      await waitFor(() => expect(mockDiagram.current).toBeDefined());
      const nodes = mockDiagram.current!.graph.nodes;
      expect(nodes.map(n => [n.label, n.detail])).toEqual([
        ['Review MR !42', 'review'],
        ['Attendi 1 min', 't0'],
      ]);
    });

    it('folds thirty-one polls into one node, and says how many failed', async () => {
      history = historyOf(polls(31, [3, 20]));
      routes();
      await renderPage();
      await waitFor(() => expect(mockDiagram.current).toBeDefined());
      const nodes = mockDiagram.current!.graph.nodes;
      expect(nodes).toHaveLength(1);
      expect(nodes[0]).toMatchObject({ label: 'Review MR !42', detail: '×31, 2 failed' });
    });

    it('shows pending work as running or retrying while the run is open', async () => {
      detail = completed({ status: 'RUNNING', closeTime: undefined, durationSeconds: undefined });
      const scheduled = [
        ev(5, 0, 'ActivityTaskScheduled', { activityId: 'run', activityType: { name: 'build' } }),
        ev(6, 1, 'ActivityTaskScheduled', { activityId: 'again', activityType: { name: 'push' } }),
      ];
      history = historyOf(scheduled, {
        pendingActivities: [
          { activityId: 'run', state: 'started', attempt: 1 },
          { activityId: 'again', state: 'scheduled', attempt: 2 },
        ],
      });
      routes();
      await renderPage();
      await waitFor(() => expect(mockDiagram.current?.states?.['activity-again']).toBe('retrying'));
      expect(mockDiagram.current!.states).toMatchObject({ 'activity-run': 'running', 'activity-again': 'retrying' });
    });

    it('marks work without an outcome as cancelled once the run has closed', async () => {
      history = historyOf([ev(5, 0, 'ActivityTaskScheduled', { activityId: 'x', activityType: { name: 'build' } })]);
      detail = completed({ status: 'TERMINATED' });
      routes();
      await renderPage();
      await waitFor(() => expect(mockDiagram.current?.states).toBeDefined());
      expect(mockDiagram.current!.states).toEqual({ 'activity-x': 'cancelled' });
    });

    it('says when there are no activities', async () => {
      history = historyOf([ev(1, 0, 'WorkflowExecutionStarted')]);
      routes();
      await renderPage();
      expect(await screen.findByText('No activities in this execution')).toBeInTheDocument();
    });
  });

  describe('tabs', () => {
    it('switches between the diagram and the timeline', async () => {
      history = historyOf(polls(2));
      routes();
      await renderPage();
      expect(await screen.findByTestId('diagram')).toBeInTheDocument();
      expect(screen.queryByRole('region', { name: 'Timeline of steps' })).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole('tab', { name: 'Timeline' }));
      const region = await screen.findByRole('region', { name: 'Timeline of steps' });
      expect(within(region).getAllByRole('img').length).toBeGreaterThan(0);
      expect(screen.queryByTestId('diagram')).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole('tab', { name: 'Diagram' }));
      expect(await screen.findByTestId('diagram')).toBeInTheDocument();
    });
  });

  describe('live refresh', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });
    afterEach(() => {
      jest.useRealTimers();
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    });

    const calls = (suffix: string) => get.mock.calls.filter(([path]) => path === `${PATH}${suffix}`).length;
    /** Advances the clock one interval at a time, letting each refresh render. */
    async function ticks(times: number) {
      for (let i = 0; i < times; i++) {
        await act(async () => {
          jest.advanceTimersByTime(LIVE_INTERVAL_MS);
        });
      }
    }

    it('re-reads a running workflow every ten seconds', async () => {
      detail = completed({ status: 'RUNNING', closeTime: undefined, durationSeconds: undefined });
      routes();
      await renderPage();
      await waitFor(() => expect(calls('/history')).toBe(1));

      await ticks(2);
      expect(calls('')).toBe(3);
      expect(calls('/history')).toBe(3);
      expect(calls('/live-details')).toBe(3);
    });

    it('pauses while the tab is hidden', async () => {
      detail = completed({ status: 'RUNNING', closeTime: undefined, durationSeconds: undefined });
      routes();
      await renderPage();
      await waitFor(() => expect(calls('/history')).toBe(1));

      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
      await ticks(3);
      expect(calls('/history')).toBe(1);

      Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
      await ticks(1);
      expect(calls('/history')).toBe(2);
    });

    it('reads the history once more when the run closes, then stops polling', async () => {
      detail = completed({ status: 'RUNNING', closeTime: undefined, durationSeconds: undefined });
      history = historyOf(polls(1).slice(0, 1));
      routes();
      await renderPage();
      await waitFor(() => expect(calls('/history')).toBe(1));

      // The run closes: the next tick reads it as COMPLETED, with the final history.
      detail = completed();
      history = historyOf(polls(1));
      await ticks(1);
      // Initial read, the tick, and the read that the close triggers.
      await waitFor(() => expect(calls('/history')).toBe(3));
      expect(calls('')).toBe(2);
      expect(screen.getByText('COMPLETED')).toBeInTheDocument();

      const liveAtClose = calls('/live-details');
      await ticks(3);
      expect(calls('')).toBe(2);
      expect(calls('/history')).toBe(3);
      expect(calls('/live-details')).toBe(liveAtClose);
    });

    it('keeps the data on screen while it refreshes', async () => {
      detail = completed({ status: 'RUNNING', closeTime: undefined, durationSeconds: undefined });
      history = historyOf(polls(2));
      routes();
      await renderPage();
      expect(await screen.findByTestId('diagram')).toBeInTheDocument();
      await ticks(1);
      expect(screen.getByTestId('diagram')).toBeInTheDocument();
      expect(screen.queryByText('Loading history…')).not.toBeInTheDocument();
    });
  });

  describe('following a link to another workflow', () => {
    it('shows the new workflow, and never the previous one while it loads', async () => {
      schedule = {
        scheduleId: 'nightly',
        paused: false,
        spec: {},
        nextActionTimes: [],
        recentActions: [
          { scheduledAt: at(0), takenAt: at(0), workflowId: 'order-b', runId: 'run-b' },
        ],
      } as ScheduleDetail;
      detail = completed({ scheduledBy: 'nightly', input: { customer: 'alpha' } });
      routes();
      await renderPage();
      expect(await screen.findByText('Upcoming runs')).toBeInTheDocument();

      let resolveB: (value: unknown) => void = () => {};
      get.mockImplementation((path: string) => {
        if (path === '/workflows/kb/order-b/run-b') return new Promise(resolve => (resolveB = resolve));
        if (path.startsWith('/workflows/kb/order-b/run-b/')) return new Promise(() => {});
        if (path === PATH) return respond(detail);
        if (path === `${PATH}/history`) return respond(history);
        if (path === `${PATH}/live-details`) return respond(live);
        if (path.startsWith('/schedules/')) return respond(schedule);
        return Promise.reject(new Error(`unexpected ${path}`));
      });

      fireEvent.click(screen.getByRole('link', { name: 'order-b' }));
      await waitFor(() => expect(get).toHaveBeenCalledWith('/workflows/kb/order-b/run-b', expect.anything()));
      expect(screen.queryByText(/alpha/)).not.toBeInTheDocument();

      resolveB({ ...completed({ workflowId: 'order-b', runId: 'run-b', input: { customer: 'beta' } }) });
      expect(await screen.findByText(/beta/)).toBeInTheDocument();
      expect(screen.queryByText(/alpha/)).not.toBeInTheDocument();
    });
  });
});
