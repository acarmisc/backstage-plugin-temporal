/*
 * Copyright 2026 The Backstage Temporal plugin authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { render, screen } from '@testing-library/react';
import { FreshnessBadge } from './StatusBadge';

const GREEN = '#16a34a';
const RED = '#dc2626';
const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3600e3).toISOString();

describe('FreshnessBadge', () => {
  it('judges a weekly stream against its own cadence, not the one-day default', () => {
    // Three days since the last success: late for a daily stream, normal for a weekly one.
    const { unmount } = render(<FreshnessBadge lastSuccessAt={hoursAgo(73)} intervalSeconds={7 * 24 * 3600} />);
    expect(screen.getByText('3 d ago')).toHaveStyle({ background: GREEN });
    unmount();

    render(<FreshnessBadge lastSuccessAt={hoursAgo(73)} />);
    expect(screen.getByText('3 d ago')).toHaveStyle({ background: RED });
  });
});
