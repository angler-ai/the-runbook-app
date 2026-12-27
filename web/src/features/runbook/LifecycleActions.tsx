import { Ellipsis } from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from '../../ui/primitives/dropdown-menu';
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
} from '../../ui/primitives/select';
import { Label } from '../../ui/primitives/label';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { useId, useState } from 'react';
import { api, newActionId } from '../../api/client';
import { fetchAllPages } from '../../api/hooks';
import { queryKeys } from '../../api/query-keys';
import { ConfirmDialog } from '../../ui/actions/ConfirmDialog';
import { Button } from '../../ui/primitives/button';
import { Input } from '../../ui/primitives/input';
import { createErrorText } from '../editor/CreateRunbookDialog';
import { draftQueryOptions, useCreateRunbook, type RunbookView } from '../editor/hooks';
import { duplicateSource } from './lifecycle';
import { triggersOf } from './triggers';

type Props = { row: RunbookView; projectId: string; projectRef: string; source?: string };

function TriggerList({ source, paused = [] }: { source: string; paused?: string[] }) {
  const triggers = triggersOf(source);
  return (
    <>
      <p>
        Schedules:{' '}
        {triggers.schedule
          .map(
            (t) =>
              t.id +
              ' · ' +
              t.cron +
              ' ' +
              t.timezone +
              (paused.includes(t.id) ? ' (already paused)' : ''),
          )
          .join(', ') || 'None'}
      </p>
      <p>Webhooks: {triggers.webhook.map((t) => t.id).join(', ') || 'None'}</p>
    </>
  );
}

async function impact(projectId: string, row: RunbookView) {
  const path = { p: projectId };
  const callers = await fetchAllPages<RunbookView>(
    async (cursor) => {
      const { data, error } = await api.GET('/v1/projects/{p}/runbooks', {
        params: { path, query: { calls: row.slug, cursor } },
      });
      if (!data) throw error;
      return data;
    },
    { requireComplete: true },
  );
  if (row.active_runs == null) return { callers };
  const { data, error } = await api.GET('/v1/projects/{p}/schedules', {
    params: { path, query: { runbook: row.slug } },
  });
  if (!data) throw error;
  const result = await api.GET('/v1/projects/{p}/executions', {
    params: {
      path,
      query: { status: 'queued,running,waiting,paused', runbook: row.runbook_id, limit: '10' },
    },
  });
  if (!result.data) throw result.error;
  const runs = result.data.items.slice(0, 10);
  return {
    callers,
    runs,
    paused: data.items.filter((t) => t.schedule && t.paused).map((t) => t.trigger_id),
  };
}

