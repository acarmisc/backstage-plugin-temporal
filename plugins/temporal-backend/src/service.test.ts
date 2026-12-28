/*
 * Copyright 2026 The Backstage Temporal plugin authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { ConfigReader } from '@backstage/config';
import { readTemporalConfig } from './config';
import { intervalSecondsOf, scheduleNameOf, TemporalService } from './service';

const config = readTemporalConfig(
  new ConfigReader({
    temporal: { clusters: [{ name: 'c', address: 'x:7233', namespaces: ['kb'] }] },
  }),
);

async function* iterate<T>(items: T[]) {
  yield* items;
}

/** A service whose Temporal client is the fake (the parts of the SDK client it reads), so no connection is made. */
function serviceWith(client: object) {
  const service = new TemporalService({ config });
  jest.spyOn(service as unknown as { client: () => Promise<unknown> }, 'client')
    .mockResolvedValue(client);
  return service;
}

const run = (workflowId: string, status = 'COMPLETED', startTime = '2026-12-20T10:00:00Z') => ({
  workflowId,
  status: { name: status },
  startTime: new Date(startTime),
  closeTime: new Date(new Date(startTime).getTime() + 60_000),
});

const schedule = (scheduleId: string, nextActionTimes: Date[] = [], spec = {}) => ({
  scheduleId,
  state: { paused: false },
  spec,
  info: { nextActionTimes },
});

describe('scheduleNameOf', () => {
  it('reads both the stream/ and the kbflow stream- forms', () => {
    expect(scheduleNameOf('stream/crm-jira', 'stream/')).toBe('crm-jira');
    expect(scheduleNameOf('stream-graph-demo', 'stream/')).toBe('graph-demo');
  });

  it('ignores other schedules and empty names', () => {
    expect(scheduleNameOf('nightly-cleanup', 'stream/')).toBeUndefined();
    expect(scheduleNameOf('stream/', 'stream/')).toBeUndefined();
    expect(scheduleNameOf('stream-', 'stream/')).toBeUndefined();
  });
});

describe('intervalSecondsOf', () => {
  const at = (iso: string) => new Date(iso);

  it('is the largest gap between upcoming times', () => {
    expect(
      intervalSecondsOf(undefined, [
        at('2026-12-28T10:00:00Z'),
        at('2026-12-28T11:00:00Z'),
        at('2026-12-28T13:00:00Z'),
      ]),
    ).toBe(2 * 3600);
  });

  it('sorts the times before taking the gaps', () => {
    expect(intervalSecondsOf(undefined, [at('2026-12-28T13:00:00Z'), at('2026-12-28T10:00:00Z')])).toBe(3 * 3600);
  });

  it('reads one fixed interval from the spec when there are fewer than two times', () => {
    expect(intervalSecondsOf({ intervals: [{ every: 90_000, offset: 0 }] } as never, [])).toBe(90);
  });

  it('recognises a plainly hourly, daily or weekly calendar', () => {
    const range = (start: unknown, end = start) => [{ start, end, step: 1 }];
    const daily = {
      calendars: [{
        second: range(0), minute: range(30), hour: range(7),
        dayOfMonth: range(1, 31), month: range('JANUARY', 'DECEMBER'),
        dayOfWeek: range('SUNDAY', 'SATURDAY'), year: [],
      }],
    };
    const hourly = { calendars: [{ ...daily.calendars[0], hour: range(0, 23) }] };
    const weekly = { calendars: [{ ...daily.calendars[0], dayOfWeek: range('MONDAY') }] };
    expect(intervalSecondsOf(daily as never, [])).toBe(86_400);
    expect(intervalSecondsOf(hourly as never, [])).toBe(3_600);
    expect(intervalSecondsOf(weekly as never, [])).toBe(604_800);
  });

  it('leaves the interval undefined for anything less simple', () => {
    const range = (start: unknown, end = start) => [{ start, end, step: 1 }];
    const calendar = {
      second: range(0), minute: range(0), hour: range(3),
      dayOfMonth: range(1, 31), month: range(1, 12), dayOfWeek: range(0, 6), year: [],
    };
    // Two calendars, two intervals, a skip, a year restriction, or a day-of-month limit.
    expect(intervalSecondsOf({ calendars: [calendar, calendar] } as never, [])).toBeUndefined();
    expect(intervalSecondsOf({ intervals: [{ every: 1000 }, { every: 2000 }] } as never, [])).toBeUndefined();
    expect(intervalSecondsOf({ calendars: [calendar], skip: [calendar] } as never, [])).toBeUndefined();
    expect(intervalSecondsOf({ calendars: [{ ...calendar, year: range(2026) }] } as never, [])).toBeUndefined();
    expect(intervalSecondsOf({ calendars: [{ ...calendar, dayOfMonth: range(15) }] } as never, [])).toBeUndefined();
    expect(intervalSecondsOf(undefined, [])).toBeUndefined();
  });
});

