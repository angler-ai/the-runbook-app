import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMeta } from '../../api/hooks';
import { api } from '../../api/client';
import { FramedCard } from '../../ui/layout/FramedCard';
import { orgSecurityError } from '../mfa/OrgSecurityTab';

const path = '/v1/orgs/{org}/agent-actions';

export function AgentActions({ org, canChange }: { org: string; canChange: boolean }) {
  const client = useQueryClient();
  const meta = useMeta();
  const supported = meta.data?.capabilities?.v07_formats === true;
  const queryKey = ['orgs', org, 'agent-actions'];
  const params = { path: { org } };
  const setting = useQuery({
    queryKey,
    queryFn: async () => (await api.GET(path, { params })).data!.agent_everyday_actions,
  });
  const save = useMutation({
    mutationFn: async (enabled: boolean) =>
      (await api.PUT(path, { params, body: { agent_everyday_actions: enabled } })).data!
        .agent_everyday_actions,
    onSuccess: (enabled) => {
      client.setQueryData(queryKey, enabled);
    },
    onError: () => void client.invalidateQueries({ queryKey }),
  });
  const title = 'Everyday actions for agents';
  return (
    <FramedCard
      title={title}
      bodyClassName="grid gap-3 p-4 text-sm"
      action={
        setting.isSuccess && (
          <button
            type="button"
            role="switch"
            aria-label={title}
            aria-checked={setting.data}
            disabled={!supported || !canChange || save.isPending}
            onClick={() => save.mutate(!setting.data)}
            className="group inline-flex min-h-11 items-center gap-2 rounded text-sm font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:cursor-not-allowed"
          >
            {setting.data ? 'On' : 'Off'}
            <span className="inline-flex h-6 w-11 items-center rounded-full bg-fg-muted px-1 group-aria-checked:bg-accent">
              <span className="size-4 rounded-full bg-surface group-aria-checked:translate-x-5" />
            </span>
          </button>
        )
      }
    >
      {!supported && !meta.isPending && (
        <p role="status">Everyday actions require 0.7.0 formats on every server.</p>
      )}
      <p>
        Agents signed in with MCP OAuth or an agent token can act within their sponsor’s current
        permissions and the credential’s scopes and project limits.
      </p>
      <ul className="grid list-disc gap-1 pl-5">
        <li>Post comments and change only comments by agents of the same sponsor.</li>
        <li>Reassign work outside approval steps. Separation of duties still applies.</li>
        <li>
          Test drafts without functions. Tests with functions require a person in the browser.
        </li>
        <li>
          Create projects and teams with an owner or admin sponsor and an organization-wide
          credential.
        </li>
      </ul>
      <p>
        This grants no rights to approve work, manage members, roles, invitations, tokens, secrets
        or policies, or archive projects. Execution, service and Git sync credentials gain no
        access.
      </p>
      <p className="text-fg-muted">
        Only an owner in the browser with fresh MFA can change this setting. Changes are audited and
        take effect on the next request.
      </p>
      {setting.isPending && <p role="status">Loading agent permissions…</p>}
      {setting.isError && <p role="alert">Could not load agent permissions.</p>}
      {save.isError && <p role="alert">{orgSecurityError(save.error)}</p>}
      {save.isPending && <p role="status">Saving agent permissions…</p>}
    </FramedCard>
  );
}
