import { FramedCard } from '../../ui/layout/FramedCard';
import { cn } from '../../ui/primitives/cn';
import { DataTable, stackedCell, type DataTableProps } from '../../ui/lists/DataTable';
import { useQuery } from '@tanstack/react-query';
import { fromBase64Url } from './encoding';
import type { ReactNode } from 'react';
import type { RunnerStatus } from './api';
import { StatusPill } from '../../ui/status/StatusPill';

export const panel = 'rounded-lg border border-border bg-surface p-4';
export const docs = 'https://docs.therunbook.app/runner';

export function projectAllowed(status: RunnerStatus | undefined, projectId?: string) {
  return Boolean(
    projectId &&
    status?.install_id &&
    status.groups.some((group) => group.all_projects || group.projects.includes(projectId)),
  );
}

/**
 * A runner's name, the same everywhere (Task 16c): the Runbook Runner, or
 * the Anthropic runner with its platform once its providers say which
 * (`anthropic-api` or `anthropic-google-cloud`), and "Anthropic" until then.
 */
export function runnerDisplayName(kind: string | undefined, providerTypes?: readonly string[]) {
  if (kind !== 'anthropic') return 'Runbook Runner';
  const api = providerTypes?.includes('anthropic-api');
  const cloud = providerTypes?.includes('anthropic-google-cloud');
  if (api && !cloud) return 'Anthropic (Claude API)';
  if (cloud && !api) return 'Anthropic (Google Cloud)';
  return 'Anthropic';
}

/** Shown beside an agent's status when its runner is turned off for its project. */
export function RunnerOffNote() {
  return (
    <span className="grid justify-items-start gap-1">
      <StatusPill status="paused" label="Runner off" />
      <span className="text-xs text-fg-muted">
        The runner is turned off for this project in Organization settings. New steps wait; running
        steps finish.
      </span>
    </span>
  );
}

/** Whether a runner group serves a project: every project, or its list (Task 16c). */
export function groupServes(status: RunnerStatus | undefined, groupId: string, projectId: string) {
  const group = status?.groups.find(({ id }) => id === groupId);
  return Boolean(group && (group.all_projects || group.projects.includes(projectId)));
}

export function VaultIdentityFingerprint({ publicKey }: { publicKey?: string | null }) {
  const fingerprint = useQuery({
    queryKey: ['vault-identity-fingerprint', publicKey],
    enabled: Boolean(publicKey),
    retry: false,
    queryFn: async () => {
      const bytes = fromBase64Url(publicKey!);
      if (bytes.length !== 32) throw new Error('Invalid vault identity');
      const digest = await crypto.subtle.digest('SHA-256', bytes);
      return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join(
        '',
      );
    },
  });
  return (
    <p className="mt-2 break-all text-sm text-fg-muted">
      Vault identity SHA-256{' '}
      <span className="font-mono">
        {publicKey
          ? (fingerprint.data ?? (fingerprint.isError ? 'Unavailable' : '…'))
          : 'Not enrolled'}
      </span>
    </p>
  );
}

export function SetupCard({ admin }: { admin: boolean }) {
  if (!admin) return null;
  return (
    <section className={panel}>
      <h2 className="text-lg font-semibold">Set up a runner</h2>
      <p className="mt-2 text-fg-muted">
        Enable the runner on your Runbook install. When it registers, return here to add a model and
        allow a project.
      </p>
      <a className="mt-2 inline-block text-accent underline" href={`${docs}/setup/`}>
        Install a runner
      </a>
    </section>
  );
}

export function OfflineBanner({ offline, children }: { offline: boolean; children: ReactNode }) {
  return (
    <>
      {offline && (
        <p role="status" className="mb-4 rounded-md border border-border bg-surface p-3 text-warn">
          Runner is offline. Edits are paused.
        </p>
      )}
      <fieldset className="min-w-0" disabled={offline}>
        {children}
      </fieldset>
    </>
  );
}

interface RowsProps {
  title?: ReactNode;
  framed?: boolean;
  action?: ReactNode;
  numericColumns?: string[];
  rightAlignedColumns?: string[];
  fixed?: boolean;
  label: string;
  columns: string[];
  rows: DataTableProps['rows'];
  table?: true | Omit<DataTableProps, 'rows' | 'columns' | 'label' | 'filters'>;
  filters?: ReactNode;
  stackOnMobile?: boolean;
}
export function Rows(props: RowsProps) {
  return props.title ? (
    <FramedCard title={props.title} action={props.action}>
      <TableRows {...props} />
    </FramedCard>
  ) : (
    <TableRows {...props} />
  );
}
function TableRows({
  title,
  framed = Boolean(title),
  numericColumns = [],
  rightAlignedColumns = [],
  fixed,
  label,
  columns,
  rows,
  stackOnMobile = true,
  table,
  filters,
}: RowsProps) {
  const alignRight = [...numericColumns, ...rightAlignedColumns];
  if (table || filters)
    return (
      <DataTable
        label={label}
        columns={columns}
        rows={rows}
        filters={filters}
        framed={framed}
        numericColumns={alignRight}
        {...(table === true ? {} : table)}
      />
    );
  if (!rows.length)
    return <p className={cn('text-fg-muted', framed && 'p-4')}>Nothing to show yet.</p>;
  return (
    <div
      role="region"
      aria-label={label}
      // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- allow keyboard scrolling
      tabIndex={0}
      className={cn(
        'min-w-0 overflow-x-auto rounded-lg bg-surface',
        !framed && 'border border-edge shadow-card',
      )}
    >
      <table
        role="table"
        className={cn(
          'w-full text-left text-base leading-5 tabular-nums',
          fixed && 'table-fixed',
          stackOnMobile && 'max-md:stacked-table',
        )}
        aria-label={label}
      >
        <thead role="rowgroup" className="text-xs leading-4 text-fg-muted">
          <tr role="row">
            {columns.map((column) => (
              <th
                role="columnheader"
                className={cn(
                  'whitespace-nowrap px-2 py-[9px] font-medium sm:px-4',
                  (column === 'Actions' ||
                    column === 'Transcript' ||
                    alignRight.includes(column)) &&
                    'text-right',
                )}
                scope="col"
                key={column}
              >
                {column}
              </th>
            ))}
          </tr>
        </thead>
        <tbody role="rowgroup">
          {rows.map(({ id, cells }) => (
            <tr
              role="row"
              className="border-t border-border hover:bg-hover focus-within:bg-hover"
              key={id}
            >
              {cells.map((cell, index) => (
                <td
                  role="cell"
                  key={columns[index]}
                  {...stackedCell(columns[index]!, index)}
                  className={cn(
                    'px-2 py-[11px] align-middle sm:px-4',
                    (columns[index] === 'Actions' || columns[index] === 'Transcript') &&
                      'text-right md:[&>div]:justify-end',
                    alignRight.includes(columns[index]!) && 'text-right',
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
  );
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="grid min-w-0 gap-1 text-sm font-medium has-[input]:max-w-md has-[select]:max-w-md">
      {label}
      {children}
    </label>
  );
}

export function list(value: string) {
  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

export function sharing(value: string) {
  return { projects: !value || value === 'none' ? 'none' : value === 'all' ? 'all' : list(value) };
}

export function sentenceCase(value: string) {
  const words = value.replaceAll('_', ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function resourceName(resource: string) {
  return resource === 'mcp-servers' ? 'MCP server' : sentenceCase(resource.replaceAll('-', ' '));
}