describe('listStreams', () => {
  it('shows a kbflow stream- schedule next to its stream/ workflow runs', async () => {
    const service = serviceWith({
      workflow: {
        list: () => iterate([run('stream/graph-demo-2026-12-28T20:00:00Z')]),
      },
      schedule: {
        list: () => iterate([schedule('stream-graph-demo', [new Date('2026-12-29T20:00:00Z'), new Date('2026-12-30T20:00:00Z')])]),
      },
    });
    const [stream] = await service.listStreams('c', 'kb');
    expect(stream.name).toBe('graph-demo');
    expect(stream.schedule).toEqual({
      paused: false,
      nextRunTime: '2026-12-29T20:00:00.000Z',
      intervalSeconds: 86_400,
    });
    expect(stream.lastRun?.workflowId).toBe('stream/graph-demo-2026-12-28T20:00:00Z');
  });

  /** A scan of other streams' runs, and per-stream answers for the names in `rare`. */
  const scanWith = (perStream: (name: string) => unknown[] | Error) => ({
    workflow: {
      list: ({ query }: { query: string }) => {
        const match = /STARTS_WITH "stream\/([^"]+)"/.exec(query);
        const name = match?.[1];
        if (name === undefined || name === '') {
          return iterate([run('stream/crm-jira/20261227T101010', 'FAILED')]);
        }
        const answer = perStream(name);
        if (answer instanceof Error) throw answer;
        return iterate(answer);
      },
    },
    schedule: {
      list: () => iterate([schedule('stream-weekly-report'), schedule('stream-crm-jira')]),
    },
  });

  it('finds the last success of a rare stream outside the newest scan', async () => {
    const service = serviceWith(scanWith(name =>
      name === 'weekly-report' ? [run('stream/weekly-report-2026-12-21T06:00:00Z')] : [],
    ));
    const streams = await service.listStreams('c', 'kb');
    const weekly = streams.find(s => s.name === 'weekly-report');
    expect(weekly?.lastSuccess?.workflowId).toBe('stream/weekly-report-2026-12-21T06:00:00Z');
    expect(weekly?.recentStatuses).toEqual(['COMPLETED']);
  });

  it('keeps the page when the extra query fails', async () => {
    const service = serviceWith(scanWith(() => new Error('visibility down')));
    const streams = await service.listStreams('c', 'kb');
    expect(streams.map(s => s.name)).toEqual(['crm-jira', 'weekly-report']);
    expect(streams.find(s => s.name === 'weekly-report')?.lastSuccess).toBeUndefined();
  });

  it('runs at most five extra queries at once, one per scheduled stream without a success', async () => {
    const names = ['s1', 's2', 's3', 's4', 's5', 's6', 's7'];
    let active = 0;
    let peak = 0;
    const queried = new Set<string>();
    const service = serviceWith({
      workflow: {
        list: ({ query }: { query: string }) => (async function* answer() {
          const name = /STARTS_WITH "stream\/([^"]+)"/.exec(query)?.[1] ?? '';
          queried.add(name);
          active++;
          peak = Math.max(peak, active);
          await new Promise(resolve => setTimeout(resolve, 5));
          active--;
        })(),
      },
      schedule: { list: () => iterate(names.map(name => schedule(`stream-${name}`))) },
    });
    await service.listStreams('c', 'kb');
    expect(peak).toBe(5);
    expect([...queried].filter(name => names.includes(name))).toHaveLength(names.length);
  });
});

