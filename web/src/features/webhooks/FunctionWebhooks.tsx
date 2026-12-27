import { FramedCard } from '../../ui/layout/FramedCard';
import { Rows, sentenceCase } from '../runner/presentation';
import { StatusPill } from '../../ui/status/StatusPill';
import { useRunnerTitles } from '../runner/roots';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { api, ApiError, type Schemas } from '../../api/client';
import { useMe, useMeta } from '../../api/hooks';
import { Button } from '../../ui/primitives/button';
import { nativeSelectClasses, Input } from '../../ui/primitives/input';
import { Label } from '../../ui/primitives/label';
import { functionApi, functionFailureMessage, useFunctionAccess } from '../functions/api';
import { useRunnerStatus } from '../runner/api';
import { DiffView } from '../../ui/lists/DiffView';
import { friendlyWebhookError } from './hooks';

export type Target = Extract<Schemas['WebhookTargetView'], { kind: 'function' }>;
type Review = Schemas['FunctionWebhookReviewView'];
type InvocationReceiptView = Schemas['FunctionInvocationReceiptView'];
export type Runbook = { runbook_id: string; slug: string; title?: string | null };

export const useFunctionWebhookCapability = () =>
  useMeta().data?.capabilities?.function_webhook_targets === true;

const targetsKey = (p: string) => ['projects', p, 'webhook-targets'] as const;
const section = 'grid min-w-0 gap-3 p-4 wrap-anywhere [&_select]:max-w-md [&_input]:max-w-md';
function InvocationStatus({ state }: { state: string }) {
  const status =
    state === 'succeeded' || state === 'delivered'
      ? 'succeeded'
      : state === 'failed'
        ? 'failed'
        : state === 'cancelled'
          ? 'cancelled'
          : state === 'running'
            ? 'running'
            : 'waiting';
  return <StatusPill status={status} label={sentenceCase(state)} />;
}
const code =
  'max-h-64 overflow-auto rounded border border-border p-2 text-xs max-sm:whitespace-pre-wrap max-sm:wrap-anywhere';
const invocationStatuses = [
  'queued',
  'running',
  'retry_wait',
  'succeeded',
  'failed',
  'cancelled',
] as const;

export function useTargets(p: string, enabled: boolean) {
  return useQuery({
    queryKey: targetsKey(p),
    enabled,
    queryFn: async () => {
      const { data } = await api.GET('/v1/projects/{p}/webhook-targets', {
        params: { path: { p } },
      });
      return (data?.items ?? []).filter((item): item is Target => item.kind === 'function');
    },
  });
}

export function statusesFor(events: readonly string[]) {
  if (
    events.length === 0 ||
    events.some((event) => event !== 'execution.completed' && event !== 'step.blocked')
  )
    return [];
  return [
    ...(events.includes('execution.completed') ? ['succeeded', 'failed', 'cancelled'] : []),
    ...(events.includes('step.blocked') ? ['blocked'] : []),
  ];
}

export function StatusFilter({
  events,
  values,
  onChange,
  disabled,
}: {
  events: readonly string[];
  values: readonly string[];
  onChange: (values: string[]) => void;
  disabled?: boolean;
}) {
  const possible = statusesFor(events);
  if (!possible.length) return null;
  return (
    <fieldset className="grid gap-2 text-xs" disabled={disabled}>
      <legend className="font-medium">Source status</legend>
      <p className="text-fg-muted">Leave every status clear to match all statuses.</p>
      {possible.map((status) => (
        <label key={status} className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={values.includes(status)}
            onChange={(event) =>
              onChange(
                event.target.checked
                  ? [...values, status]
                  : values.filter((value) => value !== status),
              )
            }
          />
          {status[0]?.toUpperCase()}
          {status.slice(1)}
        </label>
      ))}
    </fieldset>
  );
}

function authPlacement(value: unknown) {
  const rules = value as
    { auth_placement?: { kind?: string; pointer?: string }; hosts?: string[] } | undefined;
  if (!rules) return undefined;
  return {
    label:
      rules.auth_placement?.kind === 'json_body'
        ? `JSON body field ${rules.auth_placement.pointer ?? ''}`
        : 'Header',
    hosts: rules.hosts ?? [],
  };
}

function ReviewSource({ p, target, previous }: { p: string; target: Target; previous?: Target }) {
  const proposed = useQuery({
    queryKey: [...functionApi.key(p), target.function_name, target.version.version],
    queryFn: () => functionApi.get(p, target.function_name, target.version.version),
  });
  const original = useQuery({
    queryKey: [...functionApi.key(p), previous?.function_name, previous?.version.version],
    enabled: Boolean(previous && previous.version.digest !== target.version.digest),
    queryFn: () => functionApi.get(p, previous!.function_name, previous!.version.version),
  });
  return (
    <details>
      <summary>Published function source</summary>
      {proposed.isError || original.isError ? (
        <p role="alert">Could not load the published source.</p>
      ) : null}
      {original.data && proposed.data ? (
        <DiffView before={original.data.version.source} after={proposed.data.version.source} />
      ) : proposed.data ? (
        <pre className={code}>{proposed.data.version.source}</pre>
      ) : null}
    </details>
  );
}

