import { nativeSelectClasses } from '../primitives/input';
import {
  Children,
  isValidElement,
  useContext,
  useEffect,
  useState,
  type ReactNode,
  type SetStateAction,
} from 'react';
import { ArrowDown, ArrowUp, ArrowUpDown } from 'lucide-react';
import { EmptyState, ErrorState } from '../layout';
import { Button, Input } from '../primitives';
import { TablePreferenceScope } from './TablePreferenceScope';
import { cn } from '../primitives/cn';

export const filterChip =
  'rounded-full border border-border px-3 py-1.5 text-sm hover:bg-hover aria-pressed:border-accent aria-pressed:bg-accent-subtle aria-pressed:text-accent';

export function useTablePreference<T extends string | boolean | number | string[]>(
  key: string,
  initial: T,
) {
  const scope = useContext(TablePreferenceScope);
  const storageKey = scope ? `rb.table.${scope}.${key}` : undefined;
  const load = () => {
    if (!storageKey) return initial;
    try {
      const saved: unknown = JSON.parse(localStorage.getItem(storageKey) ?? 'null');
      const valid = Array.isArray(initial)
        ? Array.isArray(saved) && saved.every((item) => typeof item === 'string')
        : typeof saved === typeof initial;
      return valid ? (saved as T) : initial;
    } catch {
      return initial;
    }
  };
  const [saved, setSaved] = useState(() => ({ storageKey, value: load() }));
  if (saved.storageKey !== storageKey) setSaved({ storageKey, value: load() });
  const setValue = (change: SetStateAction<T>) =>
    setSaved(({ value }) => ({
      storageKey,
      value: typeof change === 'function' ? change(value) : change,
    }));
  useEffect(() => {
    if (!storageKey || saved.storageKey !== storageKey) return;
    try {
      localStorage.setItem(storageKey, JSON.stringify(saved.value));
    } catch {
      // The controls still work when storage is unavailable.
    }
  }, [storageKey, saved]);
  return [saved.value, setValue] as const;
}

export interface TableRow {
  id: string;
  cells: ReactNode[];
  /** Columns whose visible content is formatted, or rendered by another component. */
  values?: (string | number | null | undefined)[];
}

export interface DataTableProps {
  label: string;
  columns: string[];
  columnWidths?: string[];
  rows: TableRow[];
  filters?: ReactNode;
  emptyState?: ReactNode;
  /** Custom loading or error state below the still-interactive filters. */
  statusContent?: ReactNode;
  loading?: boolean;
  error?: string;
  onRetry?: () => void;
  cursor?: {
    hasMore: boolean;
    loading?: boolean;
    loadMore: () => void;
    label?: string;
  };
  className?: string;
  searchLabel?: string;
  searchable?: boolean;
  unsortable?: string[];
  /** Split panes and wide reports respond to the width available inside the card. */
  stackAt?: 'compact' | 'wide';
  framed?: boolean;
  numericColumns?: string[];
  /** Omit only when the list already has a sort selector. */
  mobileSort?: boolean;
  filterColumns?: string[];
}

function cellText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return Children.toArray(node).map(cellText).join(' ');
  if (isValidElement<{ children?: ReactNode; label?: string }>(node))
    return node.props.label ?? cellText(node.props.children);
  return '';
}

// Keep the alternative sort control at exactly the breakpoint where the header disappears.
const layouts = {
  default: {
    table: 'max-md:stacked-table',
    sort: 'max-md:flex',
  },
  compact: { table: '@max-[36rem]:stacked-table', sort: '@max-[36rem]:flex' },
  wide: { table: '@max-[64rem]:stacked-table', sort: '@max-[64rem]:flex' },
};

export function stackedCell(column: string, index: number) {
  const title = index === 0;
  const action = ['Actions', 'Review', 'Transcript'].includes(column);
  const wide =
    title ||
    ['Actions', 'Review', 'Destination', 'Reason', 'Evidence', 'Entry', 'Runbook'].includes(column);
  return { 'data-label': title || action ? undefined : column, 'data-wide': wide ? '' : undefined };
}

const perPage = 25;
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

