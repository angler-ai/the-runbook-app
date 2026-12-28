import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { pagerDutyConnection } from '../../../../runner/packages/shared/src/connection-presets';
import { ApiError } from '../../api/client';
import { FramedCard } from '../../ui/layout/FramedCard';
import { Button } from '../../ui/primitives/button';
import { nativeSelectClasses } from '../../ui/primitives/input';
import { functionApi, useFunctionAccess } from '../functions/api';
import template from '../functions/templates/run_failed_page.py?raw';
import { useRunnerQuery, useRunnerStatus } from '../runner/api';
import type { Credential } from '../runner/Credentials';
import { canonicalJson } from '../runner/destination-binding';
import {
  FunctionReview,
  RunbookFilters,
  prepareFunctionReview,
  runbookNames,
  useRemoveTarget,
  useTargets,
  type Runbook,
  type Target,
} from './FunctionWebhooks';
import { friendlyWebhookError } from './hooks';

const name = 'run_failed_page';
const severities = ['warning', 'error', 'critical', 'info'];
const preset = pagerDutyConnection();
const code =
  'max-h-72 overflow-auto rounded border border-border p-2 text-xs max-sm:whitespace-pre-wrap max-sm:wrap-anywhere';
const validName = /^[A-Za-z0-9_.-]{1,128}$/;

type Props = {
  p: string;
  project: string;
  runbooks: Runbook[];
  more?: () => void;
  supported: boolean;
};

function matches(target: Target) {
  return (
    target.function_name === name &&
    target.events.length === 1 &&
    target.events[0] === 'execution.completed' &&
    target.statuses.length === 1 &&
    target.statuses[0] === 'failed'
  );
}

function Installed({ p, target, runbooks }: { p: string; target: Target; runbooks: Runbook[] }) {
  const [removing, setRemoving] = useState(false);
  const remove = useRemoveTarget(p, () => setRemoving(false));
  return (
    <div className="grid justify-items-start gap-2">
      <p>
        {target.enabled ? 'On' : 'Disabled'} · {target.name} · {name} v{target.version.version}
      </p>
      <p>
        {Object.keys(target.execution.connections).join(', ')} ·{' '}
        {runbookNames(target.runbooks, runbooks) || 'All runbooks'} ·{' '}
        {target.tags.join(', ') || 'Any tag'}
      </p>
      {target.disabled_reason && <p>{target.disabled_reason}</p>}
      {removing ? (
        <>
          <p>Remove this webhook? The function stays in the library.</p>
          <div className="flex gap-2">
            <Button
              variant="destructive"
              disabled={remove.isPending}
              onClick={() => remove.mutate(target)}
            >
              Remove webhook
            </Button>
            <Button
              variant="secondary"
              disabled={remove.isPending}
              onClick={() => setRemoving(false)}
            >
              Cancel
            </Button>
          </div>
          {remove.isError && <p role="alert">{friendlyWebhookError(remove.error)}</p>}
        </>
      ) : (
        <Button variant="secondary" onClick={() => setRemoving(true)}>
          {target.enabled ? 'Turn off paging' : 'Remove disabled webhook'}
        </Button>
      )}
    </div>
  );
}

export function PageOnFailure(props: Props) {
  const targets = useTargets(props.p, props.supported);
  const installed = targets.data?.filter(matches) ?? [];
  return (
    <FramedCard
      title="Page on failed runs"
      className="my-3"
      bodyClassName="grid gap-3 p-4 text-sm wrap-anywhere"
    >
      {!props.supported ? (
        <EnableFunctions project={props.project} />
      ) : targets.isError ? (
        <p role="alert">{friendlyWebhookError(targets.error)}</p>
      ) : targets.isPending ? (
        <p>Checking webhooks…</p>
      ) : installed.length ? (
        installed.map((target) => (
          <Installed key={target.id} p={props.p} target={target} runbooks={props.runbooks} />
        ))
      ) : (
        <Prerequisites {...props} />
      )}
    </FramedCard>
  );
}

function EnableFunctions({ project }: { project: string }) {
  return (
    <p>
      <a className="underline" href={`/p/${encodeURIComponent(project)}/settings#function-policy`}>
        Enable Functions
      </a>{' '}
      with function webhook support to page through PagerDuty.
    </p>
  );
}