function BindingPolicy({ rules }: { rules: unknown }) {
  const config = rules as
    | {
        request_policy?: {
          routes?: { id: string; method: string; path: string; effect: string; body?: unknown }[];
        };
        auth_placement?: { kind: string; response_fields?: Record<string, unknown> };
      }
    | undefined;
  const routes = config?.request_policy?.routes ?? [];
  const fields = config?.auth_placement?.response_fields;
  return (
    <>
      {routes.map((route) => (
        <div key={route.id}>
          <p>
            {route.method} {route.path} · {route.effect}
          </p>
          {route.body != null ? (
            <>
              <p>JSON body template</p>
              <pre className={code}>
                {JSON.stringify(
                  route.body,
                  (_key, value: unknown) =>
                    typeof value === 'object' && value !== null && '$credential' in value
                      ? '<credential placeholder>'
                      : value,
                  2,
                )}
              </pre>
            </>
          ) : null}
        </div>
      ))}
      {fields ? (
        <>
          <p>Reviewed response fields</p>
          <pre className={code}>{JSON.stringify(fields, null, 2)}</pre>
        </>
      ) : null}
    </>
  );
}

function RunnerName({ id }: { id: string }) {
  const me = useMe().data;
  const titles = useRunnerTitles(
    me?.credential.scopes.includes('runner:read') ? me.org.id : undefined,
  );
  return <span title={id}>{titles.get(id) ?? id}</span>;
}
export function runbookNames(ids: string[], runbooks: Runbook[]) {
  return ids
    .map((id) => {
      const row = runbooks.find((r) => r.runbook_id === id);
      return row?.title ?? row?.slug ?? id;
    })
    .join(', ');
}

function ReviewChanges({
  previous,
  target,
  runbooks,
}: {
  previous: Target;
  target: Target;
  runbooks: Runbook[];
}) {
  const fields = (value: Target): Record<string, string> => ({
    Enabled: value.enabled ? 'Yes' : 'No',
    Events: value.events.join(', '),
    Statuses: value.statuses.join(', ') || 'All',
    Runbooks: runbookNames(value.runbooks, runbooks) || 'All',
    Tags: value.tags.join(', ') || 'Any',
    'Function pin': `${value.function_name} v${value.version.version} · ${value.version.digest}`,
    'Runner group': value.execution.group_id,
    Environment: `${value.execution.environment.environment_id} v${value.execution.environment.environment_version} · ${value.execution.environment.profile} · ${value.execution.environment.release}`,
    'Image digest': value.execution.environment.image_digest,
    'Source run reads': value.read_source_execution ? 'On' : 'Off',
  });
  const before = fields(previous);
  return (
    <Rows
      fixed
      label="Configuration changes"
      columns={['Setting', 'Before', 'After']}
      rows={Object.entries(fields(target)).map(([label, after]) => {
        const emphasis = before[label] !== after ? 'font-medium' : undefined;
        const value = (text: string) => (
          <span className={emphasis}>
            {label === 'Runner group' ? <RunnerName id={text} /> : text}
          </span>
        );
        return {
          id: label,
          cells: [<span className={emphasis}>{label}</span>, value(before[label]!), value(after)],
        };
      })}
    />
  );
}

function RedeliveryDetails({ details }: { details: NonNullable<Review['redelivery']> }) {
  return (
    <dl className="grid gap-1 text-sm">
      <dt>Original delivery</dt>
      <dd>{details.delivery_id}</dd>
      <dt>Event ID</dt>
      <dd>{details.event_id}</dd>
      <dt>Event type</dt>
      <dd>{details.event_type}</dd>
      <dt>Event status</dt>
      <dd>{details.status}</dd>
      <dt>Source run</dt>
      <dd>
        <a className="underline" href={`/x/${encodeURIComponent(details.execution_id)}`}>
          {details.execution_id}
        </a>
      </dd>
    </dl>
  );
}

