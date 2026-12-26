// Organization settings → Runners (Task 16c): which projects can use each
// runner. A runner is available to every project (including ones created
// later) until an org admin turns it off for some; then it serves the
// projects ticked here. Turning a project off stops new steps of that
// project's agents on the runner; steps already running finish.
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { api, ApiError } from '../../api/client';
import { ConfirmDialog } from '../../ui/actions/ConfirmDialog';
import { Checkbox } from '../../ui/primitives/checkbox';
import { useOrgContext } from '../context/OrgContext';
import { securityCodeMessage } from '../mfa/messages';
import { runnerStatusKey, useRunnerQuery, type Items, type RunnerStatus } from '../runner/api';
import { runnerDisplayName } from '../runner/presentation';

type Group = RunnerStatus['groups'][number];
type Access = { all: true } | { project_ids: string[] };

function useSetGroupProjects(orgId: string | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ group, access }: { group: string; access: Access }) => {
      await api.PUT('/v1/orgs/{org}/runner/groups/{g}/projects', {
        params: { path: { org: orgId as string, g: group } },
        body: access,
      });
    },
    // The status refetch starts here; the controls stay disabled until it
    // lands (`refreshing`), so a second click works on the saved state.
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: runnerStatusKey(orgId) });
    },
  });
}

function saveError(error: unknown) {
  const code = error instanceof ApiError ? error.code : null;
  if (code === 'runner.project_unknown')
    return 'One of those projects no longer exists. Reload and try again.';
  return (code && securityCodeMessage(code)) ?? 'The runner access could not be saved. Try again.';
}

export function OrgRunnersTab({
  status,
  canEdit,
  refreshing,
}: {
  status: RunnerStatus;
  canEdit: boolean;
  /** The runner status is being fetched again (after a save, or its interval). */
  refreshing: boolean;
}) {
  const { org, projects, archivedProjects, isLoading, retryProjects } = useOrgContext();
  const providers = useRunnerQuery<Items<{ type: string }>>(
    status,
    '/providers',
    status.groups.some((group) => group.kind === 'anthropic'),
  );
  const types = providers.data?.items.map((provider) => provider.type);
  const save = useSetGroupProjects(org?.id);
  const [error, setError] = useState<string | null>(null);
  const [turningOff, setTurningOff] = useState<{
    group: Group;
    name: string;
    project: { id: string; title: string };
  } | null>(null);
  const names = status.groups.map((group) => runnerDisplayName(group.kind, types));
  const apply = (group: string, access: Access) => {
    setError(null);
    save.mutate({ group, access }, { onError: (err) => setError(saveError(err)) });
  };
  return (
    <section aria-labelledby="org-runners-heading" className="grid gap-4">
      <div>
        <h2 id="org-runners-heading" className="text-sm font-semibold text-fg">
          Runners
        </h2>
        <p className="text-xs text-fg-muted">
          Choose which projects can use each runner. A runner is available to all projects unless
          you turn it off for some.
        </p>
      </div>
      {error ? (
        <p role="alert" className="text-sm text-status-failed-fg">
          {error}
        </p>
      ) : null}
      {!canEdit ? (
        <p className="text-sm text-fg-muted">
          Changing runner access needs an organization owner or admin signed in with email or
          Google.
        </p>
      ) : null}
      {status.groups.map((group, index) => {
        const duplicate = names.filter((name) => name === names[index]).length > 1;
        const name = duplicate ? `${names[index]} (${group.name})` : names[index]!;
        return (
          <RunnerAccess
            key={group.id}
            group={group}
            name={name}
            projects={projects}
            disabled={
              !canEdit || save.isPending || refreshing || isLoading || Boolean(retryProjects)
            }
            onAll={(all) => {
              // Either snapshot can be newer. Keep every project, including archived ones.
              const ids = new Set(group.projects);
              for (const project of [...projects, ...archivedProjects]) ids.add(project.id);
              apply(group.id, all ? { all: true } : { project_ids: [...ids] });
            }}
            onProject={(project, on) => {
              if (on) {
                apply(group.id, { project_ids: [...group.projects, project.id] });
              } else {
                setTurningOff({ group, name, project });
              }
            }}
          />
        );
      })}
      <ConfirmDialog
        open={turningOff !== null}
        onOpenChange={(open) => {
          if (!open) setTurningOff(null);
        }}
        title={
          turningOff ? `Turn off ${turningOff.name} for ${turningOff.project.title}?` : 'Turn off'
        }
        description={
          turningOff
            ? `Agents in ${turningOff.project.title} that use ${turningOff.name} stop getting new steps. Steps already running finish. You can turn it back on here.`
            : undefined
        }
        confirmLabel="Turn off"
        destructive
        onConfirm={() => {
          if (!turningOff) return;
          const { group, project } = turningOff;
          setTurningOff(null);
          apply(group.id, {
            project_ids: group.projects.filter((id) => id !== project.id),
          });
        }}
      />
    </section>
  );
}

function RunnerAccess({
  group,
  name,
  projects,
  disabled,
  onAll,
  onProject,
}: {
  group: Group;
  name: string;
  projects: { id: string; title: string }[];
  disabled: boolean;
  onAll: (all: boolean) => void;
  onProject: (project: { id: string; title: string }, on: boolean) => void;
}) {
  const id = useId();
  return (
    <div
      role="group"
      aria-labelledby={`${id}-name`}
      className="grid gap-3 rounded-lg bg-surface p-4 shadow-card ring-1 ring-edge"
    >
      <h3 id={`${id}-name`} className="text-sm font-semibold text-fg">
        {name}
      </h3>
      <div className="flex items-start gap-3">
        <Checkbox
          id={`${id}-all`}
          checked={group.all_projects}
          disabled={disabled}
          aria-describedby={`${id}-all-hint`}
          onCheckedChange={(checked) => onAll(checked === true)}
        />
        <div className="grid gap-0.5">
          <label htmlFor={`${id}-all`} className="text-sm font-medium text-fg">
            Available to all projects
          </label>
          <p id={`${id}-all-hint`} className="text-xs text-fg-muted">
            Includes projects created later.
          </p>
        </div>
      </div>
      {!group.all_projects && (
        <ul aria-label={`Projects that can use ${name}`} className="grid gap-2 sm:grid-cols-2">
          {projects.map((project) => {
            const on = group.projects.includes(project.id);
            return (
              <li key={project.id} className="flex items-center gap-3">
                <Checkbox
                  id={`${id}-${project.id}`}
                  checked={on}
                  disabled={disabled}
                  onCheckedChange={(checked) => onProject(project, checked === true)}
                />
                <label htmlFor={`${id}-${project.id}`} className="text-sm text-fg">
                  {project.title}
                </label>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