type DialogProps = Props & { close: () => void };
export function LifecycleActions({
  canWrite,
  canPublish,
  ...props
}: Props & { canWrite: boolean; canPublish: boolean }) {
  const [dialog, setDialog] = useState<'archive' | 'duplicate'>();
  const close = () => setDialog(undefined);
  const manage = canPublish && props.row.origin === 'ui';
  if (!manage && !canWrite) return null;
  return (
    <>
      {manage && props.row.archived && (
        <Button onClick={() => setDialog('archive')}>Restore</Button>
      )}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="secondary" aria-label="More runbook actions">
            <Ellipsis />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {canWrite && (
            <DropdownMenuItem disabled={!props.source} onSelect={() => setDialog('duplicate')}>
              Duplicate
            </DropdownMenuItem>
          )}
          {manage && (
            <DropdownMenuItem onSelect={() => setDialog('archive')}>
              {props.row.archived ? 'Restore' : 'Archive'}
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      {dialog === 'archive' && manage && <ArchiveAction {...props} close={close} />}
      {dialog === 'duplicate' && canWrite && <DuplicateAction {...props} close={close} />}
    </>
  );
}
function ArchiveAction({ row, projectId, projectRef, source, close }: DialogProps) {
  const client = useQueryClient();
  const restoring = row.archived;
  const missingSource = row.latest_version != null && !source;
  const label = restoring ? 'Restore' : 'Archive';
  const details = useQuery({
    queryKey: ['archive-impact', projectId, row.runbook_id, row.latest_version],
    queryFn: () => impact(projectId, row),
    enabled: !restoring,
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });
  const change = useMutation({
    mutationFn: async () => {
      const { data, error } = await api.PATCH('/v1/runbooks/{rb}', {
        params: { path: { rb: row.runbook_id } },
        body: { archived: !restoring },
      });
      if (!data) throw error;
      return data;
    },
    onSuccess: async (state) => {
      close();
      client.setQueryData(queryKeys.runbook(row.runbook_id), { ...row, ...state });
      await client.invalidateQueries({ queryKey: queryKeys.runbook(row.runbook_id) });
      await client.invalidateQueries({
        predicate: (q) =>
          q.queryKey[0] === 'projects' && ['runbooks', 'schedules'].includes(String(q.queryKey[2])),
      });
    },
  });
  return (
    <ConfirmDialog
      open
      onOpenChange={(next) => {
        if (!change.isPending) {
          change.reset();
          if (!next) close();
        }
      }}

      title={label + ' ' + (row.title || row.slug) + '?'}
      description={
        restoring
          ? 'New runs and webhooks will be allowed again. Paused schedules stay paused and missed runs are skipped.'
          : 'New runs and child calls will stop. Existing runs continue and history stays available.'
      }
      confirmLabel={label}
      destructive={!restoring}
      pending={change.isPending}
      confirmDisabled={!restoring && (!details.isSuccess || details.isFetching || missingSource)}
      error={
        change.isError
          ? 'Could not change this runbook. Check your permissions and try again.'
          : !restoring && missingSource
            ? 'Wait for the published source to load. If it failed, close this dialog and retry.'
            : undefined
      }
      onConfirm={() => change.mutate()}
    >
      {!restoring && (
        <div className="grid max-h-[45vh] gap-2 overflow-auto text-sm wrap-anywhere">
          {details.isError ? (
            <p role="alert">
              Could not check the impact.{' '}
              <Button variant="secondary" onClick={() => void details.refetch()}>
                Retry
              </Button>
            </p>
          ) : details.isFetching ? (
            <p role="status">Checking triggers, runs and callers…</p>
          ) : (
            details.data && (
              <>
                {source && row.latest_version != null ? (
                  <TriggerList source={source} paused={details.data.paused} />
                ) : (
                  <p>No published triggers.</p>
                )}
                {details.data.runs ? (
                  <div>
                    Runs that continue:{' '}
                    {row.active_runs === 100 ? '100+' : row.active_runs || 'None'}
                    <Link
                      className="underline"
                      to="/p/$project/executions"
                      params={{ project: projectRef }}
                      search={{ runbook: row.runbook_id, status: 'queued,running,waiting,paused' }}
                    >
                      View runs
                    </Link>
                    {details.data.runs.map((run) => (
                      <p key={run.id}>
                        {run.title} · {run.status} · {run.id}
                      </p>
                    ))}
                  </div>
                ) : (
                  <p>Run details require permission to read executions.</p>
                )}
                <p>
                  Published callers:{' '}
                  {details.data.callers.map((book) => book.slug).join(', ') || 'None'}
                </p>
              </>
            )
          )}
        </div>
      )}
    </ConfirmDialog>
  );
}

function DuplicateAction({ row, projectId, projectRef, source, close }: DialogProps) {
  const slugId = useId();
  const titleId = useId();
  const [slug, setSlug] = useState(row.slug + '-copy');
  const [title, setTitle] = useState((row.title || row.slug) + ' copy');
  const [useDraft, setUseDraft] = useState(false);
  const [action, setAction] = useState(newActionId);
  const navigate = useNavigate();
  const create = useCreateRunbook(projectId);
  const draft = useQuery({ ...draftQueryOptions(row.runbook_id), enabled: useDraft });
  const selected = useDraft ? draft.data?.draft.source : source;
  let copy: string | undefined;
  if (selected) {
    try {
      copy = duplicateSource(selected, slug.trim(), title.trim());
    } catch {
      copy = undefined;
    }
  }
  return (
    <ConfirmDialog
      open
      onOpenChange={(next) => {
        if (create.isPending) return;
        if (!next) close();
      }}
      title="Duplicate runbook"
      description="Create an unpublished draft in this project. Schedules and webhooks are not copied."
      confirmLabel="Create draft"
      pending={create.isPending}
      confirmDisabled={
        !copy || !slug.trim() || !title.trim() || slug.trim() === row.slug || draft.isFetching
      }
      error={
        create.isError
          ? createErrorText(create.error)
          : useDraft && draft.isError
            ? 'Could not load the draft.'
            : selected && !copy
              ? 'Fix the source before duplicating this runbook.'
              : undefined
      }
      onConfirm={() => {
        if (copy)
          create.mutate(
            { source: copy, slug: slug.trim(), actionId: action },
            {
              onSuccess: ({ write }) => {
                close();
                void navigate({
                  to: '/p/$project/runbooks/$rb/editor',
                  params: { project: projectRef, rb: write.runbook_id },
                });
              },
            },
          );
      }}
    >
      <div className="grid max-h-[50vh] gap-3 overflow-auto text-sm wrap-anywhere">
        {row.latest_version != null ? (
          <div className="grid gap-2">
            <Label htmlFor={slugId + '-source'}>Copy from</Label>
            <Select
              disabled={create.isPending}
              value={useDraft ? 'draft' : 'latest'}
              onValueChange={(value) => {
                setUseDraft(value === 'draft');
                setAction(newActionId());
              }}
            >
              <SelectTrigger id={slugId + '-source'}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="latest">Published v{row.latest_version}</SelectItem>
                <SelectItem value="draft">Current draft</SelectItem>
              </SelectContent>
            </Select>
          </div>
        ) : (
          <p>Copy from current draft</p>
        )}
        {selected && <TriggerList source={selected} />}
        <div className="grid gap-2">
          <Label htmlFor={slugId}>New slug</Label>
          <Input
            id={slugId}
            disabled={create.isPending}
            value={slug}
            onChange={(e) => {
              setSlug(e.target.value);
              setAction(newActionId());
            }}
          />
        </div>
        <div className="grid gap-2">
          <Label htmlFor={titleId}>New title</Label>
          <Input
            id={titleId}
            disabled={create.isPending}
            value={title}
            onChange={(e) => {
              setTitle(e.target.value);
              setAction(newActionId());
            }}
          />
        </div>
      </div>
    </ConfirmDialog>
  );
}