function BindingSummary({ target, review = false }: { target: Target; review?: boolean }) {
  const group = target.execution.group_id;
  return (
    <div className="grid gap-2 text-sm">
      <p>
        {target.function_name} · Version {target.version.version} ·{' '}
        {target.execution.environment.release}
      </p>
      <p>
        Native runner group <RunnerName id={group} />
      </p>
      <p>Source execution details {target.read_source_execution ? 'enabled' : 'disabled'}</p>
      {target.read_source_execution ? (
        <p>
          Reads the source execution, steps, outputs and report within the reviewer's access.
          {target.runbooks.length
            ? ' Limited to the selected runbooks.'
            : ' Applies to matching runs in this project.'}
        </p>
      ) : null}
      {Object.entries(target.execution.connections).map(([name, binding]) => {
        const placement = authPlacement(target.binding_rules[name]);
        return (
          <div key={name} className="grid gap-1">
            <strong>{name}</strong>
            <span>
              {binding.privilege} · {placement?.label ?? 'Placement unavailable'}
              {placement?.hosts.length ? ` · ${placement.hosts.join(', ')}` : ''}
            </span>
            {review ? <BindingPolicy rules={target.binding_rules[name]} /> : null}
          </div>
        );
      })}
      {target.contract ? (
        <details>
          <summary>Input and output contract</summary>
          <pre className={code}>{JSON.stringify(target.contract, null, 2)}</pre>
        </details>
      ) : null}
    </div>
  );
}

export async function prepareFunctionReview(
  p: string,
  body: Schemas['FunctionWebhookReviewRequest'],
  target?: Target,
) {
  const { data } = await api.POST('/v1/projects/{p}/webhook-targets/function-review', {
    params: {
      path: { p },
      ...(target ? { header: { 'If-Match': `"webhook-${target.revision}"` } } : {}),
    },
    body,
  });
  if (!data) throw new Error('Review is unavailable.');
  return data;
}

export function useRemoveTarget(p: string, onRemoved: () => void) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (target: Target) =>
      api.DELETE('/v1/projects/{p}/webhook-targets/{id}', {
        params: {
          path: { p, id: target.id },
          header: { 'If-Match': `"webhook-${target.revision}"` },
        },
      }),
    onSuccess: () => {
      onRemoved();
      return client.invalidateQueries({ queryKey: targetsKey(p) });
    },
  });
}

export function FunctionReview({
  p,
  runbooks,
  activeReview,
  onClose,
  onConfirmed,
}: {
  p: string;
  activeReview: Review;
  runbooks: Runbook[];
  onClose: () => void;
  onConfirmed: () => void;
}) {
  const client = useQueryClient();
  const confirm = useMutation({
    mutationFn: async (review: Review) =>
      (
        await api.POST('/v1/projects/{p}/webhook-targets/function-review/confirm', {
          params: {
            path: { p },
            header: { 'Idempotency-Key': review.id, 'If-Match': review.target_etag ?? undefined },
          },
          body: { review_id: review.id, operation: review.operation },
        })
      ).data,
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: targetsKey(p) });
      onConfirmed();
    },
  });
  if (activeReview.target.kind !== 'function') return null;
  return (
    <FramedCard
      bodyClassName={section}
      title={
        activeReview.operation === 'redeliver' ? 'Send webhook again' : 'Review function webhook'
      }
    >
      <h3>{activeReview.target.name}</h3>
      {activeReview.operation === 'redeliver' && activeReview.redelivery ? (
        <>
          <p>Queue another delivery of this event.</p>
          <RedeliveryDetails details={activeReview.redelivery} />
        </>
      ) : activeReview.previous?.kind === 'function' ? (
        <ReviewChanges
          runbooks={runbooks}
          previous={activeReview.previous}
          target={activeReview.target}
        />
      ) : null}
      <BindingSummary target={activeReview.target} review />
      <ReviewSource
        p={p}
        target={activeReview.target}
        previous={activeReview.previous?.kind === 'function' ? activeReview.previous : undefined}
      />
      <p className="text-sm">
        {activeReview.target.events.join(', ')}
        {activeReview.target.statuses.length ? ` · ${activeReview.target.statuses.join(', ')}` : ''}
      </p>
      <p className="text-sm">
        Runbooks · {runbookNames(activeReview.target.runbooks, runbooks) || 'All runbooks'}
      </p>
      <p className="text-sm">Tags · {activeReview.target.tags.join(', ') || 'Any tag'}</p>
      <div className="flex gap-2">
        <Button
          disabled={
            confirm.isPending ||
            Boolean(activeReview.applied) ||
            !activeReview.operation ||
            (activeReview.operation === 'redeliver' && !activeReview.redelivery)
          }
          onClick={() => confirm.mutate(activeReview)}
        >
          {activeReview.operation === 'redeliver' ? 'Send again' : 'Confirm review'}
        </Button>
        <Button variant="secondary" disabled={confirm.isPending} onClick={onClose}>
          Close
        </Button>
      </div>
      {confirm.isError ? <p role="alert">{friendlyWebhookError(confirm.error)}</p> : null}
    </FramedCard>
  );
}

