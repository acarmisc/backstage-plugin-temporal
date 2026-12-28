/*
 * Copyright 2026 The Backstage Temporal plugin authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { InfoCard, MarkdownContent } from '@backstage/core-components';
import { Typography } from '@material-ui/core';

/**
 * The Markdown the workflow sets about itself: `details` when it started, and `current`,
 * which is its live state while it runs and its outcome once it has closed. Both come from
 * outside, so MarkdownContent renders them (sanitised); nothing is injected as HTML.
 * Renders nothing when there is nothing to say. Long text scrolls inside the card.
 */
export function WorkflowNotes({ details, current, running }: { details?: string; current?: string; running: boolean }) {
  if (!details && !current) return null;
  return (
    <InfoCard title="Details">
      {details && <MarkdownContent content={details} />}
      {current && (
        <div style={{ marginTop: details ? 16 : 0, maxHeight: 320, overflow: 'auto' }}>
          <Typography variant="overline" color="textSecondary" component="div">
            {running ? 'Now' : 'Outcome'}
          </Typography>
          <MarkdownContent content={current} />
        </div>
      )}
    </InfoCard>
  );
}
