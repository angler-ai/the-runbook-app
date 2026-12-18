// A published runbook's webhook trigger signing secrets and the
// project's URL token policy, for people who may manage webhooks.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Check, Copy, KeyRound } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { api, ApiError, type Schemas } from '../../api/client';
import { Button } from '../../ui/primitives/button';

export type TriggerPolicyView = Schemas['TriggerPolicyView'];
export type TriggerSigningView = Schemas['TriggerSigningView'];

const triggersKey = (project: string, runbook: string) =>
  ['projects', project, 'runbooks', runbook, 'triggers'] as const;
const policyKey = (project: string) => ['projects', project, 'trigger-policy'] as const;

export function triggerSecurityError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 403)
      return 'Managing triggers needs the project admin role and webhooks:manage.';
    if (error.code === 'auth.mfa_step_up')
      return 'Confirm it is you with a second factor, then try again.';
    return error.message || error.code;
  }
  return 'The change could not be saved. Try again.';
}

/** Each published webhook trigger's signing state, by trigger ID. */
export function useTriggerSigning(project: string, runbook: string, enabled: boolean) {
  return useQuery({
    queryKey: triggersKey(project, runbook),
    enabled,
    retry: false,
    queryFn: async () => {
      const { data } = await api.GET('/v1/projects/{p}/runbooks/{rb}/triggers', {
        params: { path: { p: project, rb: runbook } },
      });
      return new Map((data?.items ?? []).map((t) => [t.id, t.signing ?? null]));
    },
  });
}

export function useTriggerPolicy(project: string, enabled: boolean) {
  return useQuery({
    queryKey: policyKey(project),
    enabled,
    retry: false,
    queryFn: async () => {
      const { data } = await api.GET('/v1/projects/{p}/trigger-policy', {
        params: { path: { p: project } },
      });
      return data as TriggerPolicyView;
    },
  });
}

/** Loads the signing state and policy for its children (needs a QueryClient). */
export function ManagedTriggerSecurity({
  manage,
  children,
}: {
  manage: { projectId: string; runbookId: string };
  children: (
    signing: Map<string, TriggerSigningView | null> | undefined,
    policy: TriggerPolicyView | undefined,
  ) => ReactNode;
}) {
  const signing = useTriggerSigning(manage.projectId, manage.runbookId, true);
  const policy = useTriggerPolicy(manage.projectId, true);
  return <>{children(signing.data, policy.data)}</>;
}

