import { AgentConfigPolicy } from './AgentConfigPolicy';
import { useMe } from '../../api/hooks';
import { useUnsavedForms, useFormDraft } from './useUnsavedForms';
import { useEffect, useState, type ReactNode } from 'react';
import { useRunnerRoot } from './roots';
import { useLocation } from '@tanstack/react-router';
import { Button } from '../../ui/primitives/button';
import { Input } from '../../ui/primitives/input';
import {
  runnerError,
  useRunnerMutation,
  useRunnerQuery,
  type Items,
  type RunnerStatus,
} from './api';
import { Field, Rows } from './presentation';
import {
  BudgetFields,
  EgressFields,
  FieldError,
  FormSection,
  RunnerForm,
  ReviewBudgetChanges,
  increasedCaps,
  type CapChange,
  Problem,
  numberField,
  readBudgets,
  readEgress,
  requiredText,
} from './runnerForms';
import type { EgressRule, Limits, Project } from './resources';

type Policy = {
  org_concurrency: number | null;
  org_cost_per_day_usd: number | null;
  org_cost_per_month_usd: number | null;
  alert_threshold_percent: number | null;
  agent_concurrency: number;
  agent_max_cost_usd: number;
  run_max_cost_usd: number | null;
  time_zone: string;
  project_limits: Record<string, Limits>;
  default_egress: EgressRule[];
  anthropic_web_tools?: boolean;
  anthropic_cloud_unrestricted_network?: boolean;
};
type Group = Limits & { group_id: string; name: string };
const caps: (keyof Limits)[] = [
  'cost_per_day_usd',
  'cost_per_month_usd',
  'concurrency',
  'alert_threshold_percent',
];

function organizationCaps(policy: Policy): Limits {
  return {
    cost_per_day_usd: policy.org_cost_per_day_usd,
    cost_per_month_usd: policy.org_cost_per_month_usd,
    concurrency: policy.org_concurrency,
    alert_threshold_percent: policy.alert_threshold_percent,
  };
}

function defaultCaps(policy: Policy): Limits {
  return {
    concurrency: policy.agent_concurrency,
    max_step_cost_usd: policy.agent_max_cost_usd,
    max_run_cost_usd: policy.run_max_cost_usd,
  };
}

function PolicyForm<T>({
  checks,
  status,
  editable,
  path,
  children,
  body,
  method = 'PUT',
  submitLabel = 'Save limits',
  savingPolicy,
  setSavingPolicy,
  review,
}: {
  status: RunnerStatus;
  editable: boolean;
  path: string;
  children: ReactNode;
  checks: ReturnType<typeof useUnsavedForms>;
  body(data: FormData): T;
  review(body: T): CapChange[];
  submitLabel?: string;
  savingPolicy?: boolean;
  setSavingPolicy?: (saving: boolean) => void;
  method?: 'PUT' | 'PATCH';
}) {
  const draft = useFormDraft(checks);
  const mutation = useRunnerMutation(status);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [confirmation, setConfirmation] = useState<{ input: T; changes: CapChange[] }>();
  const pending = mutation.isPending || Boolean(savingPolicy);
  async function save(input: T) {
    if (pending) return;
    setSavingPolicy?.(true);
    setError('');
    try {
      await mutation.mutateAsync({ path, method, body: input });
      setConfirmation(undefined);
      draft.saved();
      setMessage(submitLabel === 'Save agent access' ? 'Agent access saved.' : 'Limits saved.');
    } catch (problem) {
      setConfirmation(undefined);
      setError(runnerError(problem));
    } finally {
      setSavingPolicy?.(false);
    }
  }
  return (
    <RunnerForm
      className="grid gap-3"
      onSubmit={async (event) => {
        setError('');
        setMessage('');
        const input = body(new FormData(event.currentTarget));
        const changes = review(input);
        if (changes.length) setConfirmation({ input, changes });
        else await save(input);
      }}
    >
      {confirmation && (
        <ReviewBudgetChanges
          changes={confirmation.changes}
          close={() => setConfirmation(undefined)}
          onConfirm={() => save(confirmation.input)}
          pending={pending}
        />
      )}
      <fieldset {...draft.fields} className="grid min-w-0 gap-4" disabled={!editable || pending}>
        {children}
      </fieldset>
      {editable && (
        <Button type="submit" className="w-fit justify-self-end" disabled={pending}>
          {mutation.isPending ? 'Saving…' : submitLabel}
        </Button>
      )}
      <Problem>{error}</Problem>
      {message && (
        <p role="status" className="text-sm text-success">
          {message}
        </p>
      )}
    </RunnerForm>
  );
}

