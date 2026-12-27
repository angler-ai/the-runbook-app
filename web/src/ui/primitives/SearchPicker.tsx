import { useState } from 'react';
import { ChevronsUpDown } from 'lucide-react';
import { Input } from './input';
import { Button } from './button';
import { Popover, PopoverContent, PopoverTrigger } from './popover';

export function SearchPicker({
  id,
  label,
  value,
  options,
  onChange,
}: {
  id: string;
  label: string;
  value: string;
  options: { value: string; label: string }[];
  onChange: (value: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const matches = options.filter((item) =>
    item.label.toLowerCase().includes(search.trim().toLowerCase()),
  );
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        setSearch('');
      }}
    >
      <PopoverTrigger asChild>
        <Button
          id={id}
          type="button"
          variant="secondary"
          className="min-w-0 w-full justify-between"
        >
          <span className="truncate">
            {options.find((item) => item.value === value)?.label ?? value}
          </span>
          <ChevronsUpDown className="size-4 shrink-0" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="grid gap-2 p-2">
        <Input
          type="search"
          aria-label={'Search ' + label}
          placeholder="Search…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <div className="grid max-h-56 overflow-auto">
          {matches.length === 0 && <p className="p-2 text-sm text-fg-muted">No matches</p>}
          {matches.map((item) => (
            <button
              key={item.value}
              type="button"
              aria-pressed={item.value === value}
              className="rounded p-2 text-left text-sm hover:bg-surface-raised aria-pressed:font-semibold"
              onClick={() => {
                onChange(item.value);
                setOpen(false);
                setSearch('');
              }}
            >
              {item.label}
            </button>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}