/** Issue, rotate or remove one trigger's signing secret; a new secret shows once. */
export function TriggerSigningControl({
  project,
  runbook,
  trigger,
  signing,
}: {
  project: string;
  runbook: string;
  trigger: string;
  signing: TriggerSigningView | null;
}) {
  const queryClient = useQueryClient();
  const [secret, setSecret] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const refresh = () => queryClient.invalidateQueries({ queryKey: triggersKey(project, runbook) });
  const path = { p: project, rb: runbook, trigger };
  const issue = useMutation({
    mutationFn: async () => {
      const key = `trigger_secret_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
      const { data } = await api.POST(
        '/v1/projects/{p}/runbooks/{rb}/triggers/{trigger}/signing-secret',
        { params: { path, header: { 'Idempotency-Key': key } } },
      );
      return data!;
    },
    onSuccess(data) {
      setSecret(data.secret);
      void refresh();
    },
  });
  const remove = useMutation({
    mutationFn: async () => {
      await api.DELETE('/v1/projects/{p}/runbooks/{rb}/triggers/{trigger}/signing-secret', {
        params: { path },
      });
    },
    onSuccess() {
      setSecret(null);
      void refresh();
    },
  });
  const error = issue.error ?? remove.error;
  const busy = issue.isPending || remove.isPending;

  return (
    <div className="grid gap-2">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <KeyRound className="size-3.5 text-fg-muted" aria-hidden="true" />
        <span className="text-fg-muted">
          {signing
            ? signing.previous_secret_expires_at_ms
              ? 'Signed (the previous secret is still accepted for up to 24 hours)'
              : 'Signed'
            : 'No signing secret'}
        </span>
        <Button
          type="button"
          size="sm"
          variant="secondary"
          disabled={busy}
          aria-label={`${signing ? 'Rotate' : 'Create'} ${trigger} signing secret`}
          onClick={() => {
            remove.reset();
            setCopied(false);
            issue.mutate();
          }}
        >
          {signing ? 'Rotate secret' : 'Create signing secret'}
        </Button>
        {signing ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={busy}
            aria-label={`Remove ${trigger} signing secret`}
            onClick={() => {
              issue.reset();
              remove.mutate();
            }}
          >
            Remove secret
          </Button>
        ) : null}
      </div>
      {secret ? (
        <div className="grid gap-1.5 rounded-md border border-verdict-warn-border bg-verdict-warn-bg p-3 text-xs text-verdict-warn-fg">
          <p>Copy this signing secret now. It is not shown again.</p>
          <div className="flex flex-wrap items-center gap-2">
            <code
              aria-label={`${trigger} signing secret`}
              className="min-w-0 flex-1 break-all rounded bg-surface-raised px-2 py-1 font-mono text-fg"
            >
              {secret}
            </code>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              onClick={() => {
                navigator.clipboard.writeText(secret).then(
                  () => setCopied(true),
                  () => setCopied(false),
                );
              }}
            >
              {copied ? (
                <Check className="size-3.5" aria-hidden="true" />
              ) : (
                <Copy className="size-3.5" aria-hidden="true" />
              )}
              {copied ? 'Copied' : 'Copy'}
            </Button>
          </div>
        </div>
      ) : null}
      {error ? (
        <p role="alert" className="text-xs text-fg">
          {triggerSecurityError(error)}
        </p>
      ) : null}
    </div>
  );
}

/** Whether the project's trigger URLs may carry a token, with a warning while they do. */
export function TriggerPolicyControl({
  project,
  policy,
}: {
  project: string;
  policy: TriggerPolicyView;
}) {
  const queryClient = useQueryClient();
  const save = useMutation({
    mutationFn: async (urlTokens: boolean) => {
      const { data } = await api.PUT('/v1/projects/{p}/trigger-policy', {
        params: { path: { p: project } },
        body: { url_tokens: urlTokens },
      });
      return data as TriggerPolicyView;
    },
    onSuccess(next) {
      queryClient.setQueryData(policyKey(project), next);
    },
  });
  const usedAt = policy.url_token_used_at_ms;
  return (
    <div className="grid gap-2 text-xs">
      {policy.url_tokens ? (
        <div
          role="status"
          className="flex items-start gap-2 rounded-md border border-verdict-warn-border bg-verdict-warn-bg p-3 text-verdict-warn-fg"
        >
          <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          <p>
            This project&apos;s triggers accept a token in the URL (<code>?token=</code>), where
            proxies and load balancers can log it.
            {usedAt != null
              ? ` A trigger last accepted one on ${new Date(usedAt).toLocaleString()}.`
              : ''}{' '}
            Move senders to a signing secret or an <code>Authorization</code> header, then refuse
            URL tokens.
          </p>
        </div>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-fg-muted">
          Tokens in trigger URLs: {policy.url_tokens ? 'accepted' : 'refused'}
        </span>
        <Button
          type="button"
          size="sm"
          variant="secondary"
          disabled={save.isPending}
          onClick={() => save.mutate(!policy.url_tokens)}
        >
          {policy.url_tokens ? 'Refuse URL tokens' : 'Accept URL tokens'}
        </Button>
      </div>
      {save.isError ? (
        <p role="alert" className="text-fg">
          {triggerSecurityError(save.error)}
        </p>
      ) : null}
    </div>
  );
}
