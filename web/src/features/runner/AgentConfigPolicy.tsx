import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { api, type Schemas } from '../../api/client';
import { Button } from '../../ui/primitives/button';
import { FormSection, Problem } from './runnerForms';
import { runnerError } from './api';

type Mode = Schemas['RunnerConfigPolicy']['agent_config'];
const path = '/v1/orgs/{org}/runner/config-policy';
const options: [Mode, string, string][] = [
  ['propose', 'Review every change', 'A person approves each request, including pauses.'],
  [
    'non_widening',
    'Allow changes that only restrict access',
    'Agents can pause work, lower concurrency or block tools. Review everything else.',
  ],
  [
    'auto',
    'Allow changes that can expand access',
    'Agents can also raise concurrency and share tools. Creating resources and editing agents still require review.',
  ],
];

export function AgentConfigPolicy({ org, editable }: { org: string; editable: boolean }) {
  const query = useQuery({
    queryKey: ['runner-config-policy', org],
    retry: false,
    queryFn: async ({ signal }) => {
      const result = await api.GET(path, { params: { path: { org } }, signal });
      return { mode: result.data!.agent_config, tag: result.response.headers.get('etag') };
    },
  });
  if (query.error) return <Problem>{runnerError(query.error)}</Problem>;
  if (!query.data) return <p role="status">Loading agent permissions…</p>;
  return (
    <PolicyChoice
      key={query.data.tag}
      {...query.data}
      org={org}
      editable={editable}
      reload={() => void query.refetch()}
    />
  );
}

function PolicyChoice({
  mode,
  tag,
  editable,
  org,
  reload,
}: {
  mode: Mode;
  tag: string | null;
  editable: boolean;
  org: string;
  reload: () => void;
}) {
  const [choice, setChoice] = useState(mode);
  const [confirm, setConfirm] = useState(false);
  const save = useMutation({
    mutationFn: async () => {
      await api.PUT(path, {
        params: { path: { org }, header: { 'If-Match': tag!, 'X-Runbook-CSRF': '1' } },
        body: { agent_config: choice },
      });
    },
    onSuccess: reload,
  });
  return (
    <FormSection
      title="Agent configuration changes"
      description="Applies to every runner in this organization that supports change review. Agents keep their existing role limits."
    >
      <fieldset className="grid gap-3" disabled={!editable || save.isPending}>
        <legend className="sr-only">Changes agents can apply</legend>
        {options.map(([value, title, detail]) => (
          <label aria-label={title} key={value} className="flex items-start gap-2 text-sm">
            <input
              type="radio"
              name="agent_config"
              className="mt-1"
              checked={choice === value}
              onChange={() => {
                setChoice(value);
                setConfirm(false);
                save.reset();
              }}
            />
            <span>
              <span className="block font-medium">{title}</span>
              <span className="text-fg-muted">{detail}</span>
            </span>
          </label>
        ))}
        {choice === 'auto' && mode !== 'auto' && (
          <label className="flex gap-2 text-sm">
            <input
              type="checkbox"
              checked={confirm}
              onChange={(e) => setConfirm(e.target.checked)}
            />
            I understand that agents may grant access without approval.
          </label>
        )}
        {editable && (
          <Button
            className="w-fit"
            type="button"
            disabled={!tag || choice === mode || (choice === 'auto' && !confirm)}
            onClick={() => save.mutate()}
          >
            Save agent permissions
          </Button>
        )}
      </fieldset>
      {save.error && (
        <div role="alert">
          {runnerError(save.error)}{' '}
          <Button variant="secondary" onClick={reload}>
            Reload permissions
          </Button>
        </div>
      )}
    </FormSection>
  );
}
