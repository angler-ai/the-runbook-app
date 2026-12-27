import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../../api/client';
import { actionId, runAction } from '../execution/actions';
import { fetchAllPages, useExecutionDocument, useMeta } from '../../api/hooks';
import { queryKeys } from '../../api/query-keys';
import type { components } from '../../api/schema';
import { DataTable } from '../../ui/lists/DataTable';
import { StatusPill } from '../../ui/status/StatusPill';
import { Label } from '../../ui/primitives/label';
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
} from '../../ui/primitives/select';
import { FramedCard } from '../../ui/layout/FramedCard';
import { Button } from '../../ui/primitives/button';
import { draftQueryOptions, patchDraft } from '../editor/hooks';
import { friendlyAdminError, type DirectoryUserView, type OrganizationRole } from './hooks';
import { transferSource } from './transfer';

type Item = components['schemas']['OffboardingItem'];
type Props = {
  org: string;
  user: DirectoryUserView;
  users: DirectoryUserView[];
  owner: boolean;
  projects: { slug: string; title: string }[];
  self: boolean;
  changeActive: () => Promise<unknown>;
  confirm: (action: {
    title: string;
    description: string;
    label: string;
    destructive: boolean;
    run: () => Promise<unknown>;
  }) => void;
};

function StepLink({ item }: { item: Item }) {
  const { data } = useExecutionDocument(item.id);
  const step = data?.sections?.find((s) => s.step_run_id === item.label);
  return (
    <>
      <strong>{step?.title || (item.kind === 'claim' ? 'Claimed step' : 'Open step')}</strong>
      <a
        className="block text-accent hover:underline"
        href={'/x/' + encodeURIComponent(item.id) + '?step=' + encodeURIComponent(item.label)}
      >
        {data?.header?.title || 'Open run'}
      </a>
    </>
  );
}

