/*
 * Copyright 2026 The Backstage Temporal plugin authors
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState } from 'react';
import {
  ButtonIcon,
  Combobox,
  Flex,
  Select,
  Text,
  Tooltip,
  TooltipTrigger,
} from '@backstage/ui';
import CloseIcon from '@material-ui/icons/Close';

/** Single selects report one key (or null), multiple selects an array. */
function toIds(next: unknown): string[] {
  if (Array.isArray(next)) return next.map(String);
  return next === null || next === undefined ? [] : [String(next)];
}

type FilterSelect = {
  label: string;
  placeholder?: string;
  options: { id: string; label: string }[];
  /** Selected ids: one at most, unless `multiple` is set. */
  value: string[];
  multiple?: boolean;
  onChange: (next: string[]) => void;
};

/**
 * Free-text search with suggestions, selects and result count for list pages.
 * Typing only changes the field. A value is committed (passed to `onSearch`)
 * on Enter, on blur or when a suggestion is picked, so each commit is one request.
 */
export function FilterBar({
  search,
  onSearch,
  searchLabel,
  searchOptions,
  selects,
  onClear,
  resultCount,
  resultLabel,
}: {
  search: string;
  onSearch: (v: string) => void;
  searchLabel: string;
  /** Suggestions for the search field. Any typed value is still accepted. */
  searchOptions: string[];
  selects: FilterSelect[];
  onClear?: () => void;
  resultCount: number;
  resultLabel: string;
}) {
  const [draft, setDraft] = useState(search);
  // Refs hold the latest text inside event handlers, before React re-renders.
  const latest = useRef(search);
  const committed = useRef(search);
  useEffect(() => {
    latest.current = search;
    committed.current = search;
    setDraft(search);
  }, [search]);

  const type = (v: string) => {
    latest.current = v;
    setDraft(v);
  };
  const commit = () => {
    if (latest.current === committed.current) return;
    committed.current = latest.current;
    onSearch(latest.current);
  };

  return (
    <Flex align="center" gap="3" mb="4" style={{ flexWrap: 'wrap' }}>
      <div style={{ flex: '1 1 220px', maxWidth: 360 }}>
        <Combobox
          aria-label={searchLabel}
          placeholder={searchLabel}
          size="small"
          allowsCustomValue
          options={searchOptions.map(o => ({ id: o, label: o }))}
          search={{ inputValue: draft, onInputChange: type }}
          onSelectionChange={key => {
            if (key === null) return;
            type(String(key));
            commit();
          }}
          onKeyDown={e => {
            if (e.key === 'Enter') commit();
          }}
          onBlur={commit}
        />
      </div>

      {selects.map(sel => (
        <div key={sel.label} style={{ width: 200 }}>
          <Select
            aria-label={sel.label}
            placeholder={sel.placeholder ?? sel.label}
            size="small"
            selectionMode={sel.multiple ? 'multiple' : 'single'}
            options={sel.options}
            value={sel.multiple ? sel.value : (sel.value[0] ?? null)}
            onChange={next => sel.onChange(toIds(next))}
          />
        </div>
      ))}

      {onClear && (
        <TooltipTrigger>
          <ButtonIcon
            aria-label="Clear filters"
            variant="tertiary"
            size="small"
            icon={<CloseIcon />}
            onPress={() => {
              type('');
              onClear();
            }}
          />
          <Tooltip>Clear filters</Tooltip>
        </TooltipTrigger>
      )}

      <Text
        variant="body-small"
        color="secondary"
        style={{ marginLeft: 'auto' }}
      >
        <Text as="strong" variant="body-small" weight="bold">
          {resultCount}
        </Text>{' '}
        {resultLabel}
      </Text>
    </Flex>
  );
}
