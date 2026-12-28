/*
 * Copyright 2026 The Backstage Temporal plugin authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { fireEvent, screen, waitFor } from '@testing-library/react';
import { renderInTestApp } from '@backstage/test-utils';
import { Link } from '@backstage/core-components';
import { useUrlParams, withQuery } from './links';

/** Shows the workflow id of the current URL and links to another one. */
function Probe() {
  const params = useUrlParams();
  return (
    <>
      <p>current: {params.get('workflowId')}</p>
      <Link to="/temporal/workflow?workflowId=b">next workflow</Link>
    </>
  );
}

describe('useUrlParams', () => {
  it('reads the query of the page it is rendered on', async () => {
    await renderInTestApp(<Probe />, { routeEntries: ['/temporal/workflow?workflowId=a'] });
    expect(screen.getByText('current: a')).toBeInTheDocument();
  });

  it('follows in-app navigation to a link with another query', async () => {
    await renderInTestApp(<Probe />, { routeEntries: ['/temporal/workflow?workflowId=a'] });
    fireEvent.click(screen.getByRole('link', { name: 'next workflow' }));
    await waitFor(() => expect(screen.getByText('current: b')).toBeInTheDocument());
  });
});

describe('withQuery', () => {
  it('leaves out undefined values', () => {
    expect(withQuery('/x', { a: '1', b: undefined })).toBe('/x?a=1');
    expect(withQuery('/x', {})).toBe('/x');
  });
});