describe('getHistory', () => {
  const json = (value: unknown) => ({ payloads: [{ data: Buffer.from(JSON.stringify(value)) }] });
  const events = [
    {
      eventId: 1,
      eventTime: { seconds: 1700000000, nanos: 0 },
      userMetadata: { summary: { data: Buffer.from(JSON.stringify('Valuta la MR password=hunter2')) } },
      activityTaskScheduledEventAttributes: { activityId: '1', input: json([{ name: 'review' }]) },
    },
  ];
  const pendingActivities = [
    {
      activityId: 'act-1',
      state: 2,
      attempt: 0,
      lastStartedTime: { seconds: 1700000100, nanos: 0 },
      lastFailure: { message: 'token=abc123 refused' },
    },
    { activityId: 'act-2', state: 'PENDING_ACTIVITY_STATE_CANCEL_REQUESTED', attempt: 3 },
    { activityId: 'act-3', state: 99, attempt: 1 },
  ];
  const handleWith = (describe: () => Promise<unknown>) => ({
    workflow: {
      getHandle: () => ({
        fetchHistory: async () => ({ events }),
        describe,
      }),
    },
  });

  it('sends the activity summary and pending activities, redacted, with payloads', async () => {
    const service = serviceWith(handleWith(async () => ({ raw: { pendingActivities } })));
    const history = await service.getHistory('c', 'kb', 'stream/a/1', 'run-1', true);
    expect(history.events[0]).toMatchObject({
      eventType: 'ActivityTaskScheduled',
      summary: 'Valuta la MR [REDACTED]',
    });
    expect(history.pendingActivities).toEqual([
      {
        activityId: 'act-1',
        state: 'started',
        attempt: 1,
        lastStartedTime: new Date(1700000100_000).toISOString(),
        lastFailure: '[REDACTED] refused',
      },
      { activityId: 'act-2', state: 'cancel-requested', attempt: 3, lastStartedTime: undefined, lastFailure: undefined },
    ]);
    expect(history.truncated).toBe(false);
  });

  it('withholds the summary without temporal.run.read', async () => {
    const service = serviceWith(handleWith(async () => ({ raw: { pendingActivities: [] } })));
    const history = await service.getHistory('c', 'kb', 'stream/a/1', 'run-1', false);
    expect(history.events[0].summary).toBeUndefined();
    expect(JSON.stringify(history)).not.toContain('Valuta');
  });

  it('returns the history with no pending activities when describe fails', async () => {
    const service = serviceWith(handleWith(async () => { throw new Error('not found'); }));
    const history = await service.getHistory('c', 'kb', 'stream/a/1', 'run-1', true);
    expect(history.events).toHaveLength(1);
    expect(history.pendingActivities).toEqual([]);
  });
});

describe('getWorkflow', () => {
  const detailsWith = (describe: Record<string, unknown>) =>
    serviceWith({
      workflow: {
        getHandle: () => ({
          describe: async () => ({
            status: { name: 'COMPLETED' },
            startTime: new Date('2026-12-20T10:00:00Z'),
            closeTime: new Date('2026-12-20T10:01:00Z'),
            runId: 'run-1',
            type: 'StreamWorkflow',
            taskQueue: 'stream',
            searchAttributes: {},
            ...describe,
          }),
          fetchHistory: async () => ({ events: [] }),
        }),
      },
    });

  it('sends the static summary and details with payloads, redacted', async () => {
    const long = `${'x'.repeat(3000)} token=abc123`;
    const service = detailsWith({
      staticSummary: async () => 'Sync for team-a password=hunter2',
      staticDetails: async () => long,
    });
    const detail = await service.getWorkflow('c', 'kb', 'stream/a/1', 'run-1', true);
    expect(detail.staticSummary).toBe('Sync for team-a [REDACTED]');
    expect(detail.staticDetails).toBe(`${'x'.repeat(3000)} [REDACTED]`);
  });

  it('withholds the static summary and details without temporal.run.read', async () => {
    const staticSummary = jest.fn(async () => 'Sync');
    const staticDetails = jest.fn(async () => 'Details');
    const detail = await detailsWith({ staticSummary, staticDetails }).getWorkflow('c', 'kb', 'stream/a/1', 'run-1', false);
    expect(detail.staticSummary).toBeUndefined();
    expect(detail.staticDetails).toBeUndefined();
    expect(staticSummary).not.toHaveBeenCalled();
    expect(staticDetails).not.toHaveBeenCalled();
  });

  it('drops a static payload that does not decode', async () => {
    const detail = await detailsWith({
      staticSummary: async () => { throw new Error('not JSON'); },
      staticDetails: async () => undefined,
    }).getWorkflow('c', 'kb', 'stream/a/1', 'run-1', true);
    expect(detail.staticSummary).toBeUndefined();
    expect(detail.staticDetails).toBeUndefined();
    expect(detail.workflowType).toBe('StreamWorkflow');
  });
});

