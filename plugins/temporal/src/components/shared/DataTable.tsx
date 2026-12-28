/*
 * Copyright 2026 The Backstage Temporal plugin authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { Table, Text, type ColumnConfig, type SortState } from '@backstage/ui';

/**
 * Table without paging of its own: the page owns token paging, and sorting
 * (if any) only reorders the rows it was given.
 */
export function DataTable<T extends { id: string }>({
  columns,
  data,
  emptyMessage,
  isPending,
  isStale,
  sort,
}: {
  columns: ColumnConfig<T>[];
  /** `undefined` until the first load has finished: shows the skeleton. */
  data?: T[];
  emptyMessage?: string;
  isPending?: boolean;
  isStale?: boolean;
  sort?: SortState;
}) {
  return (
    <Table<T>
      columnConfig={columns}
      data={data}
      isPending={isPending}
      isStale={isStale}
      sort={sort}
      pagination={{ type: 'none' }}
      emptyState={
        emptyMessage && (
          <Text as="p" color="secondary" style={{ textAlign: 'center' }}>
            {emptyMessage}
          </Text>
        )
      }
    />
  );
}
