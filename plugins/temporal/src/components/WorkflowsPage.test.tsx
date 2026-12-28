/*
 * Copyright 2026 The Backstage Temporal plugin authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { renderInTestApp } from '@backstage/test-utils';
import type { ClusterSummary, WorkflowListResponse } from '@acarmisc/backstage-plugin-temporal-common';

const get = jest.fn();
const mockOwners = new Map<string, { ownerRef: string; entityRef: string }>();
// Stable identity: the real `useTemporalApi` is memoized, a fresh object per
// render would retrigger every `useLoad` forever.
const api = { get };
jest.mock('./owners', () => ({
  ...jest.requireActual('./owners'),
  useStreamOwners: () => mockOwners,
}));
jest.mock('../api', () => ({ useTemporalApi: () => api }));

import { formatDuration } from './format';
import { WorkflowsPage } from './WorkflowsPage';

const clusters: ClusterSummary[] = [
  { name: 'temporal', namespaces: ['default'], uiBaseUrl: 'https://ui.example' },
];
const list: WorkflowListResponse = {
  workflows: [
    {
      namespace: 'default',
      workflowId: 'order-42',
      runId: '0f1e2d3c-aaaa-bbbb-cccc-ddddeeeeffff',
      workflowType: 'OrderWorkflow',
      taskQueue: 'orders',
      status: 'COMPLETED',
      startTime: '2026-01-01T10:00:00Z',
      durationSeconds: 184,
    },
  ],
};

describe('WorkflowsPage', () => {
  beforeEach(() => {
    get.mockReset();
    get.mockImplementation((path: string) =>
      Promise.resolve(path === '/clusters' ? clusters : list),
    );
    window.history.replaceState(null, '', '/temporal/workflows');
  });

  it('renders a row linking to the workflow detail', async () => {
    await renderInTestApp(<WorkflowsPage />);

    const link = await screen.findByRole('link', { name: 'order-42' });
    expect(link).toHaveAttribute(
      'href',
      '/temporal/workflow?cluster=temporal&namespace=default&workflowId=order-42&runId=0f1e2d3c-aaaa-bbbb-cccc-ddddeeeeffff',
    );
    const table = screen.getByRole('grid');
    expect(within(table).getByText('COMPLETED')).toBeInTheDocument();
    expect(within(table).getByText('3m 4s')).toBeInTheDocument();
  });

  it('shows the catalog owner of the stream, and a dash when unowned', async () => {
    mockOwners.set('order-42', { ownerRef: 'group:default/team-a', entityRef: 'component:default/orders' });
    await renderInTestApp(<WorkflowsPage />);
    const row = (await screen.findByRole('link', { name: 'order-42' })).closest('tr')!;
    expect(row).toHaveTextContent('team-a');

    mockOwners.clear();
    cleanup();
    await renderInTestApp(<WorkflowsPage />);
    expect((await screen.findByRole('link', { name: 'order-42' })).closest('tr')).toHaveTextContent('—');
  });

  it('filters by status and keeps the filter in the URL', async () => {
    await renderInTestApp(<WorkflowsPage />);
    await screen.findByRole('link', { name: 'order-42' });

    // BUI selects (React Aria) open on press: fireEvent.click counts as one, mouseDown does not.
    fireEvent.click(screen.getByRole('button', { name: /Status/ }));
    fireEvent.click(await screen.findByRole('option', { name: /FAILED/ }));

    await waitFor(() =>
      expect(get).toHaveBeenLastCalledWith(
        '/workflows',
        expect.objectContaining({ cluster: 'temporal', namespace: 'default', status: 'FAILED' }),
      ),
    );
    expect(window.location.search).toContain('status=FAILED');
  });

  it('picks one start-time range at a time', async () => {
    await renderInTestApp(<WorkflowsPage />);
    await screen.findByRole('link', { name: 'order-42' });

    fireEvent.click(screen.getByRole('button', { name: /Start time/ }));
    fireEvent.click(await screen.findByRole('option', { name: 'Last 7 days' }));

    await waitFor(() =>
      expect(get).toHaveBeenLastCalledWith(
        '/workflows',
        expect.objectContaining({ startTime: expect.any(String) }),
      ),
    );
    expect(window.location.search).toContain('range=7d');
  });

  it('reports a failed load instead of saying nothing matches', async () => {
    get.mockImplementation((path: string) =>
      path === '/clusters' ? Promise.resolve(clusters) : Promise.reject(new Error('boom')),
    );
    await renderInTestApp(<WorkflowsPage />);

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load workflows: boom');
    expect(screen.queryByText('No workflows match these filters.')).not.toBeInTheDocument();
  });

  it('sorts the loaded rows by the clicked column', async () => {
    const slow = { ...list.workflows[0], workflowId: 'slow-1', durationSeconds: 900 };
    const quick = { ...list.workflows[0], workflowId: 'quick-2', durationSeconds: 5 };
    get.mockImplementation((path: string) =>
      Promise.resolve(path === '/clusters' ? clusters : { workflows: [slow, quick] }),
    );
    await renderInTestApp(<WorkflowsPage />);
    await screen.findByRole('link', { name: 'slow-1' });

    fireEvent.click(screen.getByRole('columnheader', { name: /Duration/ }));
    await waitFor(() =>
      expect(screen.getAllByRole('row')[1]).toHaveTextContent('quick-2'),
    );
  });

  describe('workflow type search', () => {
    const twoTypes = [
      list.workflows[0],
      { ...list.workflows[0], workflowId: 'refund-7', runId: 'run-2', workflowType: 'RefundWorkflow' },
    ];
    // Serves the rows of the requested type, as the API does.
    const serveTypes = () =>
      get.mockImplementation((path: string, params?: { workflowType?: string }) =>
        Promise.resolve(
          path === '/clusters'
            ? clusters
            : { workflows: twoTypes.filter(w => !params?.workflowType || w.workflowType === params.workflowType) },
        ),
      );
    const workflowCalls = () => get.mock.calls.filter(([path]) => path === '/workflows');
    const field = () => screen.getByRole('combobox', { name: 'Workflow type' });

    it('suggests the types seen on the page and keeps them after one is picked', async () => {
      serveTypes();
      await renderInTestApp(<WorkflowsPage />);
      await screen.findByRole('link', { name: 'order-42' });

      act(() => field().focus());
      expect(await screen.findByRole('option', { name: 'RefundWorkflow' })).toBeInTheDocument();

      fireEvent.click(screen.getByRole('option', { name: 'OrderWorkflow' }));
      await waitFor(() =>
        expect(get).toHaveBeenLastCalledWith('/workflows', expect.objectContaining({ workflowType: 'OrderWorkflow' })),
      );
      expect(workflowCalls().filter(([, p]) => p.workflowType === 'OrderWorkflow')).toHaveLength(1);

      act(() => field().blur());
      act(() => field().focus());
      expect(await screen.findByRole('option', { name: 'RefundWorkflow' })).toBeInTheDocument();
    });

    it('picks a suggestion with the keyboard in one request', async () => {
      serveTypes();
      await renderInTestApp(<WorkflowsPage />);
      await screen.findByRole('link', { name: 'order-42' });
      const before = workflowCalls().length;

      act(() => field().focus());
      fireEvent.change(field(), { target: { value: 'Ref' } });
      fireEvent.keyDown(field(), { key: 'ArrowDown' });
      fireEvent.keyDown(field(), { key: 'Enter' });

      await waitFor(() =>
        expect(get).toHaveBeenLastCalledWith('/workflows', expect.objectContaining({ workflowType: 'RefundWorkflow' })),
      );
      expect(workflowCalls()).toHaveLength(before + 1);
    });

    it('accepts a typed value that is not suggested, on Enter', async () => {
      serveTypes();
      await renderInTestApp(<WorkflowsPage />);
      await screen.findByRole('link', { name: 'order-42' });

      fireEvent.change(field(), { target: { value: 'CustomWorkflow' } });
      fireEvent.keyDown(field(), { key: 'Enter' });

      await waitFor(() =>
        expect(get).toHaveBeenLastCalledWith('/workflows', expect.objectContaining({ workflowType: 'CustomWorkflow' })),
      );
    });

    it('sends no request per keystroke', async () => {
      serveTypes();
      await renderInTestApp(<WorkflowsPage />);
      await screen.findByRole('link', { name: 'order-42' });
      const before = workflowCalls().length;

      for (const value of ['O', 'Or', 'Ord', 'Order']) {
        fireEvent.change(field(), { target: { value } });
      }
      expect(workflowCalls()).toHaveLength(before);

      fireEvent.keyDown(field(), { key: 'Enter' });
      await waitFor(() => expect(workflowCalls()).toHaveLength(before + 1));
    });

    it('commits on blur, and removes the filter when the text is cleared', async () => {
      serveTypes();
      await renderInTestApp(<WorkflowsPage />);
      await screen.findByRole('link', { name: 'order-42' });

      fireEvent.change(field(), { target: { value: 'OrderWorkflow' } });
      fireEvent.focusOut(field());
      await waitFor(() =>
        expect(get).toHaveBeenLastCalledWith('/workflows', expect.objectContaining({ workflowType: 'OrderWorkflow' })),
      );

      fireEvent.change(field(), { target: { value: '' } });
      fireEvent.focusOut(field());
      await waitFor(() => expect(get.mock.lastCall?.[1]?.workflowType).toBeUndefined());
    });

    it('shows the type from the URL, and Clear filters empties the field', async () => {
      serveTypes();
      await renderInTestApp(<WorkflowsPage />, {
        routeEntries: ['/temporal/workflows?workflowType=RefundWorkflow'],
      });
      await screen.findByRole('link', { name: 'refund-7' });
      expect(field()).toHaveValue('RefundWorkflow');

      fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
      await waitFor(() => expect(field()).toHaveValue(''));
      expect(get.mock.lastCall?.[1]?.workflowType).toBeUndefined();
    });
  });

  it('formats durations as the largest two units', () => {
    expect(formatDuration(12)).toBe('12s');
    expect(formatDuration(184)).toBe('3m 4s');
    expect(formatDuration(3724)).toBe('1h 2m');
    expect(formatDuration(undefined)).toBe('—');
  });
});