export function RunbookFilters({
  runbooks,
  selectedRunbooks,
  setRunbooks,
  tags,
  setTags,
  more,
  tagLabel = 'Tags',
}: {
  runbooks: Runbook[];
  selectedRunbooks: string[];
  setRunbooks: (items: string[]) => void;
  tags: string;
  setTags: (value: string) => void;
  more?: () => void;
  tagLabel?: string;
}) {
  return (
    <>
      {runbooks.length ? (
        <fieldset className="grid gap-2 text-sm">
          <legend className="font-medium">Runbooks</legend>
          <p>Leave all clear to include every runbook in this project.</p>
          {runbooks.map((row) => (
            <label key={row.runbook_id} className="flex gap-2">
              <input
                type="checkbox"
                checked={selectedRunbooks.includes(row.runbook_id)}
                onChange={(event) =>
                  setRunbooks(
                    event.target.checked
                      ? [...selectedRunbooks, row.runbook_id]
                      : selectedRunbooks.filter((id) => id !== row.runbook_id),
                  )
                }
              />
              {row.title ?? row.slug}
            </label>
          ))}
          {more && (
            <Button variant="secondary" type="button" onClick={more}>
              Load more runbooks
            </Button>
          )}
        </fieldset>
      ) : null}
      <label className="grid gap-1 text-sm">
        {tagLabel}
        <Input
          value={tags}
          onChange={(event) => setTags(event.target.value)}
          placeholder="Comma-separated tags"
        />
      </label>
    </>
  );
}

