import { createContext, useContext, useId, useState, type ReactNode } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { cn } from '../primitives/cn';
import { RunMarkdown } from './RunMarkdown';
import { isUserId, type NameOf } from './names';

const OutputDisclosureContext = createContext<{
  expanded: ReadonlySet<string>;
  toggle: (stepId: string) => void;
} | null>(null);

/** Lives on the run page so tabs and graph selection can remount their step views. */
export function StepOutputDisclosures({ children }: { children: ReactNode }) {
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  function toggle(stepId: string) {
    setExpanded((previous) => {
      const next = new Set(previous);
      if (next.has(stepId)) next.delete(stepId);
      else next.add(stepId);
      return next;
    });
  }
  return <OutputDisclosureContext value={{ expanded, toggle }}>{children}</OutputDisclosureContext>;
}

const PREVIEW_LENGTH = 300;

function OutputValue({
  value,
  summary,
  nameOf,
}: {
  value: unknown;
  summary?: string | null | undefined;
  nameOf: NameOf;
}) {
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  const userId = isUserId(value) ? value : undefined;
  const text = userId
    ? nameOf(userId)
    : typeof value === 'object' && value !== null
      ? JSON.stringify(value)
      : String(value);
  const duplicate = typeof value === 'string' && value === summary;
  const lines = text.split(/\r\n?|\n/);
  const long = lines.length > 1 || text.length > PREVIEW_LENGTH;
  const preview = lines
    .slice(0, Math.min(3, lines.length - 1) || 1)
    .join('\n')
    .trimEnd();
  const shown = long && !expanded ? `${preview.slice(0, PREVIEW_LENGTH).trimEnd()}…` : text;
  return (
    <>
      <div id={id}>
        {duplicate && !expanded ? (
          <span className="text-fg-muted">Same as summary</span>
        ) : long && typeof value === 'string' && !userId ? (
          <RunMarkdown text={shown} />
        ) : (
          <span title={userId} className="whitespace-pre-wrap font-mono">
            {shown}
          </span>
        )}
      </div>
      {duplicate || long ? (
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={id}
          onClick={() => setExpanded(!expanded)}
          className="mt-1 min-h-8 rounded-sm font-medium text-accent hover:underline focus-visible:outline-2 focus-visible:outline-focus print:hidden"
        >
          {expanded ? 'Show less' : 'Show more'}
        </button>
      ) : null}
    </>
  );
}

export function StepOutputs({
  stepId,
  outputs,
  summary,
  nameOf,
  className,
}: {
  stepId: string;
  outputs: Record<string, unknown> | undefined;
  summary?: string | null | undefined;
  nameOf: NameOf;
  className?: string;
}) {
  const disclosures = useContext(OutputDisclosureContext);
  const [localExpanded, setLocalExpanded] = useState(false);
  const id = useId();
  const entries = Object.entries(outputs ?? {});
  if (!entries.length) return null;

  const expanded = disclosures?.expanded.has(stepId) ?? localExpanded;
  const Chevron = expanded ? ChevronDown : ChevronRight;
  return (
    <div
      data-slot="step-outputs"
      className={cn('min-w-0 rounded-md border border-border text-xs', className)}
    >
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={id}
        onClick={() => (disclosures ? disclosures.toggle(stepId) : setLocalExpanded(!expanded))}
        className="flex min-h-10 w-full items-center gap-1 rounded-md px-3 py-1.5 text-left font-semibold text-fg-muted hover:bg-hover hover:text-fg focus-visible:outline-2 focus-visible:outline-focus"
      >
        <Chevron className="size-4 shrink-0" aria-hidden="true" />
        Outputs ({entries.length})
      </button>
      <div id={id} hidden={!expanded}>
        {expanded ? (
          <table
            data-slot="outputs-table"
            className="w-full table-fixed border-collapse [overflow-wrap:anywhere]"
          >
            <tbody>
              {entries.map(([key, value]) => (
                <tr key={key} className="border-t border-border">
                  <th
                    scope="row"
                    className="w-1/4 py-2 pl-3 pr-2 text-left align-top font-mono font-normal text-fg-muted"
                  >
                    {key}
                  </th>
                  <td className="py-2 pr-3 align-top text-fg">
                    <OutputValue value={value} summary={summary} nameOf={nameOf} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : null}
      </div>
    </div>
  );
}
