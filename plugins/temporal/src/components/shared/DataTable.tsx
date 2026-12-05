import { useEffect, useState } from 'react';
import { Button, Flex, Table, Text, type ColumnConfig } from '@backstage/ui';

const PAGE = 30;

/**
 * Canonical DataTable for all CES Backstage plugins.
 *
 * Wraps @backstage/ui Table with coherent emptyState, pagination and
 * selection. Mirrors ai-agents FleetOverview/RecentRuns so every
 * plugin filter-bar+table pair looks the same.
 */
export function DataTable<T extends { id: string }>({
  columns,
  data,
  emptyMessage = 'Nessun risultato',
  selected,
  onSelect,
  pageSize = PAGE,
}: {
  columns: ColumnConfig<T>[];
  data: T[];
  emptyMessage?: string;
  selected?: string[];
  onSelect?: (id: string) => void;
  pageSize?: number;
}) {
  const [displayCount, setDisplayCount] = useState(pageSize);

  useEffect(() => {
    setDisplayCount(pageSize);
  }, [data.length, pageSize]);

  const rows = data.slice(0, displayCount);

  return (
    <>
      <Table<T>
        columnConfig={columns}
        data={rows}
        pagination={{ type: 'none' }}
        selection={
          onSelect
            ? {
                mode: 'single',
                behavior: 'replace',
                selected: selected ?? [],
                onSelectionChange: keys => {
                  if (keys === 'all') return;
                  const [key] = Array.from(keys);
                  if (key !== undefined) onSelect(String(key));
                },
              }
            : undefined
        }
        emptyState={
          <Text as="p" color="secondary" style={{ textAlign: 'center' }}>
            {emptyMessage}
          </Text>
        }
      />

      {data.length > displayCount && (
        <Flex justify="center" p="3">
          <Button
            variant="tertiary"
            size="small"
            onPress={() => setDisplayCount(n => n + pageSize)}
          >
            Mostra altri ({data.length - displayCount} rimanenti)
          </Button>
        </Flex>
      )}
    </>
  );
}
