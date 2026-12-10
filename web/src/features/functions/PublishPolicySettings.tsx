import { Link } from '@tanstack/react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { ApiError, type Schemas } from '../../api/client';
import { sessionStore } from '../../api/token-store';
import { useDirectoryNames } from '../context/names';
import { Button } from '../../ui/primitives';
import { functionError, useFunctionsAvailable } from './api';
import { publishApi, publishKeys } from './publishApi';

const modes: { value: Schemas['AgentPublish']; title: string; description: string }[] = [
  {
    value: 'non_widening',
    title: 'Publish within approved reach',
    description: 'Queue widening, destructive, and unknown changes for approval.',
  },
  {
    value: 'propose',
    title: 'Require approval for every change',
    description: 'Queue every function publication from a headless credential.',
  },
  {
    value: 'auto',
    title: 'Publish classifiable changes',
    description: 'Allow wider and destructive reach. Queue changes with unknown reach.',
  },
];

export function PublishPolicySettings({
  project,
  canManage,
}: {
  project: string;
  canManage: boolean;
}) {
  const available = useFunctionsAvailable();
  if (!available || !canManage) return null;
  return <PolicyForm key={project} project={project} />;
}

function PolicyForm({ project }: { project: string }) {
  const queryClient = useQueryClient();
  const names = useDirectoryNames();
  const [selection, setSelection] = useState<Schemas['AgentPublish']>();
  const key = publishKeys.policy(project);
  const query = useQuery({ queryKey: key, queryFn: () => publishApi.policy(project) });
  const save = useMutation({
    mutationFn: ({ etag, mode }: { etag: string; mode: Schemas['AgentPublish'] }) =>
      publishApi.updatePolicy(project, etag, mode),
    onSuccess(next) {
      queryClient.setQueryData(key, next);
      setSelection(undefined);
    },
    onError(error) {
      if (error instanceof ApiError && error.code === 'publish.policy_changed') {
        void query.refetch();
      }
    },
  });
  const policy = query.data?.policy;
  const selected = selection ?? policy?.agent_publish;
  const browser = sessionStore.isCookieSession();

  return (
    <section
      aria-labelledby="publish-policy-title"
      className="grid gap-4 rounded-lg border border-border bg-surface p-6"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-sm font-semibold" id="publish-policy-title">
          Headless function publishing
        </h2>
        <Link className="text-sm underline" to="/p/$project/publish-proposals" params={{ project }}>
          Publication approvals
        </Link>
      </div>
      {query.isPending && <p role="status">Loading publication policy…</p>}
      {query.isError && <p role="alert">{functionError(query.error)}</p>}
      {policy && (
        <form
          className="grid gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (browser && query.data?.etag && selection)
              save.mutate({ etag: query.data.etag, mode: selection });
          }}
        >
          <fieldset className="grid gap-2" disabled={!browser || save.isPending}>
            <legend className="sr-only">Headless publishing policy</legend>
            {modes.map((mode) => (
              <div key={mode.value} className="flex items-start gap-2 text-sm">
                <input
                  id={`agent-publish-${mode.value}`}
                  aria-describedby={`agent-publish-description-${mode.value}`}
                  type="radio"
                  className="mt-1"
                  name="agent-publish"
                  value={mode.value}
                  checked={selected === mode.value}
                  onChange={() => {
                    save.reset();
                    setSelection(mode.value);
                  }}
                />
                <div>
                  <label htmlFor={`agent-publish-${mode.value}`} className="block font-medium">
                    {mode.title}
                  </label>
                  <p className="text-fg-muted" id={`agent-publish-description-${mode.value}`}>
                    {mode.description}
                  </p>
                </div>
              </div>
            ))}
          </fieldset>
          {policy.changed_by && (
            <p className="text-xs text-fg-muted">Changed by {names.nameOf(policy.changed_by)}</p>
          )}
          {save.isError && <p role="alert">{functionError(save.error)}</p>}
          {save.isSuccess && <p role="status">Publication policy saved.</p>}
          <div>
            <Button
              size="sm"
              type="submit"
              disabled={
                !browser ||
                !selection ||
                selection === policy.agent_publish ||
                !query.data?.etag ||
                save.isPending
              }
            >
              {save.isPending ? 'Saving…' : 'Save publication policy'}
            </Button>
          </div>
        </form>
      )}
    </section>
  );
}