export function PolicyPage({
  status,
  editable,
  projects,
}: {
  status: RunnerStatus;
  editable: boolean;
  projects: Project[];
}) {
  const checks = useUnsavedForms();
  const me = useMe();
  const [savingPolicy, setSavingPolicy] = useState(false);
  const policy = useRunnerQuery<Policy>(status, '/policy');
  const groups = useRunnerQuery<Items<Group>>(status, '/groups');
  const { root, roots, scoped } = useRunnerRoot();
  const groupTitle = (group: Group) =>
    roots.find((r) => r.key === group.group_id)?.title ?? group.name;
  const hash = useLocation({ select: (location) => location.hash });
  useEffect(() => {
    if (policy.data && hash) document.getElementById(hash)?.scrollIntoView?.();
  }, [hash, policy.data, groups.data]);
  if (policy.error && !policy.data) return <Problem>{runnerError(policy.error)}</Problem>;
  if (!policy.data) return <p role="status">Loading policy…</p>;
  const data = policy.data;
  const hasAnthropic = status.groups.some((group) => group.kind === 'anthropic');
  const showAccess = scoped ? root?.kind === 'anthropic' : hasAnthropic;
  const currentGroups =
    groups.data?.items.filter((group) => !scoped || group.group_id === root?.key) ?? [];
  return (
    <div className="grid gap-4">
      <section aria-labelledby="all-runners" className="grid min-w-0 gap-3">
        <h2 id="all-runners" className="text-lg font-semibold">
          All runners
        </h2>
        {me.data?.org.id && (
          <AgentConfigPolicy
            org={me.data.org.id}
            editable={editable && me.data.credential.actor_kind === 'human'}
          />
        )}
        <PolicyForm
          checks={checks}
          status={status}
          editable={editable}
          path="/policy"
          savingPolicy={savingPolicy}
          setSavingPolicy={setSavingPolicy}
          review={(next: Policy) => [
            ...increasedCaps('Organization', organizationCaps(data), organizationCaps(next)),
            ...increasedCaps('Agent and step defaults', defaultCaps(data), defaultCaps(next)),
            ...projects.flatMap((project) =>
              increasedCaps(
                project.title,
                data.project_limits[project.id] ?? {},
                next.project_limits[project.id] ?? {},
              ),
            ),
          ]}
          body={(form) => {
            const limits = readBudgets(form, 'org:', caps, 'Organization');
            const timeZone = requiredText(form, 'time_zone', 'Budget time zone');
            try {
              new Intl.DateTimeFormat('en', { timeZone });
            } catch {
              throw new FieldError(
                'time_zone',
                'Budget time zone must be an IANA time zone, such as America/Los_Angeles.',
              );
            }
            return {
              org_cost_per_day_usd: limits.cost_per_day_usd ?? null,
              org_cost_per_month_usd: limits.cost_per_month_usd ?? null,
              org_concurrency: limits.concurrency ?? null,
              alert_threshold_percent: limits.alert_threshold_percent ?? null,
              agent_concurrency: numberField(
                form,
                'agent_concurrency',
                'Default agent concurrency',
                {
                  integer: true,
                  max: 2_147_483_647,
                  required: true,
                },
              )!,
              agent_max_cost_usd: numberField(
                form,
                'agent_max_cost_usd',
                'Default step cap (USD)',
                {
                  required: true,
                },
              )!,
              run_max_cost_usd: numberField(form, 'run_max_cost_usd', 'Default run cap (USD)'),
              time_zone: timeZone,
              default_egress: readEgress(form),
              project_limits: {
                ...data.project_limits,
                ...Object.fromEntries(
                  projects.map((project) => {
                    const set = readBudgets(form, project.id + ':', caps, project.title);
                    return [
                      project.id,
                      Object.fromEntries(Object.entries(set).filter(([, value]) => value != null)),
                    ];
                  }),
                ),
              },
            };
          }}
        >
          <FormSection headingLevel={3} id="policy-budgets" title="Organization budgets">
            <BudgetFields prefix="org:" keys={caps} initial={organizationCaps(data)}>
              <Field label="Budget time zone">
                <Input
                  name="time_zone"
                  defaultValue={data.time_zone}
                  placeholder="America/Los_Angeles"
                />
              </Field>
            </BudgetFields>
          </FormSection>
          <FormSection headingLevel={3} id="policy-defaults" title="Agent and step defaults">
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
              <Field label="Default agent concurrency">
                <Input
                  inputMode="numeric"
                  name="agent_concurrency"
                  defaultValue={data.agent_concurrency}
                />
              </Field>
              <Field label="Default step cap (USD)">
                <Input
                  inputMode="decimal"
                  name="agent_max_cost_usd"
                  defaultValue={data.agent_max_cost_usd}
                />
              </Field>
              <Field label="Default run cap (USD)">
                <Input
                  inputMode="decimal"
                  name="run_max_cost_usd"
                  defaultValue={data.run_max_cost_usd ?? ''}
                />
              </Field>
            </div>
          </FormSection>
          <FormSection
            headingLevel={3}
            title="Project limits"
            flush
            description="Project caps apply alongside organization and runner group budgets."
          >
            <Rows
              framed
              label="Project limits"
              numericColumns={[
                'Daily cap (USD)',
                'Monthly cap (USD)',
                'Concurrent steps',
                'Alert threshold (%)',
              ]}
              stackOnMobile
              columns={[
                'Project',
                'Daily cap (USD)',
                'Monthly cap (USD)',
                'Concurrent steps',
                'Alert threshold (%)',
              ]}
              rows={projects.map((project) => ({
                id: project.id,
                cells: [
                  <span id={`project-${project.id}`} className="inline-block font-medium sm:py-2">
                    {project.title}
                  </span>,
                  ...caps.map((key, index) => (
                    <Input
                      key={key}
                      aria-label={`${project.title} ${['daily cap', 'monthly cap', 'concurrency', 'alert threshold'][index]}`}
                      name={project.id + ':' + key}
                      inputMode="decimal"
                      defaultValue={data.project_limits?.[project.id]?.[key] ?? ''}
                      className="min-w-20 text-right"
                    />
                  )),
                ],
              }))}
            />
          </FormSection>
          <FormSection
            headingLevel={3}
            title="Default egress"
            description="Choose the access agents may use for each host."
          >
            <EgressFields initial={data.default_egress} />
          </FormSection>
        </PolicyForm>
      </section>
      <Problem>{groups.error && runnerError(groups.error)}</Problem>
      {(currentGroups.length > 0 || showAccess) && (
        <section aria-labelledby="runner-settings" className="mt-2 grid min-w-0 gap-3">
          <h2 id="runner-settings" className="text-lg font-semibold">
            {scoped && 'Only '}
            {root?.title ?? 'Runner'}
          </h2>
          {currentGroups.map((group) => (
            <FormSection
              headingLevel={3}
              key={group.group_id}
              id={`group-${group.group_id}`}
              title={`${groupTitle(group)} budgets`}
            >
              <PolicyForm
                checks={checks}
                status={status}
                editable={editable}
                path={`/groups/${group.group_id}`}
                method="PATCH"
                submitLabel="Save runner budgets"
                body={(form) => readBudgets(form, '', caps, groupTitle(group))}
                review={(next) => increasedCaps(`${groupTitle(group)} budgets`, group, next)}
              >
                <BudgetFields keys={caps} initial={group} />
              </PolicyForm>
            </FormSection>
          ))}
          {showAccess && (
            <FormSection
              headingLevel={3}
              title="Agent access"
              description="These settings apply to agents on the Anthropic runner."
            >
              <PolicyForm
                checks={checks}
                status={status}
                editable={editable}
                path="/policy"
                submitLabel="Save agent access"
                savingPolicy={savingPolicy}
                setSavingPolicy={setSavingPolicy}
                review={() => []}
                body={(form) => ({
                  anthropic_web_tools: form.has('anthropic_web_tools'),
                  anthropic_cloud_unrestricted_network: form.has(
                    'anthropic_cloud_unrestricted_network',
                  ),
                })}
              >
                <label className="flex gap-2 text-sm">
                  <input
                    type="checkbox"
                    name="anthropic_web_tools"
                    className="accent-accent"
                    defaultChecked={data.anthropic_web_tools ?? false}
                  />
                  <span>
                    Web search and fetch tools
                    <span className="block text-xs text-fg-muted">
                      Let Anthropic agents use web search and web fetch.
                    </span>
                  </span>
                </label>
                <label className="flex gap-2 text-sm">
                  <input
                    type="checkbox"
                    name="anthropic_cloud_unrestricted_network"
                    className="accent-accent"
                    defaultChecked={data.anthropic_cloud_unrestricted_network ?? false}
                  />
                  <span>
                    Unrestricted network in Anthropic cloud
                    <span className="block text-xs text-fg-muted">
                      Let Anthropic cloud sandboxes reach hosts beyond the environment allowed
                      hosts.
                    </span>
                  </span>
                </label>
              </PolicyForm>
            </FormSection>
          )}
        </section>
      )}
    </div>
  );
}