function connections(items: Credential[], p: string, group: string) {
  // Runner status omits bindings. Only offer the managed preset shared with this project and group.
  const eligible = items.filter(
    (c) =>
      c.status === 'active' &&
      c.storage === 'runbook' &&
      c.delivery.includes('proxy') &&
      (c.groups === 'all' || (Array.isArray(c.groups) && c.groups.includes(group))) &&
      (c.sharing.projects === 'all' ||
        (Array.isArray(c.sharing.projects) && c.sharing.projects.includes(p))),
  );
  return eligible.filter(
    (c) =>
      c.type === preset.type &&
      c.label === preset.label &&
      validName.test(c.name) &&
      eligible.filter((other) => other.name === c.name).length === 1 &&
      canonicalJson(c.config.hosts) === canonicalJson(preset.config.hosts) &&
      canonicalJson(c.config.auth_placement) === canonicalJson(preset.config.auth_placement) &&
      canonicalJson(c.config.request_policy) === canonicalJson(preset.config.request_policy),
  );
}

function Prerequisites(props: Props) {
  const { p, project } = props;
  const access = useFunctionAccess(p, true);
  const policy = access.policy.data?.policy;
  const registry = useRunnerStatus(policy?.enabled ? access.orgId : undefined);
  const group = policy?.group_id;
  const ready =
    group &&
    registry.data?.status === 'online' &&
    registry.data.runners.some(
      (r) =>
        r.group_id === group &&
        r.kind === 'native' &&
        r.status === 'ready' &&
        r.capacity > 0 &&
        r.functions?.protocol_version === 1 &&
        r.functions.invocation_protocol_version === 1,
    );
  const credentials = useRunnerQuery<{ items: Credential[] }>(
    registry.data,
    '/credentials',
    Boolean(ready),
  );
  const [editing, setEditing] = useState(false);

  if (!access.browser || !access.canPublish || !access.canWrite || !access.policy.isEnabled)
    return <p>Sign in as a project administrator with permission to save and publish functions.</p>;
  if (access.policy.isError || registry.isError || credentials.isError)
    return (
      <p role="alert">Could not check paging prerequisites. Check project and runner access.</p>
    );
  if (access.policy.isPending) return <p>Checking Functions…</p>;
  if (!policy?.enabled) return <EnableFunctions project={project} />;
  if (policy.writes_blocked)
    return <p>Function writes are blocked. Reconcile operation receipts before enabling paging.</p>;
  if (registry.isPending) return <p>Checking the native runner…</p>;
  if (!group || !ready)
    return (
      <p>
        <a
          className="underline"
          href={`/p/${encodeURIComponent(project)}/settings#function-policy`}
        >
          Attach a ready native runner
        </a>{' '}
        that supports function webhooks.
      </p>
    );
  if (credentials.isPending) return <p>Checking connections…</p>;
  const choices = connections(credentials.data.items, p, group);
  if (!choices.length)
    return (
      <p>
        <a className="underline" href={`/runner/${encodeURIComponent(group)}/connections/new`}>
          Add a PagerDuty connection
        </a>{' '}
        with a unique name using letters, numbers, periods, underscores or hyphens and share it with
        this project.
      </p>
    );
  return editing ? (
    <Setup {...props} choices={choices} cancel={() => setEditing(false)} />
  ) : (
    <div className="flex flex-wrap items-center gap-3">
      <p>
        Notify PagerDuty when a matching run fails. Repeated failures share one incident per
        runbook.
      </p>
      <Button variant="secondary" onClick={() => setEditing(true)}>
        Set up paging
      </Button>
    </div>
  );
}