export function DataTable({
  label,
  columns,
  columnWidths,
  rows,
  filters,
  emptyState,
  statusContent,
  loading,
  error,
  onRetry,
  cursor,
  className,
  searchLabel,
  searchable = true,
  unsortable = [],
  framed = false,
  stackAt,
  numericColumns = [],
  mobileSort = true,
  filterColumns = [],
}: DataTableProps) {
  const layout = layouts[stackAt ?? 'default'];
  const [search, setSearch] = useTablePreference<string>(`${label}.search`, '');
  const [sort, setSort] = useTablePreference<string>(`${label}.sort`, '');
  const [filtersSaved, saveFilters] = useTablePreference<string>(`${label}.facets`, '');
  const activeFilters = new URLSearchParams(filtersSaved);
  const [page, setPage] = useState(0);
  const descending = sort.startsWith('-');
  const sortColumn = columns.indexOf(descending ? sort.slice(1) : sort);
  const needle = searchable ? search.trim().toLocaleLowerCase() : '';
  const value = (row: TableRow, column: number) =>
    row.values?.[column] ?? cellText(row.cells[column]);
  const facets = filterColumns.map((name) => {
    const index = columns.indexOf(name);
    const selected = activeFilters.get(name) ?? '';
    const options = new Set(rows.map((row) => String(value(row, index))).filter(Boolean));
    if (selected) options.add(selected);
    return { name, index, selected, options: [...options].sort(collator.compare) };
  });
  const hasFilter = facets.some(({ selected }) => selected);
  const matches = rows.filter(
    (row) =>
      facets.every(({ index, selected }) => !selected || String(value(row, index)) === selected) &&
      (!needle ||
        columns.some((_, index) => String(value(row, index)).toLocaleLowerCase().includes(needle))),
  );
  if (sortColumn >= 0) {
    matches.sort((a, b) => {
      const av = value(a, sortColumn);
      const bv = value(b, sortColumn);
      const order =
        typeof av === 'number' && typeof bv === 'number'
          ? av - bv
          : collator.compare(String(av), String(bv));
      return descending ? -order : order;
    });
  }
  const pages = Math.max(1, Math.ceil(matches.length / perPage));
  const currentPage = Math.min(page, pages - 1);
  const visible = cursor
    ? matches
    : matches.slice(currentPage * perPage, (currentPage + 1) * perPage);
  return (
    <div className={cn('grid min-w-0 gap-3', className)}>
      {(searchable || filters || facets.length > 0) && (
        <div className={cn('flex flex-wrap items-center gap-2', framed && 'px-4 pt-4')}>
          {searchable && (
            <Input
              type="search"
              aria-label={searchLabel ?? `Search ${label.toLowerCase()}`}
              placeholder="Search…"
              value={search}
              className="w-full sm:max-w-xs"
              onChange={(event) => {
                setSearch(event.target.value);
                setPage(0);
              }}
            />
          )}
          {facets.map(({ name, selected, options }) => (
            <label key={name} className="flex min-w-0 max-w-full items-center gap-2 text-sm">
              {name}
              <select
                className={cn(nativeSelectClasses, 'w-auto')}
                aria-label={`Filter ${label.toLowerCase()} by ${name.toLowerCase()}`}
                value={selected}
                onChange={(event) => {
                  if (event.target.value) activeFilters.set(name, event.target.value);
                  else activeFilters.delete(name);
                  saveFilters(activeFilters.toString());
                  setPage(0);
                }}
              >
                <option value="">Any</option>
                {options.map((option) => (
                  <option key={option}>{option}</option>
                ))}
              </select>
            </label>
          ))}
          {filters}
        </div>
      )}
      {statusContent ? (
        statusContent
      ) : loading ? (
        <p role="status">Loading {label.toLowerCase()}…</p>
      ) : error ? (
        <ErrorState message={error} onRetry={onRetry} />
      ) : visible.length === 0 ? (
        needle || hasFilter ? (
          <EmptyState
            title="No matching rows"
            description={
              cursor?.hasMore
                ? 'Search applies to loaded rows. Load more to continue searching.'
                : undefined
            }
            action={
              <Button
                variant="secondary"
                onClick={() => {
                  setSearch('');
                  saveFilters('');
                  setPage(0);
                }}
              >
                {hasFilter ? 'Clear filters' : 'Clear search'}
              </Button>
            }
          />
        ) : (
          (emptyState ?? <EmptyState title={`No ${label.toLowerCase()} yet`} />)
        )
      ) : (
        <div
          // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- allow keyboard scrolling of wide tables
          tabIndex={0}
          role="region"
          aria-label={`${label} table`}
          className={cn(
            'min-w-0 overflow-x-auto rounded-lg bg-surface',
            stackAt && '@container',
            !framed && 'border border-edge shadow-card',
          )}
        >
          {mobileSort && columns.some((column) => !unsortable.includes(column)) && (
            <label
              className={cn(
                'hidden items-center gap-2 px-4 py-2 text-xs text-fg-muted',
                layout.sort,
              )}
            >
              Sort
              <select
                aria-label={`Sort ${label.toLowerCase()} by column`}
                value={sort}
                className={cn(nativeSelectClasses, 'min-w-0 flex-1')}
                onChange={(event) => {
                  setSort(event.target.value);
                  setPage(0);
                }}
              >
                <option value="">Default order</option>
                {columns
                  .filter((column) => !unsortable.includes(column))
                  .flatMap((column) => [
                    <option key={column} value={column}>
                      {column} ↑
                    </option>,
                    <option key={'-' + column} value={'-' + column}>
                      {column} ↓
                    </option>,
                  ])}
              </select>
            </label>
          )}
          <table
            role="table"
            aria-label={label}
            className={cn(
              'w-full text-left text-base leading-5 tabular-nums',
              columnWidths && 'md:table-fixed',
              layout.table,
            )}
          >
            {columnWidths && (
              <colgroup className="max-md:hidden">
                {columnWidths.map((width, index) => (
                  <col key={columns[index]} style={{ width }} />
                ))}
              </colgroup>
            )}
            <thead role="rowgroup" className="text-xs leading-4 text-fg-muted">
              <tr role="row">
                {columns.map((column, index) => {
                  const selected = index === sortColumn;
                  const Arrow = selected ? (descending ? ArrowDown : ArrowUp) : ArrowUpDown;
                  return (
                    <th
                      role="columnheader"
                      key={column}
                      scope="col"
                      aria-label={column}
                      aria-sort={selected ? (descending ? 'descending' : 'ascending') : undefined}
                      className={cn(
                        'whitespace-nowrap px-2 py-[9px] font-medium sm:px-4',
                        columnWidths && 'whitespace-normal',
                        stackAt && 'whitespace-normal sm:px-2 first:pl-4 last:pr-4',
                        (column === 'Actions' || numericColumns.includes(column)) && 'text-right',
                      )}
                    >
                      {unsortable.includes(column) ? (
                        column
                      ) : (
                        <button
                          type="button"
                          className={cn(
                            'inline-flex min-h-11 items-center gap-1.5 rounded-sm hover:text-accent sm:min-h-0',
                            stackAt && 'gap-1 text-inherit',
                          )}
                          onClick={() => {
                            setSort(selected && !descending ? `-${column}` : column);
                            setPage(0);
                          }}
                        >
                          {column}
                          <Arrow aria-hidden className="size-3 shrink-0 text-fg-muted" />
                        </button>
                      )}
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody role="rowgroup" className="divide-y divide-border">
              {visible.map(({ id, cells }) => (
                <tr
                  role="row"
                  key={id}
                  className="border-t border-border hover:bg-hover focus-within:bg-hover"
                >
                  {cells.map((cell, index) => (
                    <td
                      role="cell"
                      key={columns[index]}
                      {...stackedCell(columns[index]!, index)}
                      className={cn(
                        'px-2 py-[11px] align-middle sm:px-4',
                        (columnWidths || stackAt) && 'wrap-anywhere',
                        stackAt && 'sm:px-2 first:pl-4 last:pr-4',
                        columns[index] === 'Actions' && 'text-right md:[&>div]:justify-end',
                        numericColumns.includes(columns[index]!) && 'text-right',
                      )}
                    >
                      {cell}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {cursor?.hasMore && (
        <div className={cn('flex flex-wrap items-center gap-3', framed && 'px-4 pb-4')}>
          <Button variant="secondary" disabled={cursor.loading} onClick={cursor.loadMore}>
            {cursor.loading ? 'Loading…' : (cursor.label ?? 'Load more')}
          </Button>
          <p className="text-xs text-fg-muted">
            {searchable
              ? 'Search and sorting apply to loaded rows.'
              : 'Sorting applies to loaded rows.'}
          </p>
        </div>
      )}
      {!cursor && pages > 1 && (
        <div className={cn('flex flex-wrap items-center gap-3', framed && 'px-4 pb-4')}>
          <Button
            variant="secondary"
            disabled={currentPage === 0}
            onClick={() => setPage(currentPage - 1)}
          >
            Previous
          </Button>
          <Button
            variant="secondary"
            disabled={currentPage + 1 === pages}
            onClick={() => setPage(currentPage + 1)}
          >
            Next
          </Button>
          <p role="status" className="text-xs text-fg-muted">
            Page {currentPage + 1} of {pages} · Paginated in your browser
          </p>
        </div>
      )}
    </div>
  );
}
