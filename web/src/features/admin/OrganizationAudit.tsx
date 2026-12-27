import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, ApiError, type Schemas } from '../../api/client';
import { DataTable } from '../../ui/lists/DataTable';
import { Button } from '../../ui/primitives/button';
import { Label } from '../../ui/primitives/label';
import { Input } from '../../ui/primitives/input';
import {
  Select,
  SelectValue,
  SelectContent,
  SelectItem,
  SelectTrigger,
} from '../../ui/primitives/select';
import { eventName } from '../runner/Audit';
import { useDirectoryNames } from '../context/names';

const keys = ['actor', 'action', 'project', 'from', 'until', 'cursor'] as const;
export type AuditFilters = Partial<Record<(typeof keys)[number], string>>;
export function auditSearch(search: Record<string, unknown>): { audit?: AuditFilters } {
  if (search.tab !== 'audit' || !search.audit || typeof search.audit !== 'object') return {};
  const raw = search.audit as Record<string, unknown>;
  return {
    audit: Object.fromEntries(
      keys.filter((k) => typeof raw[k] === 'string').map((k) => [k, raw[k]]),
    ),
  };
}
const actions: Record<string, string> = {
  'member.created': 'added a member',
  'member.activated': 'reactivated a member',
  'member.suspended': 'deactivated a member',
  'member.role': 'changed a role',
  'invitation.pending': 'sent an invitation',
  'invitation.revoked': 'revoked an invitation',
  'invitation.accepted': 'accepted an invitation',
  'schedule.paused': 'paused a schedule',
  'schedule.resumed': 'resumed a schedule',
  'project.function_capacity_changed': 'changed the function limit',
  'project.publish_policy_changed': 'changed the publishing policy',
  'claim.released': 'released a claim',
  'security.changed': 'changed the security policy',
  'runbook.archived': 'archived a runbook',
  'runbook.restored': 'restored a runbook',
  'runbook.publish_applied': 'published a runbook',
  'runbook.publish_approved': 'approved a publication',
  'runbook.publish_rejected': 'rejected a publication',
  'runbook.publish_proposed': 'proposed a publication',
  'session.started': 'signed in',
  'session.ended': 'ended a session',
  'owner.recovered': 'restored owner access',
  'mfa.reset': 'reset second factors',
  'credential.issued': 'issued a credential',
  'credential.revoked': 'revoked a credential',
  'execution.archived': 'archived a run',
  'execution.deleted': 'deleted a run',
};
export function sentence(e: Schemas['AuditEntry'], name: (id: string) => string) {
  const actor = e.actor_id
    ? name(e.actor_id) + (e.actor_kind === 'agent' ? '’s agent' : '')
    : eventName(e.actor_kind);
  const target = e.target_id && e.target_kind === 'person' ? name(e.target_id) : 'a member';
  switch (e.action) {
    case 'member.role':
      return `${actor} changed ${target}’s role from ${e.old_value} to ${e.new_value}.`;
    case 'member.suspended':
      return `${actor} deactivated ${target}.`;
    case 'member.activated':
      return `${actor} reactivated ${target}.`;
    case 'team.membership':
    case 'project.membership':
      return `${actor} changed ${target}’s ${e.action.split('.')[0]} membership.`;
    default:
      return actor + ' ' + (actions[e.action] ?? 'recorded “' + eventName(e.action) + '”') + '.';
  }
}
type Props = {
  org: string;
  filters: AuditFilters;
  change: (q: AuditFilters) => void;
  users: { id: string; name: string }[];
  projects: { id: string; title: string }[];
};
export function OrganizationAudit({ org, filters, change, users, projects }: Props) {
  const directory = useDirectoryNames(true);
  const nameOf = (id: string) => {
    const name = directory.nameOf(id);
    return name !== id
      ? name
      : (users.find((u) => u.id === id)?.name ?? (id.startsWith('usr_') ? 'Former member' : id));
  };
  const projectName = (id?: string | null) =>
    id ? (projects.find((p) => p.id === id)?.title ?? 'Former project') : 'Organization';
  function details(e: Schemas['AuditEntry']) {
    const rows = [
      ['Person', e.actor_id && nameOf(e.actor_id)],
      ['Acting as', eventName(e.actor_kind)],
      ['Kind of credential', e.credential_kind && eventName(e.credential_kind)],
      ['Recorded at', new Date(e.at).toLocaleString()],
      ['Project', e.project_id && projectName(e.project_id)],
      [
        'Target',
        e.target_kind === 'person' && e.target_id ? nameOf(e.target_id) : eventName(e.target_kind),
      ],
      [
        'Target ID',
        e.target_id &&
          e.target_kind !== 'person' &&
          (e.target_kind === 'execution' ? (
            <a
              className="text-accent hover:underline"
              href={'/x/' + encodeURIComponent(e.target_id)}
            >
              {e.target_id}
            </a>
          ) : (
            e.target_id
          )),
      ],
      ['Before', e.old_value],
      ['After', e.new_value],
    ] as const;
    return rows.map(
      ([label, value]) =>
        value && (
          <div key={label} className="grid sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] sm:gap-3">
            <dt className="text-fg-muted">{label}</dt>
            <dd className="wrap-anywhere">{value}</dd>
          </div>
        ),
    );
  }
  const [error, setError] = useState('');
  const query = useQuery({
    queryKey: ['orgs', org, 'audit', filters],
    queryFn: async () =>
      (
        await api.GET('/v1/orgs/{org}/audit', {
          params: { path: { org }, query: filters },
          cache: 'no-store',
        })
      ).data!,
  });
  const rows = query.data?.items ?? [];
  const first = { ...filters };
  delete first.cursor;
  async function download() {
    setError('');
    try {
      const { data } = await api.GET('/v1/orgs/{org}/audit.csv', {
        params: { path: { org }, query: first },
        parseAs: 'blob',
        cache: 'no-store',
      });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(data!);
      a.download = 'organization-audit.csv';
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    } catch (e) {
      setError(
        e instanceof ApiError && e.status === 413 ? e.message : 'Could not export the audit log.',
      );
    }
  }
  const choices = {
    action: [
      ...new Set([
        ...Object.keys(actions),
        ...rows.map((e) => e.action),
        ...(filters.action ? [filters.action] : []),
      ]),
    ]
      .map((key) => {
        const label = actions[key] ?? eventName(key);
        return [key, label.charAt(0).toUpperCase() + label.slice(1)] as const;
      })
      .sort((a, b) => a[1].localeCompare(b[1])),
    actor: users.map((u) => [u.id, u.name] as const),
    project: projects.map((p) => [p.id, p.title] as const),
  };
  return (
    <section className="grid gap-4">
      <form
        key={JSON.stringify(filters)}
        className="flex flex-wrap items-end gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          const next: AuditFilters = {};
          const form = new FormData(e.currentTarget);
          for (const k of keys) {
            const v = form.get(k);
            if (typeof v === 'string' && v && v !== 'all') next[k] = v;
          }
          change(next);
        }}
      >
        {(['actor', 'project', 'action'] as const).map((k) => (
          <div key={k} className="grid w-44 gap-1">
            <Label htmlFor={'audit-' + k}>
              {k === 'actor' ? 'Person' : k === 'project' ? 'Project' : 'Action'}
            </Label>
            <Select name={k} defaultValue={filters[k] ?? 'all'}>
              <SelectTrigger id={'audit-' + k}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All</SelectItem>
                {choices[k].map(([id, name]) => (
                  <SelectItem key={id} value={id}>
                    {name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        ))}
        <Label className="grid gap-1">
          From (UTC)
          <Input name="from" type="date" defaultValue={filters.from} />
        </Label>
        <Label className="grid gap-1">
          Through (UTC)
          <Input name="until" type="date" defaultValue={filters.until} />
        </Label>
        <Button type="submit">Apply filters</Button>
        <Button type="button" variant="secondary" onClick={() => change({})}>
          Reset
        </Button>
        <Button
          type="button"
          variant="secondary"
          className="ml-auto"
          onClick={() => void download()}
        >
          Export CSV
        </Button>
      </form>
      {error && <p role="alert">{error}</p>}
      <DataTable
        label="Organization audit"
        stackAt="wide"
        searchable={false}
        loading={query.isPending}
        error={
          query.isError
            ? 'Could not load audit events. Check the filters and try again.'
            : undefined
        }
        onRetry={() => void query.refetch()}
        columns={['Time', 'Event', 'Project', 'Details']}
        unsortable={['Details']}
        rows={rows.map((e) => ({
          id: e.id,
          values: [Date.parse(e.at)],
          cells: [
            new Date(e.at).toLocaleString(),
            sentence(e, nameOf),
            projectName(e.project_id),
            <details key="details">
              <summary className="cursor-pointer text-accent">Details</summary>
              <dl className="mt-2 grid gap-2 text-sm">{details(e)}</dl>
            </details>,
          ],
        }))}
        cursor={{
          hasMore: !!query.data?.next_cursor,
          label: 'Next page',
          loadMore: () => change({ ...filters, cursor: query.data?.next_cursor ?? undefined }),
        }}
      />
      {filters.cursor && (
        <Button variant="secondary" onClick={() => change(first)}>
          First page
        </Button>
      )}
      <div className="text-sm text-fg-muted">
        {Object.entries(query.data?.imports ?? {}).map(([source, at]) => (
          <p key={source} className="break-all">
            {source === 'auth' ? 'Sign-in service' : source.replace(/^runner:/, 'Runner ')} ·{' '}
            {at ? 'Last import ' + new Date(at).toLocaleString() : 'No import yet'}
          </p>
        ))}
      </div>
    </section>
  );
}