describe('getLiveDetails', () => {
  /** A service whose run answers the metadata query with `answer`, encoded as a Python worker does. */
  const runWith = (answer: () => Promise<unknown>) => {
    const queryWorkflow = jest.fn(async (_request: unknown) => ({
      queryResult: {
        payloads: [{
          metadata: { encoding: Buffer.from('json/protobuf') },
          data: Buffer.from(JSON.stringify(await answer())),
        }],
      },
    }));
    return { queryWorkflow, service: serviceWith({ workflowService: { queryWorkflow } }) };
  };

  it('asks the live worker for the current details and redacts them', async () => {
    const { queryWorkflow, service } = runWith(async () => ({ currentDetails: 'Step 2 of 5 password=hunter2' }));
    await expect(service.getLiveDetails('c', 'kb', 'stream/a/1', 'run-1', true))
      .resolves.toEqual({ currentDetails: 'Step 2 of 5 [REDACTED]' });
    expect(queryWorkflow).toHaveBeenCalledWith({
      namespace: 'kb',
      execution: { workflowId: 'stream/a/1', runId: 'run-1' },
      query: { queryType: '__temporal_workflow_metadata' },
    });
  });

  it('does not query without temporal.run.read', async () => {
    const { queryWorkflow, service } = runWith(async () => ({ currentDetails: 'Step 2' }));
    await expect(service.getLiveDetails('c', 'kb', 'stream/a/1', 'run-1', false)).resolves.toEqual({});
    expect(queryWorkflow).not.toHaveBeenCalled();
  });

  it('refuses a namespace that is not allowed, with or without temporal.run.read', async () => {
    const { queryWorkflow, service } = runWith(async () => ({}));
    await expect(service.getLiveDetails('c', 'other', 'stream/a/1', 'run-1', true)).rejects.toThrow(/not enabled/);
    expect(queryWorkflow).not.toHaveBeenCalled();
  });

  it('gives an empty answer when the worker does not answer within 3 seconds', async () => {
    jest.useFakeTimers();
    try {
      const { service } = runWith(() => new Promise(() => {}));
      const answer = service.getLiveDetails('c', 'kb', 'stream/a/1', 'run-1', true);
      await jest.advanceTimersByTimeAsync(3000);
      await expect(answer).resolves.toEqual({});
    } finally {
      jest.useRealTimers();
    }
  });

  it('gives an empty answer when the query fails or the workflow sets no details', async () => {
    const failing = runWith(async () => { throw new Error('workflow not found'); });
    await expect(failing.service.getLiveDetails('c', 'kb', 'stream/a/1', 'run-1', true)).resolves.toEqual({});
    const silent = runWith(async () => ({}));
    await expect(silent.service.getLiveDetails('c', 'kb', 'stream/a/1', 'run-1', true)).resolves.toEqual({});
  });

  it('asks the worker once per run while the answer is cached', async () => {
    const { queryWorkflow, service } = runWith(async () => ({ currentDetails: 'Step 2' }));
    await service.getLiveDetails('c', 'kb', 'stream/a/1', 'run-1', true);
    await service.getLiveDetails('c', 'kb', 'stream/a/1', 'run-1', true);
    expect(queryWorkflow).toHaveBeenCalledTimes(1);
    await service.getLiveDetails('c', 'kb', 'stream/a/1', 'run-2', true);
    expect(queryWorkflow).toHaveBeenCalledTimes(2);
  });
});