async function head(p: string) {
  try {
    return await functionApi.get(p, name);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}

function Setup({
  p,
  runbooks,
  more,
  choices,
  cancel,
}: Props & { choices: Credential[]; cancel: () => void }) {
  const client = useQueryClient();
  const [connection, setConnection] = useState(choices[0]!.name);
  const [severity, setSeverity] = useState('warning');
  const [selected, setSelected] = useState<string[]>([]);
  const [tags, setTags] = useState('');
  const preview = useMutation({
    mutationFn: async () => {
      if (
        !validName.test(connection) ||
        !choices.some((c) => c.name === connection) ||
        !severities.includes(severity)
      )
        throw new Error('Choose an available connection and severity.');
      const source = template
        .replaceAll('"pagerduty-events"', JSON.stringify(connection))
        .replace('severity = "warning"', 'severity = ' + JSON.stringify(severity));
      const current = await head(p);
      return {
        source,
        current,
        key: crypto.randomUUID(),
        filters: {
          events: ['execution.completed'],
          statuses: ['failed'],
          read_source_execution: false,
          runbooks: selected,
          tags: tags
            .split(',')
            .map((tag) => tag.trim())
            .filter(Boolean),
        },
      };
    },
  });
  const install = useMutation({
    mutationFn: async (draft: NonNullable<typeof preview.data>) => {
      // A previous attempt may have saved the version before review preparation failed.
      const latest = await head(p);
      let version = latest?.version.entry.version.version;
      if (latest?.version.source !== draft.source) {
        if (latest?.etag !== draft.current?.etag || (latest && !latest.etag))
          throw new Error('The function changed. Go back and review the latest version.');
        const saved = await functionApi.save(
          p,
          { name, path: 'functions/run_failed_page.py', source: draft.source },
          latest?.etag,
          draft.key,
        );
        version = saved.entry.version.version;
        void client.invalidateQueries({ queryKey: functionApi.key(p) });
      }
      if (!version) throw new Error('The saved function version is unavailable.');
      return prepareFunctionReview(p, {
        name: 'Page on failed runs',
        function_name: name,
        version,
        enabled: true,
        ...draft.filters,
      });
    },
  });

  if (install.data)
    return (
      <FunctionReview
        p={p}
        activeReview={install.data}
        runbooks={runbooks}
        onClose={() => install.reset()}
        onConfirmed={cancel}
      />
    );
  const draft = preview.data;
  if (draft) {
    const existing = draft.current?.version;
    const same = existing?.source === draft.source;
    return (
      <div className="grid gap-3">
        <p>
          {connection} · {severity} · execution.completed · failed · Source execution reads off
        </p>
        <p>
          Runbooks · {runbookNames(draft.filters.runbooks, runbooks) || 'All'}
          <br />
          Tags · {draft.filters.tags.join(', ') || 'Any'}
        </p>
        {existing && !same && (
          <>
            <p>
              The library already contains different code for {name} v
              {existing.entry.version.version}. Saving creates a new version. Existing pins stay
              unchanged.
            </p>
            <pre className={code} aria-label="Current function source">
              {existing.source}
            </pre>
          </>
        )}
        <p>
          {same ? 'Reuse the identical library version' : 'Proposed function'} · {name}
        </p>
        <pre className={code} aria-label="Proposed function source">
          {draft.source}
        </pre>
        <p>Saving the function leaves paging off until you confirm the webhook review.</p>
        {install.isError && <p role="alert">{friendlyWebhookError(install.error)}</p>}
        <div className="flex flex-wrap gap-2">
          <Button disabled={install.isPending} onClick={() => install.mutate(draft)}>
            {install.isError
              ? 'Retry setup'
              : same
                ? 'Review webhook'
                : existing
                  ? 'Confirm new version and review webhook'
                  : 'Save and review webhook'}
          </Button>
          <Button
            variant="secondary"
            disabled={install.isPending}
            onClick={() => {
              install.reset();
              preview.reset();
            }}
          >
            Back
          </Button>
        </div>
      </div>
    );
  }

  return (
    <form
      className="grid gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        preview.mutate();
      }}
    >
      <fieldset className="grid gap-3" disabled={preview.isPending}>
        <label className="grid max-w-md gap-1">
          PagerDuty connection
          <select
            className={nativeSelectClasses}
            value={connection}
            onChange={(e) => setConnection(e.target.value)}
          >
            {choices.map((c) => (
              <option key={c.id}>{c.name}</option>
            ))}
          </select>
        </label>
        <label className="grid max-w-md gap-1">
          Severity
          <select
            className={nativeSelectClasses}
            value={severity}
            onChange={(e) => setSeverity(e.target.value)}
          >
            {severities.map((s) => (
              <option key={s}>{s}</option>
            ))}
          </select>
        </label>
        <RunbookFilters
          runbooks={runbooks}
          selectedRunbooks={selected}
          setRunbooks={setSelected}
          tags={tags}
          setTags={setTags}
          more={more}
          tagLabel="Runbook tags"
        />
        {preview.isError && <p role="alert">{friendlyWebhookError(preview.error)}</p>}
        <div className="flex gap-2">
          <Button type="submit">Review setup</Button>
          <Button variant="secondary" type="button" onClick={cancel}>
            Cancel
          </Button>
        </div>
      </fieldset>
    </form>
  );
}
