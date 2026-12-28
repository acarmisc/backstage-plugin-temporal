/*
 * Copyright 2026 The Backstage Temporal plugin authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, renderHook } from '@testing-library/react';
import { useLoad } from './hooks';

/** One interval at a time: each tick must render before the next one is scheduled. */
async function tick(times: number) {
  for (let i = 0; i < times; i++) {
    await act(async () => jest.advanceTimersByTime(1000));
  }
}

function setHidden(hidden: boolean) {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
}

describe('useLoad', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    setHidden(false);
  });
  afterEach(() => {
    jest.useRealTimers();
    setHidden(false);
  });

  it('polls at the interval and stops when the interval is removed', async () => {
    const load = jest.fn(() => Promise.resolve('x'));
    const { rerender } = renderHook(({ ms }) => useLoad(load, [], ms), { initialProps: { ms: 1000 as number | undefined } });
    expect(load).toHaveBeenCalledTimes(1);

    await tick(3);
    expect(load).toHaveBeenCalledTimes(4);

    rerender({ ms: undefined });
    await act(async () => jest.advanceTimersByTime(3000));
    expect(load).toHaveBeenCalledTimes(4);
  });

  it('does not poll while the tab is hidden, and keeps the data', async () => {
    const load = jest.fn(() => Promise.resolve('kept'));
    const { result } = renderHook(() => useLoad(load, [], 1000));
    await act(async () => jest.advanceTimersByTime(0));
    expect(result.current.data).toBe('kept');

    setHidden(true);
    await tick(5);
    expect(load).toHaveBeenCalledTimes(1);
    expect(result.current.data).toBe('kept');

    setHidden(false);
    await tick(1);
    expect(load).toHaveBeenCalledTimes(2);
  });
});
