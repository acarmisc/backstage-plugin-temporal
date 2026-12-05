import {
  ButtonIcon,
  Flex,
  SearchField,
  Select,
  Tag,
  TagGroup,
  Text,
  Tooltip,
  TooltipTrigger,
} from '@backstage/ui';
import CloseIcon from '@material-ui/icons/Close';

export type FilterSelectOption = {
  id: string;
  label: string;
};

export type FilterSelectConfig = {
  label: string;
  placeholder?: string;
  options: FilterSelectOption[];
  value: string[];
  onChange: (next: string[]) => void;
};

/**
 * Canonical FilterBar for all CES Backstage plugins.
 *
 * Layout: SearchField (flex 1, max 360) + N Selects (w 200) + Clear + count
 * Active tags row below, removable.
 *
 * Mirrors ai-agents AgentFiltersBar so tables+filters are coherent.
 */
export function FilterBar({
  search,
  onSearch,
  searchPlaceholder = 'Search…',
  selects = [],
  activeTags = [],
  onRemoveTag,
  onClear,
  resultCount,
  resultLabel = 'risultati',
}: {
  search?: string;
  onSearch?: (v: string) => void;
  searchPlaceholder?: string;
  selects?: FilterSelectConfig[];
  activeTags?: { id: string; label: string }[];
  onRemoveTag?: (id: string) => void;
  onClear?: () => void;
  resultCount?: number;
  resultLabel?: string;
}) {
  const hasFilters =
    Boolean(search) ||
    selects.some(s => s.value.length > 0) ||
    activeTags.length > 0;

  const toStrings = (v: unknown): string[] => {
    if (Array.isArray(v)) return v.map(String);
    if (v instanceof Set) return Array.from(v, String);
    return v === null || v === undefined ? [] : [String(v)];
  };

  return (
    <Flex direction="column" gap="3" mb="4">
      <Flex align="center" gap="3" style={{ flexWrap: 'wrap' }}>
        {onSearch !== undefined && (
          <div style={{ flex: '1 1 220px', maxWidth: 360 }}>
            <SearchField
              aria-label="Search"
              placeholder={searchPlaceholder}
              size="small"
              value={search ?? ''}
              onChange={onSearch}
            />
          </div>
        )}

        {selects.map(sel => (
          <div key={sel.label} style={{ width: 200 }}>
            <Select
              aria-label={sel.label}
              placeholder={sel.placeholder ?? sel.label}
              size="small"
              selectionMode="multiple"
              options={sel.options}
              value={sel.value}
              onChange={next => sel.onChange(toStrings(next))}
            />
          </div>
        ))}

        {hasFilters && onClear && (
          <TooltipTrigger>
            <ButtonIcon
              aria-label="Clear filters"
              variant="tertiary"
              size="small"
              icon={<CloseIcon />}
              onPress={onClear}
            />
            <Tooltip>Clear filters</Tooltip>
          </TooltipTrigger>
        )}

        {resultCount !== undefined && (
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
        )}
      </Flex>

      {activeTags.length > 0 && onRemoveTag && (
        <TagGroup
          aria-label="Active filters"
          onRemove={keys => keys.forEach(k => onRemoveTag(String(k)))}
        >
          {activeTags.map(t => (
            <Tag key={t.id} id={t.id} size="small">
              {t.label}
            </Tag>
          ))}
        </TagGroup>
      )}
    </Flex>
  );
}