function TargetForm({
  p,
  runbooks,
  target,
  onReview,
  onCancel,
}: {
  p: string;
  runbooks: Runbook[];
  target?: Target;
  onReview: (review: Review) => void;
  onCancel: () => void;
}) {
  const library = useQuery({
    queryKey: [...functionApi.key(p), 'webhook-picker'],
    queryFn: () => functionApi.list(p),
  });
  const access = useFunctionAccess(p, true);
  const registry = useRunnerStatus(access.orgId);
  const group = access.policy.data?.policy.group_id ?? target?.execution.group_id;
  const liveBindings = registry.data?.runners.find(
    (worker) => worker.group_id === group && worker.kind === 'native' && worker.status === 'ready',
  )?.functions?.bindings?.[p];
  const [functionName, setFunctionName] = useState(target?.function_name ?? '');
  const [version, setVersion] = useState(
    target?.update_available ? '' : String(target?.version.version ?? ''),
  );
  const [name, setName] = useState(target?.name ?? '');
  const [events, setEvents] = useState<string[]>(target?.events ?? ['execution.completed']);
  const [statuses, setStatuses] = useState<string[]>(target?.statuses ?? []);
  const [selectedRunbooks, setRunbooks] = useState<string[]>(target?.runbooks ?? []);
  const [tags, setTags] = useState((target?.tags ?? []).join(', '));
  const [enabled, setEnabled] = useState(target?.enabled ?? true);
  const [sourceRead, setSourceRead] = useState(target?.read_source_execution ?? false);
  const entry = library.data?.items.find(({ entry }) => entry.name === functionName)?.entry;
  const prepare = useMutation({
    mutationFn: async () => {
      const data = await prepareFunctionReview(
        p,
        {
          subscription_id: target?.id,
          name: name.trim() || functionName,
          function_name: functionName,
          version: version ? Number(version) : undefined,
          runtime: target?.execution.environment.profile,
          environment: target?.execution.environment_name,
          events,
          statuses: statuses.filter((status) => statusesFor(events).includes(status)),
          runbooks: selectedRunbooks,
          tags: tags
            .split(',')
            .map((tag) => tag.trim())
            .filter(Boolean),
          read_source_execution: sourceRead,
          enabled,
        },
        target,
      );
      onReview(data);
    },
  });
  return (
    <FramedCard title={target ? 'Review target changes' : 'Add a function webhook'}>
      <form
        className={section}
        onSubmit={(event) => {
          event.preventDefault();
          prepare.mutate();
        }}
      >
        <Label htmlFor="function-webhook-name">Name</Label>
        <Input
          id="function-webhook-name"
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder={functionName || 'Webhook name'}
        />
        <Label htmlFor="function-webhook-picker">Project function</Label>
        <select
          className={nativeSelectClasses}
          id="function-webhook-picker"
          required
          value={functionName}
          onChange={(event) => {
            setFunctionName(event.target.value);
            setVersion('');
          }}
        >
          <option value="">Select a function</option>
          {library.data?.items.map(({ entry }) => (
            <option key={entry.name} value={entry.name}>
              {entry.name} · Version {entry.version.version}
            </option>
          ))}
        </select>
        {library.isError ? <p role="alert">{friendlyWebhookError(library.error)}</p> : null}
        {entry ? (
          <details>
            <summary>Contract and declared connections</summary>
            {entry.contract.connections.length ? (
              <ul className="text-sm">
                {entry.contract.connections.map((name) => {
                  const placement = authPlacement(
                    liveBindings?.[name]?.rules ?? target?.binding_rules[name],
                  );
                  return (
                    <li key={name}>
                      {name}
                      {placement ? ` · ${placement.label}` : ' · See placement in review'}
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="text-sm">No connections</p>
            )}
            <pre className={code}>{JSON.stringify(entry.contract, null, 2)}</pre>
          </details>
        ) : null}
        <Label htmlFor="function-webhook-version">Version</Label>
        <Input
          id="function-webhook-version"
          type="number"
          min={1}
          placeholder="Current version"
          value={version}
          onChange={(event) => setVersion(event.target.value)}
        />
        <fieldset className="grid gap-2 text-sm">
          <legend className="font-medium">Events</legend>
          {[
            ['execution.completed', 'Execution completed'],
            ['step.blocked', 'Step blocked'],
          ].map(([event, label]) => (
            <label key={event} className="flex gap-2">
              <input
                type="checkbox"
                checked={events.includes(event!)}
                onChange={(change) =>
                  setEvents(
                    change.target.checked
                      ? [...events, event!]
                      : events.filter((value) => value !== event),
                  )
                }
              />
              {label}
            </label>
          ))}
        </fieldset>
        <StatusFilter events={events} values={statuses} onChange={setStatuses} />
        <RunbookFilters
          runbooks={runbooks}
          selectedRunbooks={selectedRunbooks}
          setRunbooks={setRunbooks}
          tags={tags}
          setTags={setTags}
        />
        <label className="flex gap-2 text-sm">
          <input
            type="checkbox"
            checked={sourceRead}
            onChange={(event) => setSourceRead(event.target.checked)}
          />
          Read source execution details
        </label>
        <label className="flex gap-2 text-sm">
          <input
            type="checkbox"
            checked={enabled}
            onChange={(event) => setEnabled(event.target.checked)}
          />
          Enabled
        </label>
        {prepare.isError ? (
          <p role="alert" className="text-sm">
            {friendlyWebhookError(prepare.error)}
          </p>
        ) : null}
        <div className="flex gap-2">
          <Button type="submit" disabled={prepare.isPending || !events.length || !functionName}>
            Review target
          </Button>
          <Button type="button" variant="secondary" onClick={onCancel}>
            Cancel
          </Button>
        </div>
      </form>
    </FramedCard>
  );
}

function ReceiptPanel({ p, invocation }: { p: string; invocation: string }) {
  const key = ['projects', p, 'function-invocations', invocation, 'receipt'];
  const client = useQueryClient();
  const [reason, setReason] = useState('');
  const [provider, setProvider] = useState('');
  const receipt = useQuery({
    queryKey: key,
    retry: false,
    queryFn: async () => {
      try {
        const { data } = await api.GET(
          '/v1/projects/{p}/function-invocations/{invocation}/receipt',
          { params: { path: { p, invocation } } },
        );
        return data ?? null;
      } catch (error) {
        if (error instanceof ApiError && (error.status === 404 || error.status === 403))
          return null;
        throw error;
      }
    },
  });
  const resolve = useMutation({
    mutationFn: async ({ action, current }: { action: string; current: InvocationReceiptView }) => {
      await api.POST('/v1/projects/{p}/function-invocations/{invocation}/receipt/resolve', {
        params: {
          path: { p, invocation },
          header: { 'If-Match': current.etag, 'Idempotency-Key': crypto.randomUUID() },
        },
        body: { action, reason, provider_ref: action === 'applied' ? provider : undefined },
      });
    },
    onSuccess: () => client.invalidateQueries({ queryKey: key }),
  });
  if (receipt.isError) return <p role="alert">{friendlyWebhookError(receipt.error)}</p>;
  const current = receipt.data;
  if (!current) return null;
  return (
    <div className="grid gap-2 text-sm">
      <h3 className="font-medium">Operation receipt</h3>
      <p>{current.state.replaceAll('_', ' ')}</p>
      {current.provider_ref ? <p>Provider reference {current.provider_ref}</p> : null}
      {current.state === 'outcome_unknown' ? (
        <div className="grid gap-2">
          <Label htmlFor="receipt-evidence">Resolution evidence</Label>
          <Input
            id="receipt-evidence"
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            required
          />
          <Label htmlFor="receipt-provider">Provider reference for an applied operation</Label>
          <Input
            id="receipt-provider"
            value={provider}
            onChange={(event) => setProvider(event.target.value)}
          />
          <div className="flex gap-2">
            <Button
              disabled={resolve.isPending || !reason.trim() || !provider.trim()}
              onClick={() => resolve.mutate({ action: 'applied', current })}
            >
              Mark applied
            </Button>
            <Button
              variant="secondary"
              disabled={resolve.isPending || !reason.trim()}
              onClick={() => resolve.mutate({ action: 'no_effect_verified', current })}
            >
              Mark no effect verified
            </Button>
          </div>
          {resolve.isError ? <p role="alert">{friendlyWebhookError(resolve.error)}</p> : null}
        </div>
      ) : null}
    </div>
  );
}

function InvocationPanel({
  p,
  project,
  invocation,
  onClose,
}: {
  p: string;
  project: string;
  invocation: string;
  onClose: () => void;
}) {
  const query = useQuery({
    queryKey: ['projects', p, 'function-invocations', invocation],
    queryFn: async () =>
      (
        await api.GET('/v1/projects/{p}/function-invocations/{invocation}', {
          params: { path: { p, invocation } },
        })
      ).data,
  });
  const item = query.data;
  return (
    <FramedCard
      title="Function invocation"
      bodyClassName={section}
      action={
        <Button variant="secondary" onClick={onClose}>
          Close
        </Button>
      }
    >
      {query.isError ? <p role="alert">{friendlyWebhookError(query.error)}</p> : null}
      {query.isLoading ? <p>Loading invocation…</p> : null}
      {item ? (
        <div className="grid gap-2 text-sm">
          <p>
            {item.function_name} · Version {item.version.version} ·{' '}
            <InvocationStatus state={item.status} />
          </p>
          <p>
            {item.delivery.event_type} · {item.delivery.event_id}
          </p>
          {item.delivery.execution_id ? (
            <Link to="/x/$exe" params={{ exe: item.delivery.execution_id }} className="underline">
              Source run
            </Link>
          ) : null}
          {item.delivery.failure ? <p>{functionFailureMessage(item.delivery.failure)}</p> : null}
          {item.compute.length ? (
            <p>
              Compute: $
              {item.compute.reduce((total, cost) => total + cost.compute_usd, 0).toFixed(4)}
            </p>
          ) : null}
          {item.delivery.attempts?.length ? (
            <ul className="grid gap-1">
              {item.delivery.attempts.map((attempt) => (
                <li key={attempt.number}>
                  Attempt {attempt.number} · {attempt.outcome} ·{' '}
                  {attempt.error ?? `${attempt.latency_ms} ms`}
                </li>
              ))}
            </ul>
          ) : null}
          {item.attempts.length ? (
            <details>
              <summary>Redacted logs and outputs</summary>
              <pre className={code}>{JSON.stringify(item.attempts, null, 2)}</pre>
            </details>
          ) : null}
          <ReceiptPanel p={p} invocation={invocation} />
          <Link
            to="/p/$project/functions/$function"
            params={{ project, function: item.function_name }}
            className="underline"
          >
            View function
          </Link>
        </div>
      ) : null}
    </FramedCard>
  );
}

export function FunctionWebhooks({
  p,
  project,
  runbooks,
  reviewId,
  subscriptionId,
  invocationId,
  functionName,
}: {
  p: string;
  project: string;
  runbooks: Runbook[];
  reviewId?: string;
  subscriptionId?: string;
  invocationId?: string;
  functionName?: string;
}) {
  const client = useQueryClient();
  const [selected, setSelected] = useState(subscriptionId ?? '');
  const [invocation, setInvocation] = useState(invocationId ?? '');
  const [review, setReview] = useState<Review | undefined>();
  const [editing, setEditing] = useState(false);
  const [creating, setCreating] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [history, setHistory] = useState(Boolean(functionName));
  const [status, setStatus] = useState<(typeof invocationStatuses)[number] | ''>('');
  const targets = useTargets(p, true);
  const target = targets.data?.find((row) => row.id === selected);
  const reviewQuery = useQuery({
    queryKey: ['projects', p, 'function-webhook-review', reviewId],
    enabled: Boolean(reviewId) && !dismissed,
    retry: false,
    queryFn: async () =>
      (
        await api.GET('/v1/projects/{p}/webhook-targets/function-review/{review}', {
          params: { path: { p, review: reviewId ?? '' } },
        })
      ).data,
  });
  const activeReview = review ?? reviewQuery.data;
  const deliveries = useInfiniteQuery({
    queryKey: [...targetsKey(p), selected, 'deliveries'],
    enabled: Boolean(target),
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) =>
      (
        await api.GET('/v1/projects/{p}/webhook-targets/{id}/deliveries', {
          params: { path: { p, id: selected }, query: { limit: 20, cursor: pageParam } },
        })
      ).data,
    getNextPageParam: (page) => page?.next_cursor ?? undefined,
  });
  const invocations = useInfiniteQuery({
    queryKey: ['projects', p, 'function-invocations', functionName, status],
    enabled: history,
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) =>
      (
        await api.GET('/v1/projects/{p}/function-invocations', {
          params: {
            path: { p },
            query: {
              limit: 20,
              function: functionName,
              status: status || undefined,
              cursor: pageParam,
            },
          },
        })
      ).data,
    getNextPageParam: (page) => page?.next_cursor ?? undefined,
  });
  const disable = useMutation({
    mutationFn: async (target: Target) =>
      api.PATCH('/v1/projects/{p}/webhook-targets/{id}', {
        params: {
          path: { p, id: target.id },
          header: { 'If-Match': `"webhook-${target.revision}"` },
        },
        body: { enabled: false },
      }),
    onSuccess: () => client.invalidateQueries({ queryKey: targetsKey(p) }),
  });
  const [confirmDelete, setConfirmDelete] = useState(false);
  const remove = useRemoveTarget(p, () => {
    setConfirmDelete(false);
    setSelected('');
  });
  const redeliver = useMutation({
    mutationFn: async ({ delivery, target }: { delivery: string; target: Target }) =>
      (
        await api.POST('/v1/projects/{p}/webhook-targets/{id}/deliveries/{d}/redeliver', {
          params: {
            path: { p, id: target.id, d: delivery },
            header: { 'If-Match': `"webhook-${target.revision}"` },
          },
        })
      ).data,
    onSuccess: (review) => setReview(review),
  });
  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap gap-2">
        <Button
          onClick={() => {
            setCreating(true);
            setEditing(false);
            setReview(undefined);
            setDismissed(true);
          }}
        >
          Add function webhook
        </Button>
        <Button variant="secondary" onClick={() => setHistory(!history)}>
          {history ? 'Hide invocation history' : 'Invocation history'}
        </Button>
      </div>
      {targets.isError ? <p role="alert">{friendlyWebhookError(targets.error)}</p> : null}
      {targets.isLoading ? <p>Loading function targets…</p> : null}
      {!targets.isLoading && !targets.data?.length ? (
        <p className="text-sm text-fg-muted">
          No events trigger a function yet. Functions that runbooks call as steps are not listed
          here. The Functions page shows which runbooks use them.
        </p>
      ) : null}
      {targets.data?.length ? (
        <FramedCard title="Function targets">
          <ul className="divide-y divide-border px-4">
            {targets.data.map((row) => (
              <li key={row.id}>
                <Button
                  variant="ghost"
                  aria-pressed={row.id === selected}
                  onClick={() => {
                    setSelected(row.id);
                    setEditing(false);
                    setCreating(false);
                    setConfirmDelete(false);
                    setInvocation('');
                  }}
                >
                  {row.name} · {row.enabled ? 'Enabled' : 'Disabled'}
                  {row.update_available ? ' · Update available' : ''}
                </Button>
              </li>
            ))}
          </ul>
        </FramedCard>
      ) : null}
      {reviewQuery.isError && !dismissed ? (
        <p role="alert">{friendlyWebhookError(reviewQuery.error)}</p>
      ) : null}
      {(!dismissed || review) && activeReview && (
        <FunctionReview
          key={activeReview.id}
          runbooks={runbooks}
          p={p}
          activeReview={activeReview}
          onClose={() => {
            setDismissed(true);
            setReview(undefined);
          }}
          onConfirmed={() => {
            setDismissed(true);
            setReview(undefined);
            setEditing(false);
            setCreating(false);
            if (activeReview.target.kind === 'function') setSelected(activeReview.target.id);
          }}
        />
      )}
      {(editing || creating) && !review ? (
        <TargetForm
          key={editing ? target?.id : 'new'}
          p={p}
          runbooks={runbooks}
          target={editing ? target : undefined}
          onReview={setReview}
          onCancel={() => {
            setCreating(false);
            setEditing(false);
          }}
        />
      ) : null}
      {target && !editing && !creating ? (
        <FramedCard bodyClassName={section} title={target.name}>
          <BindingSummary target={target} />
          {target.disabled_reason ? <p className="text-sm">{target.disabled_reason}</p> : null}
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" onClick={() => setEditing(true)}>
              {target.update_available ? 'Update available' : 'Edit target'}
            </Button>
            {target.enabled ? (
              <Button
                variant="secondary"
                disabled={disable.isPending}
                onClick={() => disable.mutate(target)}
              >
                Disable
              </Button>
            ) : (
              <Button variant="secondary" onClick={() => setEditing(true)}>
                Review to enable
              </Button>
            )}
            <Button variant="secondary" onClick={() => setConfirmDelete(!confirmDelete)}>
              Delete target
            </Button>
          </div>
          {confirmDelete ? (
            <div className="flex items-center gap-2 text-sm">
              <span>Delete this target? Invocation history and receipts are retained.</span>
              <Button
                variant="destructive"
                disabled={remove.isPending}
                onClick={() => remove.mutate(target)}
              >
                Confirm delete
              </Button>
            </div>
          ) : null}
          {disable.isError || remove.isError || redeliver.isError ? (
            <p role="alert">
              {friendlyWebhookError(disable.error ?? remove.error ?? redeliver.error)}
            </p>
          ) : null}
          <h3 className="font-medium">Deliveries</h3>
          {deliveries.isError ? <p role="alert">{friendlyWebhookError(deliveries.error)}</p> : null}
          {deliveries.data?.pages
            .flatMap((page) => page?.items ?? [])
            .map((delivery) => (
              <div key={delivery.id} className="flex flex-wrap items-center gap-2 text-sm">
                <span>
                  {delivery.event_type} <InvocationStatus state={delivery.state} />
                </span>
                {delivery.failure ? <span>{functionFailureMessage(delivery.failure)}</span> : null}
                {delivery.invocation_id ? (
                  <Link
                    to="/p/$project/webhooks"
                    params={{ project }}
                    search={{
                      webhook: target.id,
                      invocation: delivery.invocation_id,
                      target: 'function',
                    }}
                    className="underline"
                    onClick={() => setInvocation(delivery.invocation_id ?? '')}
                  >
                    View invocation
                  </Link>
                ) : null}
                {delivery.state !== 'pending' && target.enabled ? (
                  <Button
                    variant="secondary"
                    disabled={redeliver.isPending}
                    onClick={() => redeliver.mutate({ delivery: delivery.id, target })}
                  >
                    Review redelivery
                  </Button>
                ) : null}
              </div>
            ))}
          {deliveries.hasNextPage ? (
            <Button variant="secondary" onClick={() => void deliveries.fetchNextPage()}>
              Load more deliveries
            </Button>
          ) : null}
        </FramedCard>
      ) : null}
      {history ? (
        <FramedCard bodyClassName={section} title={'Invocation history'}>
          <Label htmlFor="invocation-status">Status</Label>
          <select
            className={nativeSelectClasses}
            id="invocation-status"
            value={status}
            onChange={(event) =>
              setStatus(invocationStatuses.find((value) => value === event.target.value) ?? '')
            }
          >
            <option value="">Any status</option>
            {invocationStatuses.map((value) => (
              <option key={value} value={value}>
                {value.replaceAll('_', ' ')}
              </option>
            ))}
          </select>
          {invocations.isError ? (
            <p role="alert">{friendlyWebhookError(invocations.error)}</p>
          ) : null}
          {invocations.data && (
            <Rows
              label="Invocations"
              framed
              columns={['Function', 'Status', 'Received']}
              rows={invocations.data.pages
                .flatMap((page) => page?.items ?? [])
                .map((row) => ({
                  id: row.id,
                  cells: [
                    <Link
                      to="/p/$project/webhooks"
                      params={{ project }}
                      search={{ invocation: row.id, target: 'function' }}
                      onClick={() => setInvocation(row.id)}
                      className="underline"
                    >
                      {row.function_name}
                    </Link>,
                    <InvocationStatus state={row.status} />,
                    new Date(row.delivery.created_at_ms).toLocaleString(),
                  ],
                }))}
            />
          )}
          {invocations.hasNextPage ? (
            <Button variant="secondary" onClick={() => void invocations.fetchNextPage()}>
              Load more invocations
            </Button>
          ) : null}
        </FramedCard>
      ) : null}
      {invocation ? (
        <InvocationPanel
          key={invocation}
          p={p}
          project={project}
          invocation={invocation}
          onClose={() => setInvocation('')}
        />
      ) : null}
    </div>
  );
}

export function FunctionWebhookUsage({
  p,
  project,
  name,
}: {
  p: string;
  project: string;
  name: string;
}) {
  const available = useFunctionWebhookCapability();
  const me = useMe();
  const enabled = available && (me.data?.credential.scopes?.includes('webhooks:manage') ?? false);
  const targets = useTargets(p, enabled);
  if (!enabled || targets.isError) return null;
  const items = targets.data?.filter((target) => target.function_name === name) ?? [];
  return (
    <FramedCard bodyClassName={section} title={'Webhook subscriptions'}>
      {items.length ? (
        <ul className="grid gap-1 text-sm">
          {items.map((target) => (
            <li key={target.id}>
              <Link
                to="/p/$project/webhooks"
                params={{ project }}
                search={{ webhook: target.id, target: 'function' }}
                className="underline"
              >
                {target.name} · Version {target.version.version} ·{' '}
                {target.enabled ? 'Enabled' : 'Disabled'}
              </Link>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-fg-muted">
          No events trigger this function. Runbooks that call it as a step are listed in Version
          history.
        </p>
      )}
      <Link
        to="/p/$project/webhooks"
        params={{ project }}
        search={{ function: name }}
        className="text-sm underline"
      >
        Invocation history
      </Link>
    </FramedCard>
  );
}