export function Offboarding({
  org,
  user,
  users,
  owner,
  projects,
  self,
  changeActive,
  confirm,
}: Props) {
  const cache = useQueryClient();
  const enabled = useMeta().data?.capabilities?.recovery === true;
  const [next, setNext] = useState('');
  const [role, setRole] = useState<OrganizationRole>(user.role);
  const [results, setResults] = useState<
    Record<string, { item: Item; message: string; done: boolean }>
  >({});
  const path = { org, user: user.id };
  const items = useQuery({
    queryKey: ['orgs', org, 'offboarding', user.id],
    queryFn: () =>
      fetchAllPages<Item>(async (cursor) => {
        const { data } = await api.GET('/v1/orgs/{org}/users/{user}/offboarding', {
          params: { path, query: { limit: 100, ...(cursor ? { cursor } : {}) } },
          cache: 'no-store',
        });
        return data!;
      }),
  });
  const candidates = users.filter((u) => u.active && u.id !== user.id);
  const successor = candidates.find((u) => u.id === next);
  const expiry = (items.data ?? []).reduce(
    (latest, i) => Math.max(latest, i.expires_at_ms ?? 0),
    0,
  );
  function changeRole() {
    confirm({
      title: `Change ${user.name}’s role?`,
      description: `Change from ${user.role} to ${role}. Existing sessions and tokens will use the new permissions.`,
      label: 'Change role',
      destructive: true,
      run: async () => {
        await api.PUT('/v1/orgs/{org}/users/{user}/role', {
          params: { path },
          body: { role, expected_role: user.role },
        });

        await cache.invalidateQueries();
      },
    });
  }
  const key = (i: Item) => JSON.stringify([i.kind === 'draft' ? 'runbook' : i.kind, i.id, i.label]);
  // A human claim also has an inbox assignment for the same step.
  const claimed = new Set(items.data?.filter((i) => i.kind === 'claim').map((i) => i.label));
  const current = new Map(
    items.data?.filter((i) => i.kind !== 'step' || !claimed.has(i.label)).map((i) => [key(i), i]),
  );
  const all = new Map(Object.entries(results).map(([k, v]) => [k, v.item]));
  for (const [k, i] of current) all.set(k, i);
  const movable = (i: Item) => enabled && i.kind === 'step' && i.revision != null;
  function act(rows: Item[], label: string) {
    const draft = rows[0]!.kind === 'runbook';
    confirm({
      title: label + '?',
      label,
      destructive: true,
      description:
        rows[0]!.kind === 'step'
          ? `Reassign ${rows.length} open step(s) to ${successor?.name}. Each step is checked separately.`
          : draft
            ? `Replace ${user.name} with ${successor?.name} in ${rows.length} runbook(s). Review each draft before publishing.`
            : `Remove ${rows.length} direct membership(s) for ${user.name}. Other grants stay in place.`,
      run: async () => {
        for (const item of rows) {
          let message = 'Membership removed',
            done = false;
          try {
            if (item.kind === 'team')
              await api.DELETE('/v1/orgs/{org}/teams/{team}/members/{user}', {
                params: { path: { ...path, team: item.id } },
              });
            else if (item.kind === 'project')
              await api.DELETE('/v1/projects/{p}/members/{user}', {
                params: { path: { p: item.id, user: user.id } },
              });
            else if (item.kind === 'step' && item.revision != null && successor) {
              const sr = item.label;
              const body = { to: 'user:' + successor.id, revision: item.revision, reason: null };
              await runAction(actionId('reassign', { sr, body }), (key) =>
                api.POST('/v1/step-runs/{sr}/reassign', {
                  params: { path: { sr }, header: { 'Idempotency-Key': key } },
                  body,
                }),
              );
              message = 'Reassigned to ' + successor.name;
            } else if (successor && item.kind === 'runbook') {
              const { draft: before, etag } = await draftQueryOptions(item.id).queryFn();
              if (!etag || before.revision !== item.revision) throw Error('Changed draft');
              const reference =
                users.filter((u) => u.name === successor.name).length === 1 &&
                !users.some((u) => u.id === successor.name) &&
                successor.name.trim() &&
                !successor.name.includes(':')
                  ? successor.name
                  : successor.id;
              await patchDraft(
                item.id,
                transferSource(before.source, item.references, reference),
                etag,
              );
              await cache.invalidateQueries({ queryKey: queryKeys.runbookDraft(item.id) });
              message = 'Draft prepared';
            } else throw Error('No successor');
            done = true;
          } catch (error) {
            message =
              item.kind === 'step'
                ? stepError(error)
                : error instanceof ApiError
                  ? friendlyAdminError(error)
                  : 'Skipped. The draft changed or needs manual editing.';
          }
          setResults((prev) => ({ ...prev, [key(item)]: { item, message, done } }));
        }
        await cache.invalidateQueries();
      },
    });
  }
  const groups = [
    {
      title: 'Runbooks',
      kinds: ['runbook', 'draft', 'git'],
      note: 'Replace owners, assignees and approvers in a draft. Existing drafts and Git sources need manual review.',
    },
    {
      title: 'Open steps and claims',
      kinds: ['step', 'claim'],
      note:
        'Review assigned steps and active claims in the run. Signed work can continue until its lease expires.' +
        (expiry > items.dataUpdatedAt
          ? ' Latest expiry ' + new Date(expiry).toLocaleString() + '.'
          : ''),
    },
    {
      title: 'Project and team memberships',
      kinds: ['team', 'project'],
      note: 'Removing direct memberships leaves inherited access unchanged.',
    },
    {
      title: 'Webhooks and schedules',
      kinds: ['webhook'],
      note: 'Schedules and signed triggers keep running as configured. Function webhooks need an active sponsor with source access.',
    },
    {
      title: 'Tokens and invitations',
      kinds: ['credentials', 'invitation'],
      note: 'Deactivation revokes personal and sponsored tokens and closes outstanding invitations.',
    },
  ];
  const toggle = user.active ? 'Deactivate' : 'Reactivate';
  function row(item: Item) {
    const project = '/p/' + encodeURIComponent(item.project ?? '');
    const rb = project + '/runbooks/' + encodeURIComponent(item.label);
    const result = results[key(item)];
    const step = item.kind === 'step' || item.kind === 'claim';
    const title = item.kind === 'webhook' ? 'Function webhook' : item.label;
    const name = projects.find((p) => p.slug === item.project)?.title ?? item.project;
    function action() {
      if (result?.done)
        return item.kind === 'draft' || item.kind === 'runbook' ? (
          <a className="underline" href={rb + '/editor'}>
            Review draft
          </a>
        ) : null;
      if (item.kind === 'git')
        return (
          <a className="underline" href={rb + '?tab=source'}>
            Review Git source
          </a>
        );
      if (item.kind === 'draft')
        return (
          <a className="underline" href={rb}>
            Skipped · existing draft or archived runbook
          </a>
        );
      if (item.kind === 'webhook')
        return (
          <a className="underline" href={project + '/webhooks'}>
            Review webhook
          </a>
        );
      if (movable(item) && current.has(key(item)))
        return (
          <Button
            size="sm"
            variant="secondary"
            disabled={!successor}
            onClick={() => act([item], 'Reassign')}
          >
            Reassign
          </Button>
        );
      if (step)
        return (
          <>
            {enabled && claimed.has(item.label) && (
              <span>Release the claim before reassigning.</span>
            )}
          </>
        );
      if (item.kind === 'invitation')
        return (
          <a className="underline" href="/settings/organization?tab=members">
            Review invitations
          </a>
        );
      if (item.kind === 'credentials') return <span>Revoked on deactivation</span>;
      const draft = item.kind === 'runbook';
      const label = draft ? 'Prepare draft' : 'Remove membership';
      return (
        <Button
          size="sm"
          variant="secondary"
          disabled={draft && !successor}
          onClick={() => act([item], label)}
        >
          {label}
        </Button>
      );
    }
    return {
      id: key(item),
      cells: [
        <div key="title" className="break-words">
          {step ? <StepLink item={item} /> : <strong>{title}</strong>}
          <div className="text-xs text-fg-muted">
            {name}
            {item.kind === 'team' ? 'Team' : ''}
          </div>
          {['invitation', 'webhook'].includes(item.kind) && (
            <div className="break-all text-xs text-fg-muted">{item.id}</div>
          )}
        </div>,
        <div key="action" className="flex flex-wrap items-center justify-end gap-2">
          <span role="status">
            {result?.message ?? (item.kind === 'webhook' ? item.label : '')}
          </span>
          {action()}
        </div>,
      ],
    };
  }
  return (
    <>
      <header className="flex flex-wrap items-center gap-3">
        <h1 className="break-all text-2xl font-semibold">{user.name}</h1>
        <span className="capitalize">{user.role}</span>
        <StatusPill
          status={user.active ? 'succeeded' : 'paused'}
          label={user.active ? 'Active' : 'Deactivated'}
        />
      </header>
      <div className="flex flex-wrap items-end gap-3">
        <div className="grid w-44 gap-1">
          <Label htmlFor="org-role">Organization role</Label>
          <Select value={role} onValueChange={(value) => setRole(value as OrganizationRole)}>
            <SelectTrigger id="org-role">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {(owner ? ['member', 'admin', 'owner'] : ['member', 'admin']).map((r) => (
                <SelectItem key={r} value={r}>
                  {r.charAt(0).toUpperCase() + r.slice(1)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <Button disabled={role === user.role} onClick={changeRole}>
          Change role
        </Button>
        {!self && (
          <Button
            variant="secondary"
            onClick={() =>
              confirm({
                title: toggle + ' ' + user.name + '?',
                label: toggle,
                destructive: user.active,
                description: user.active
                  ? 'End access and revoke personal credentials, sessions and invitations. Keep memberships and assignments.'
                  : 'Restore access with current permissions. Revoked tokens stay revoked.',
                run: async () => {
                  await changeActive();
                  await cache.invalidateQueries();
                },
              })
            }
          >
            {toggle}
          </Button>
        )}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-semibold">What they still own</h2>
        <Button
          variant="secondary"
          onClick={() => {
            setResults({});
            void items.refetch();
          }}
        >
          Refresh
        </Button>
      </div>
      {items.isPending ? (
        <p>Checking assignments…</p>
      ) : items.isError ? (
        <p role="alert">Could not check ownership.</p>
      ) : (
        groups.map(({ title, kinds, note }) => {
          const rows = [...all.values()].filter((i) => kinds.includes(i.kind));
          const live = rows.filter((i) => current.has(key(i)) && !results[key(i)]?.done);
          const actions = live.filter(
            (i) => movable(i) || ['runbook', 'team', 'project'].includes(i.kind),
          );
          const draft = kinds.includes('runbook');
          const steps = kinds.includes('step');
          const label = steps
            ? 'Reassign all open steps'
            : draft
              ? 'Prepare drafts for all'
              : 'Remove all memberships';
          return (
            <FramedCard
              key={title}
              title={title}
              count={live.length}
              bodyClassName="grid gap-3 p-4"
            >
              {(rows.length > 0 || kinds.includes('webhook')) && (
                <p className="text-sm text-fg-muted">{note}</p>
              )}
              {actions.length > 0 && (
                <div className="flex flex-wrap items-end gap-3">
                  {(draft || steps) && (
                    <div className="grid w-full max-w-xs gap-1">
                      <Label htmlFor={kinds[0] + '-successor'}>Successor</Label>
                      <Select value={next} onValueChange={setNext}>
                        <SelectTrigger id={kinds[0] + '-successor'}>
                          <SelectValue placeholder="Choose an active member" />
                        </SelectTrigger>
                        <SelectContent>
                          {candidates.map((u) => (
                            <SelectItem key={u.id} value={u.id}>
                              {u.name}
                              {users.filter((v) => v.name === u.name).length > 1
                                ? ' · ' + u.id
                                : ''}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  )}
                  <Button
                    disabled={(draft || steps) && !successor}
                    onClick={() => act(actions, label)}
                  >
                    {label}
                  </Button>
                </div>
              )}
              {rows.length > 0 && (
                <DataTable
                  label={title}
                  framed={false}
                  stackAt="wide"
                  searchable={rows.length >= 10}
                  columns={['Item', 'Actions']}
                  unsortable={['Actions']}
                  rows={rows.map(row)}
                />
              )}
            </FramedCard>
          );
        })
      )}
      <FramedCard title="Runner credentials and vaults">
        <p className="p-4 text-sm">
          Review shared credentials and rotate personal connections in{' '}
          <a className="underline" href="/runner">
            Runner settings
          </a>
          .
        </p>
      </FramedCard>
    </>
  );
}

function stepError(error: unknown) {
  if (!(error instanceof ApiError)) return 'No response. Retry to check the reassignment.';
  switch (error.code) {
    case 'step.assignment_changed':
      return 'The assignment changed. Refresh and try again.';
    case 'step.claim_active':
      return 'Release the claim before reassigning.';
    case 'approval.ineligible':
      return 'This member cannot approve this step.';
    case 'step.invalid_assignee':
      return 'Choose a member who can run this step.';
    default:
      return friendlyAdminError(error);
  }
}
