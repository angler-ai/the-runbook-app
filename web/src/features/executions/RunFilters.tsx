import { useEffect, useId, useState, type ReactNode } from 'react';
import { useDirectoryUsers, useMe } from '../../api/hooks';
import { useServiceTokens } from '../admin/hooks';
import {
  Button,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../ui/primitives';
import { SearchPicker } from '../../ui/primitives/SearchPicker';
import { choices } from '../analytics/filters';
import { valueLabel } from '../analytics/format';
import type { ExecutionFilters } from './filters';

export function RunFilters({
  filters,
  onFiltersChange,
  children,
  project,
}: {
  filters: ExecutionFilters;
  onFiltersChange: (next: ExecutionFilters) => void;
  children?: ReactNode;
  project?: string;
}) {
  const me = useMe().data;
  const users = useDirectoryUsers(me?.org.id);
  const tokens = useServiceTokens({ enabled: !!me?.credential.scopes?.includes('tokens:manage') });
  const id = useId();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState(filters.text ?? '');
  const [previous, setPrevious] = useState(filters.text);
  if (previous !== filters.text) {
    setPrevious(filters.text);
    setText(filters.text ?? '');
  }
  useEffect(() => {
    if (text === (filters.text ?? '')) return;
    const timer = setTimeout(() => onFiltersChange({ ...filters, text }), 300);
    return () => clearTimeout(timer);
  }, [text, filters, onFiltersChange]);
  const options = [
    { value: '', label: 'Everyone' },
    ...(users.data ?? []).map((u) => ({ value: 'human:' + u.id, label: u.name })),
    ...(users.data ?? []).map((u) => ({ value: 'agent:' + u.id, label: 'Agent for ' + u.name })),
    ...(tokens.data ?? [])
      .filter((t) => !project || t.project_id === project)
      .map((t) => ({ value: 'service:' + t.id, label: 'Token · ' + t.name })),
  ];
  const invalid = !!(filters.from && filters.to && filters.from > filters.to);
  return (
    <>
      <Button
        variant="secondary"
        className="justify-self-start sm:hidden"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen(!open)}
      >
        Filters{invalid ? ' · Check dates' : ''}
      </Button>
      <div id={id} className={(open ? '' : 'hidden ') + '@container w-full min-w-0 sm:block'}>
        <div className="grid min-w-0 grid-cols-1 items-end gap-2 @min-[24rem]:grid-cols-2 @min-[40rem]:grid-cols-4 @min-[80rem]:grid-cols-7">
          <Label className="grid min-w-0 gap-1 text-xs">
            Search title or tags
            <Input type="search" value={text} onChange={(e) => setText(e.target.value)} />
          </Label>
          <div className="grid min-w-0 gap-1">
            <Label className="text-xs" htmlFor={id + 'actor'}>
              Started by
            </Label>
            <SearchPicker
              id={id + 'actor'}
              label="people, agents and tokens"
              value={filters.actor ?? ''}
              options={options}
              onChange={(actor) => onFiltersChange({ ...filters, actor })}
            />
          </div>
          <div className="grid min-w-0 gap-1">
            <Label className="text-xs" htmlFor={id + 'trigger'}>
              Trigger
            </Label>
            <Select
              value={filters.trigger || 'all'}
              onValueChange={(value) =>
                onFiltersChange({ ...filters, trigger: value === 'all' ? '' : value })
              }
            >
              <SelectTrigger id={id + 'trigger'}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All triggers</SelectItem>
                {choices.start_kind.map((kind) => (
                  <SelectItem key={kind} value={kind}>
                    {valueLabel('start_kind', kind)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          {(['from', 'to'] as const).map((key) => (
            <Label key={key} className="grid min-w-0 gap-1 text-xs">
              {key === 'from' ? 'From (UTC)' : 'Through (UTC)'}
              <Input
                type="date"
                aria-invalid={invalid}
                value={filters[key] ?? ''}
                onChange={(e) => onFiltersChange({ ...filters, [key]: e.target.value })}
              />
            </Label>
          ))}
          {invalid && (
            <p role="alert" className="col-span-full text-sm">
              From must be on or before Through.
            </p>
          )}
          {children}
        </div>
      </div>
    </>
  );
}
