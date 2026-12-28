import { valueLabel } from './format';
import { useState } from 'react';
import { ListFilter, X } from 'lucide-react';
import { Button } from '../../ui/primitives/button';
import { nativeSelectClasses, Input } from '../../ui/primitives/input';
import { Popover, PopoverContent, PopoverTrigger } from '../../ui/primitives/popover';
import { useFilterNames } from './useFilterNames';
import { useAnalyticsBreakdown } from './api';
import {
  choices,
  splits,
  parsePreset,
  dimensions,
  presets,
  validRange,
  validFilter,
  type AnalyticsSearch,
  type Dimension,
  type Filters,
  type Bucket,
  type Split,
} from './filters';

export interface ReportProps {
  org: string;
  filters: Filters;
  search: AnalyticsSearch;
  onChange: (next: AnalyticsSearch) => void;
}
export const labels = {
  runner_group: 'Runner',
  project: 'Project',
  runbook: 'Runbook',
  model: 'Model',
  agent: 'Agent',
  status: 'Status',
  start_kind: 'Started by',
};
export const selectClass = nativeSelectClasses;
export function DateControls({
  filters,
  search,
  onChange,
  lastDay,
}: Pick<ReportProps, 'search' | 'onChange'> & {
  filters: Pick<Filters, 'from' | 'to'>;
  lastDay?: { active: boolean; select: () => void };
}) {
  const { from, to } = filters;
  const [custom, setCustom] = useState(Boolean(search.from));
  const [start, setStart] = useState(from);
  const [end, setEnd] = useState(to);
  const valid = validRange(start, end);
  return (
    <>
      <div>
        <select
          aria-label="Date range"
          className={selectClass}
          value={custom ? 'custom' : lastDay?.active ? '24h' : (search.range ?? 30)}
          onChange={(e) => {
            const key = e.target.value;
            setCustom(key === 'custom');
            if (key === '24h') return lastDay?.select();
            if (key !== 'custom')
              onChange({ ...search, from: undefined, to: undefined, range: parsePreset(key) });
          }}
        >
          {lastDay && <option value="24h">Last 24 hours</option>}
          {Object.entries(presets).map(([key, title]) => (
            <option value={key} key={key}>
              {title}
            </option>
          ))}
          <option value="custom">Custom</option>
        </select>
      </div>
      {custom ? (
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (valid) onChange({ ...search, range: undefined, from: start, to: end });
          }}
        >
          <Input
            className="w-auto max-w-full text-sm"
            type="date"
            aria-label="From"
            value={start}
            onChange={(e) => setStart(e.target.value)}
          />
          <Input
            className="w-auto max-w-full text-sm"
            type="date"
            aria-label="To"
            value={end}
            onChange={(e) => setEnd(e.target.value)}
          />
          <Button type="submit" variant="secondary" disabled={!valid}>
            Apply
          </Button>
          {!valid && (
            <span role="alert" className="text-xs text-danger">
              Choose up to 731 days in order.
            </span>
          )}
        </form>
      ) : null}
    </>
  );
}
interface OptionsProps {
  org: string;
  filters: Filters;
  field: Dimension;
  add: (value: string, label?: string) => void;
}
function FilterOptions(props: OptionsProps) {
  const { field } = props;
  if (field === 'status' || field === 'start_kind') {
    return (
      <Options
        {...props}
        options={choices[field].map((key) => ({ key, label: valueLabel(field, key) }))}
      />
    );
  }
  return <CatalogOptions {...props} />;
}
function CatalogOptions(props: OptionsProps) {
  const { field, filters, org } = props;
  const query = useAnalyticsBreakdown(org, { ...filters, [field]: undefined }, field);
  if (query.isPending) return <p role="status">Loading…</p>;
  return <Options {...props} options={query.data?.items ?? []} error={query.isError} />;
}
function Options({
  field,
  filters,
  add,
  options,
  error,
}: OptionsProps & { options: { key: string; label: string }[]; error?: boolean }) {
  const [term, setTerm] = useState('');
  const visible = options.filter(
    (item) =>
      item.key !== 'untied' &&
      validFilter(field, item.key) &&
      !filters[field]?.some((value) => value === item.key) &&
      [item.label, item.key].join(' ').toLowerCase().includes(term.toLowerCase()),
  );
  return (
    <>
      <Input
        type="search"
        aria-label="Search values"
        placeholder="Search values…"
        value={term}
        onChange={(e) => setTerm(e.target.value)}
      />
      <div className="grid max-h-56 overflow-auto text-sm">
        {visible.map(({ key, label }) => (
          <button
            type="button"
            key={key}
            className="rounded px-2 py-2 text-left break-all hover:bg-hover"
            onClick={() => add(key, label)}
          >
            {label}
            {field !== 'status' && field !== 'start_kind' && key !== label && (
              <span className="block text-xs text-fg-muted">{key}</span>
            )}
          </button>
        ))}
        {!visible.length && (
          <p className="p-2 text-fg-muted">
            {error ? 'Could not load values.' : 'No matching values.'}
          </p>
        )}
        {field !== 'status' &&
          field !== 'start_kind' &&
          validFilter(field, term.trim()) &&
          !visible.some((v) => v.key === term.trim()) && (
            <Button variant="secondary" onClick={() => add(term.trim())}>
              Use {field === 'model' ? 'profile name' : 'ID'}
            </Button>
          )}
      </div>
    </>
  );
}
export function Controls(props: ReportProps & { runner?: boolean }) {
  const { org, filters, search, onChange, runner } = props;
  const { name, remember } = useFilterNames(org, search, filters, runner);
  const [field, setField] = useState<Dimension>('project');
  const [open, setOpen] = useState(false);
  const fields = dimensions.filter((key) => !runner || key !== 'runner_group');
  const active = fields.flatMap((key) =>
    (search[key] ?? []).map((value) => ({ key, value, label: name(key, value) })),
  );
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <DateControls key={search.range ?? search.from + ':' + search.to} {...props} />
      {(!search.view || search.view === 'overview' || search.view === 'costs') && (
        <BucketControl search={search} onChange={onChange} />
      )}
      {(runner || search.view === 'costs') && (
        <SplitControl
          search={search}
          onChange={onChange}
          split={search.split ?? (runner ? 'runbook' : 'runner_group')}
          options={runner ? ['runbook', 'agent', 'model'] : splits}
        />
      )}
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button variant="secondary">
            <ListFilter />
            Add filter
          </Button>
        </PopoverTrigger>
        <PopoverContent aria-label="Add filter" align="start" className="grid max-w-[90vw] gap-2">
          <select
            className={selectClass}
            aria-label="Filter by"
            value={field}
            onChange={(e) => setField(e.target.value as Dimension)}
          >
            {fields.map((key) => (
              <option key={key} value={key}>
                {labels[key]}
              </option>
            ))}
          </select>
          <FilterOptions
            key={field}
            org={org}
            filters={filters}
            field={field}
            add={(value, label) => {
              if (label) remember(field, value, label);
              onChange({ ...search, [field]: [...new Set([...(search[field] ?? []), value])] });
              setOpen(false);
            }}
          />
        </PopoverContent>
      </Popover>
      {active.map(({ key, value, label }) => (
        <button
          key={key + value}
          type="button"
          aria-label={'Remove ' + labels[key] + ' ' + label}
          className="flex min-h-11 sm:min-h-[34px] max-w-full items-center gap-1 rounded-md bg-accent-subtle px-2 text-xs text-accent"
          onClick={() => {
            const rest = search[key]?.filter((v) => v !== value);
            onChange({ ...search, [key]: rest?.length ? rest : undefined });
          }}
        >
          <span className="break-all">
            {labels[key]} · {label}
          </span>
          <X className="size-3 shrink-0" />
        </button>
      ))}
      {(active.length > 0 || search.from || search.range !== undefined) && (
        <Button
          variant="ghost"
          onClick={() =>
            onChange({ view: search.view, bucket: search.bucket, split: search.split })
          }
        >
          Reset
        </Button>
      )}
      <span className="text-xs text-fg-muted sm:ml-auto">
        {filters.from} to {filters.to} · {filters.tz}
      </span>
    </div>
  );
}

export function SplitControl({
  search,
  onChange,
  split,
  options,
}: Pick<ReportProps, 'search' | 'onChange'> & { split: Split; options: readonly Split[] }) {
  return (
    <label className="flex w-fit items-center gap-2 whitespace-nowrap text-sm">
      Split by
      <select
        className={selectClass}
        value={split}
        onChange={(e) => onChange({ ...search, split: e.target.value as Split })}
      >
        {options.map((key) => (
          <option key={key} value={key}>
            {labels[key]}
          </option>
        ))}
      </select>
    </label>
  );
}

export function BucketControl({ search, onChange }: Pick<ReportProps, 'search' | 'onChange'>) {
  return (
    <label className="flex w-fit items-center gap-2 whitespace-nowrap text-sm">
      Group by
      <select
        className={selectClass}
        value={search.bucket ?? 'day'}
        onChange={(e) => onChange({ ...search, bucket: e.target.value as Bucket })}
      >
        <option value="day">Day</option>
        <option value="month">Month</option>
      </select>
    </label>
  );
}
