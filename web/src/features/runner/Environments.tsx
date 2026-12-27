import { UsedBy } from './UsedBy';
import { RunnerSlot, RunnerDetailHeader, AllRunnersBadge } from './RunnerHeader';
import { useFormDraft, useUnsavedForms } from './useUnsavedForms';
import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useLocation } from '@tanstack/react-router';
import { RunnerLink, useRunnerNavigate, useRunnerRoot } from './roots';
import { ConsoleLinks } from './ClaudeConsole';
import { Box, Plus, RefreshCw } from 'lucide-react';
import { CREDENTIAL_ENV } from '../../../../runner/packages/shared/src/credential-source';
import { findSecretShapedValues } from '../../../../runner/packages/shared/src/secret-shape';
import { EmptyState } from '../../ui/layout';
import { Button } from '../../ui/primitives/button';
import { Input, fieldClasses } from '../../ui/primitives/input';
import { StatusPill } from '../../ui/status/StatusPill';
import {
  runnerError,
  runnerQueryOptions,
  runnerRequest,
  runnerVaultIdentity,
  useRunnerMutation,
  useRunnerQuery,
  type Items,
  type RunnerStatus,
} from './api';
import { saveCredentialSecrets, verifyCredentialReceipt } from './seal';
import type { Credential } from './Credentials';
import { Field, Rows, list } from './presentation';
import {
  BudgetFields,
  EgressFields,
  FieldError,
  FormSection,
  RunnerForm,
  ReviewChanges,
  ReviewBudgetChanges,
  increasedCaps,
  type CapChange,
  Problem,
  numberField,
  readBudgets,
  readEgress,
  readText,
  requiredText,
  selectClasses,
  textLink,
} from './runnerForms';
import {
  environmentCredentialId,
  isCredentialFile,
  type EnvironmentCredential,
} from '../../../../runner/packages/shared/src/credential-source';
import type { Environment, EnvironmentInput, ManagedAgentsEnvironmentState } from './resources';

const registryPattern =
  /^(?=.{3,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?(?::[1-9][0-9]{0,4})?$/;
const imagePattern =
  /^([^/]+)\/([a-z0-9]+(?:[._-]+[a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-]+[a-z0-9]+)*)*)(?::([A-Za-z0-9_][A-Za-z0-9_.-]{0,127})|@(sha256:[a-f0-9]{64}))?$/;
const variableName = new RegExp(CREDENTIAL_ENV.name_pattern);
const reservedNames = new Set<string>(CREDENTIAL_ENV.reserved_names);
const byteLength = (value: string) => new TextEncoder().encode(value).length;

export function readVariables(data: FormData, prefix: string): Record<string, string>;
export function readVariables(
  data: FormData,
  prefix: string,
  available: Set<string>,
): Record<string, EnvironmentCredential>;
export function readVariables(data: FormData, prefix: string, available?: Set<string>) {
  const paths = available ? data.getAll(prefix + ':file') : [];
  const modes = available ? data.getAll(prefix + ':mode') : [];
  const files = new Set<string>();
  const values = data.getAll(prefix + ':value').map(String);
  if (values.length > 64)
    throw new FieldError(prefix + ':name', 'Each variable list supports up to 64 entries.');
  const entries = data.getAll(prefix + ':name').map((raw, index) => {
    const name = String(raw).trim();
    if (!variableName.test(name) || name.length > CREDENTIAL_ENV.max_name_length)
      throw new FieldError(
        prefix + ':name',
        `Variable name in row ${index + 1} must match [A-Z_][A-Z0-9_]* and contain at most 128 characters.`,
        index,
      );
    if (
      reservedNames.has(name) ||
      CREDENTIAL_ENV.reserved_prefixes.some((prefix) => name.startsWith(prefix))
    )
      throw new FieldError(
        prefix + ':name',
        `Variable name ${name} is reserved by the sandbox.`,
        index,
      );
    const value = values[index] ?? '';
    if (!available && (byteLength(value) > 4096 || value.includes('\0')))
      throw new FieldError(
        prefix + ':value',
        `Value for ${name} must be at most 4,096 bytes and contain no null characters.`,
        index,
      );
    if (available && !available.has(value))
      throw new FieldError(
        prefix + ':value',
        `Credential for ${name} must use proxy delivery.`,
        index,
      );
    if (!available && findSecretShapedValues(value).length)
      throw new FieldError(
        prefix + ':value',
        `Value for ${name} looks like a secret. Use a credential placeholder.`,
        index,
      );
    const file = String(paths[index] ?? '').trim();
    if (!file) return [name, value] as const;
    const target = { credential_id: value, file, mode: modes[index] ?? '0400' };
    if (!isCredentialFile(target) || files.has(file))
      throw new FieldError(
        prefix + ':file',
        'Use a unique path directly under /run/secrets/.',
        index,
      );
    files.add(file);
    return [name, target] as const;
  });
  if (new Set(entries.map(([name]) => name)).size !== entries.length)
    throw new FieldError(prefix + ':name', 'Variable names must be unique.');
  const variables = Object.fromEntries(entries);
  if (byteLength(JSON.stringify(variables)) > 32768)
    throw new FieldError(prefix + ':name', 'The variable list must be at most 32 KiB.');
  return variables;
}

function VariableFields({
  initial = {},
  name,
  credentials,
}: {
  initial?: Record<string, EnvironmentCredential>;
  name: string;
  credentials?: Credential[];
}) {
  const [rows, setRows] = useState(() =>
    Object.entries(initial).map(([key, entry], index) => ({
      id: String(index),
      key,
      value: environmentCredentialId(entry),
      file: typeof entry === 'string' ? undefined : entry,
    })),
  );
  return (
    <div className="grid gap-2">
      {rows.map((row, index) => (
        <div
          key={row.id}
          className={
            credentials
              ? 'grid min-w-0 items-end gap-2 sm:grid-cols-2 xl:grid-cols-[repeat(4,minmax(0,1fr))_auto]'
              : 'grid min-w-0 items-end gap-2 sm:grid-cols-[repeat(2,minmax(0,1fr))_auto]'
          }
        >
          <div className="min-w-0">
            <Field label={`Variable name ${index + 1}`}>
              <Input name={name + ':name'} defaultValue={row.key} placeholder="EXAMPLE_VAR" />
            </Field>
          </div>
          <div className="min-w-0">
            {credentials ? (
              <Field label={`Credential ${index + 1}`}>
                <select className={selectClasses} name={name + ':value'} defaultValue={row.value}>
                  <option value="">Choose credential</option>
                  {row.value && !credentials.some((credential) => credential.id === row.value) && (
                    <option value={row.value}>Unavailable credential</option>
                  )}
                  {credentials.map((credential) => (
                    <option key={credential.id} value={credential.id}>
                      {credential.name}
                    </option>
                  ))}
                </select>
              </Field>
            ) : (
              <Field label={`Value ${index + 1}`}>
                <Input name={name + ':value'} defaultValue={row.value} />
              </Field>
            )}
          </div>
          {credentials && (
            <>
              <Field label={`Secret file path ${index + 1} (optional)`}>
                <Input
                  name={name + ':file'}
                  defaultValue={row.file?.file}
                  placeholder="/run/secrets/deploy_key"
                />
              </Field>
              <Field label={`Secret file mode ${index + 1}`}>
                <select
                  className={selectClasses}
                  name={name + ':mode'}
                  defaultValue={row.file?.mode ?? '0400'}
                >
                  <option value="0400">0400 (read-only)</option>
                  <option value="0600">0600 (read/write)</option>
                </select>
              </Field>
            </>
          )}
          <Button
            variant="secondary"
            type="button"
            aria-label={`Remove ${name === 'env' ? 'variable' : 'placeholder'} ${index + 1}`}
            onClick={() => setRows(rows.filter((item) => item.id !== row.id))}
          >
            Remove
          </Button>
        </div>
      ))}
      <Button
        type="button"
        variant="secondary"

        className="w-fit"
        onClick={() =>
          setRows([...rows, { id: crypto.randomUUID(), key: '', value: '', file: undefined }])
        }
      >
        <Plus aria-hidden /> {credentials ? 'Add placeholder' : 'Add variable'}
      </Button>
    </div>
  );
}

function RegistryEditor({ status, editable }: { status: RunnerStatus; editable: boolean }) {
  const registries = useRunnerQuery<Items<string>>(status, '/environment-registries');
  const mutation = useRunnerMutation(status);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [review, setReview] = useState<{ items: string[]; before: string[] }>();
  async function save(items: string[]) {
    try {
      await mutation.mutateAsync({
        path: '/environment-registries',
        method: 'PUT',
        body: { items },
      });
      setMessage('Registry list saved.');
    } catch (problem) {
      setError(runnerError(problem));
    } finally {
      setReview(undefined);
    }
  }
  const additions = review?.items.filter((host) => !review.before.includes(host)) ?? [];
  const removals = review?.before.filter((host) => !review.items.includes(host)) ?? [];
  return (
    <FormSection
      title="Allowed image registries"
      description="Custom images must come from a registry on this list."
    >
      {registries.error ? (
        <Problem>{runnerError(registries.error)}</Problem>
      ) : registries.data ? (
        editable ? (
          <RunnerForm
            className="grid gap-3"
            onSubmit={async (event) => {
              event.preventDefault();
              setError('');
              setMessage('');
              const items = list(
                readText(new FormData(event.currentTarget), 'registries').replaceAll('\n', ','),
              );
              if (
                items.some(
                  (item) =>
                    !registryPattern.test(item.toLowerCase()) ||
                    Number(item.split(':')[1] ?? 443) > 65535,
                )
              ) {
                throw new FieldError(
                  'registries',
                  'Registries must be exact hostnames with an optional port, without a protocol or path.',
                );
              }
              const next = [...new Set(items.map((item) => item.toLowerCase()))];
              const before = registries.data.items;
              if (next.some((host) => !before.includes(host))) setReview({ items: next, before });
              else await save(next);
            }}
          >
            {review && (
              <ReviewChanges
                title="Review registry access"
                description="This organization can use images from added registries. Image digest resolution and cluster approval still apply."
                confirm="Allow registry changes"
                close={() => setReview(undefined)}
                onConfirm={() => save(review.items)}
                pending={mutation.isPending}
              >
                <dl className="grid gap-2 text-sm">
                  <div>
                    <dt>Current hosts</dt>
                    <dd>{review.before.join(', ') || 'None'}</dd>
                  </div>
                  <div>
                    <dt>New hosts</dt>
                    <dd>{review.items.join(', ') || 'None'}</dd>
                  </div>
                </dl>
                <ul className="grid gap-1 text-sm">
                  {additions.map((host) => (
                    <li key={host}>Add {host}</li>
                  ))}
                  {removals.map((host) => (
                    <li key={host}>Remove {host}</li>
                  ))}
                </ul>
              </ReviewChanges>
            )}
            <Field label="Registry hostnames">
              <textarea
                name="registries"
                className={fieldClasses + ' min-h-20 py-2 font-mono'}
                defaultValue={registries.data.items.join('\n')}
                placeholder="registry.example.com"
              />
            </Field>
            <Button
              type="submit"
              variant="secondary"
              className="w-fit"
              disabled={mutation.isPending}
            >
              Save registries
            </Button>
            <Problem>{error}</Problem>
            {message && (
              <p role="status" className="text-sm text-success">
                {message}
              </p>
            )}
          </RunnerForm>
        ) : (
          <p className="text-sm text-fg-muted">
            {registries.data.items.join(', ') || 'No custom registries allowed.'}
          </p>
        )
      ) : null}
    </FormSection>
  );
}

export function Environments({
  status,
  editable,
  owner,
}: {
  status: RunnerStatus;
  editable: boolean;
  owner: boolean;
}) {
  const environments = useRunnerQuery<Items<Environment>>(status, '/environments');
  return (
    <div className="grid min-w-0 gap-4">
      {editable && (
        <RunnerSlot>
          <Button asChild>
            <RunnerLink to="/runner/environments/new">
              <Plus aria-hidden /> New environment
            </RunnerLink>
          </Button>
        </RunnerSlot>
      )}
      <Problem>{environments.error && runnerError(environments.error)}</Problem>
      {environments.data &&
        (environments.data.items.length ? (
          <Rows
            label="Environments"
            numericColumns={['Version']}
            stackOnMobile
            columns={['Environment', 'Image', 'Size', 'Version']}
            rows={environments.data.items.map((item) => ({
              id: item.id,
              cells: [
                <div>
                  <RunnerLink
                    className={textLink}
                    to={`/runner/environments/${encodeURIComponent(item.id)}`}
                  >
                    {item.name}
                  </RunnerLink>
                  {item.description && (
                    <p className="mt-1 text-xs text-fg-muted">{item.description}</p>
                  )}
                </div>,
                <div className="min-w-0 wrap-anywhere text-xs">
                  {item.image ? <code>{item.image}</code> : 'Installation default'}
                  {!item.image_approved && (
                    <div className="mt-1">
                      <StatusPill status="waiting" label="Not yet approved for this cluster" />
                    </div>
                  )}
                </div>,
                <span className="capitalize">{item.size}</span>,
                <span className="tabular-nums">v{item.version}</span>,
              ],
            }))}
          />
        ) : (
          <EmptyState
            icon={Box}
            title="No custom environments"
            description="Create an environment to give a group of agents the same image, tools and budget."
          />
        ))}
      <RegistryEditor status={status} editable={editable && owner} />
    </div>
  );
}

export function EnvironmentPage({
  status,
  editable,
  id,
  org,
}: {
  status: RunnerStatus;
  editable: boolean;
  id: string;
  org?: string;
}) {
  const { scoped } = useRunnerRoot();
  const hash = useLocation({ select: (location) => location.hash });
  const query = useQuery({
    ...runnerQueryOptions<Environment>(status, `/environments/${id}`, id !== 'new'),
    // While the coordinator creates the Anthropic environment, check again every 5 seconds.
    refetchInterval: (current) =>
      current.state.data?.managed_agents_environments?.some((item) => item.state === 'creating')
        ? 5_000
        : false,
  });
  const registries = useRunnerQuery<Items<string>>(status, '/environment-registries');
  const credentials = useRunnerQuery<Items<Credential>>(status, '/credentials', editable);
  useEffect(() => {
    if ((query.data || id === 'new') && hash.startsWith('environment-'))
      document.getElementById(hash)?.scrollIntoView?.();
  }, [hash, query.data, id]);
  if (query.error) return <Problem>{runnerError(query.error)}</Problem>;
  if (id !== 'new' && !query.data) return <p role="status">Loading environment…</p>;
  return (
    <div className="grid gap-4">
      {query.data && (
        <RunnerDetailHeader
          title={query.data.name}
          status={scoped && <AllRunnersBadge />}
          description={query.data.description}
          className="mb-1"
        />
      )}
      {query.data && (
        <AnthropicEnvironmentKeys
          status={status}
          editable={editable}
          org={org}
          environment={query.data}
        />
      )}
      <EnvironmentForm
        key={id}
        environment={query.data}
        status={status}
        editable={editable}
        registries={registries.data?.items}
        credentials={credentials.data?.items.filter(
          (item) => item.delivery.includes('proxy') && item.status !== 'revoked',
        )}
      />
    </div>
  );
}

/**
 * A self-hosted environment's Managed Agents environments, one per Claude API
 * provider its agents use. The coordinator creates each as soon as an agent of
 * an Anthropic group runs in this environment; the owner then generates a key
 * for that exact ID in the Claude Console and pastes it here. The key is sealed
 * for the vault (never sent in the environment body) and bound to the ID shown.
 */
function AnthropicEnvironmentKeys({
  status,
  editable,
  org,
  environment,
}: {
  status: RunnerStatus;
  editable: boolean;
  org?: string;
  environment: Environment;
}) {
  const providers = useRunnerQuery<
    Items<{ id: string; name?: string; type: string; project_id?: string | null }>
  >(status, '/providers');
  const anthropicGroups = status.groups.filter((group) => group.kind === 'anthropic');
  const states = environment.managed_agents_environments ?? [];
  if (!anthropicGroups.length || (environment.sandbox !== 'self_hosted' && !states.length))
    return null;
  const providerName = (id: string) =>
    providers.data?.items.find((provider) => provider.id === id)?.name ?? id;
  return (
    <FormSection
      title="Anthropic environment"
      description="Self-hosted sandboxes need an environment key from the Claude Console for each Anthropic environment."
    >
      {states.length ? (
        states.map((state) => (
          <div key={state.provider_id} className="grid gap-2">
            <EnvironmentKeyState
              status={status}
              environmentId={environment.id}
              state={state}
              provider={states.length > 1 ? providerName(state.provider_id) : undefined}
              editable={editable}
              sealKey={(key, queue) =>
                sealEnvironmentKey(status, org, environment, anthropicGroups, queue, key)
              }
            />
            {state.ma_environment_id && (
              <ConsoleLinks
                providers={(providers.data?.items ?? []).filter(
                  ({ id }) => id === state.provider_id,
                )}
              />
            )}
          </div>
        ))
      ) : (
        <p className="text-sm text-fg-muted">
          Runbook creates the Anthropic environment once an agent in an Anthropic runner group uses
          this environment with a Claude API provider.
        </p>
      )}
    </FormSection>
  );
}

/** Seals a pasted environment key as an `api-key` credential for the Anthropic groups; returns its ID. */
async function sealEnvironmentKey(
  status: RunnerStatus,
  org: string | undefined,
  environment: Environment,
  groups: { id: string }[],
  queue: string,
  key: string,
) {
  const install = status.install_id;
  if (!org || !install)
    throw new Error('Environment key could not be stored. Reload and try again.');
  const identityKey = await runnerVaultIdentity(org, install);
  const input = {
    // Unique per paste, so another admin can replace the key for the same environment ID.
    name: [
      `${[...environment.name].slice(0, 40).join('')} environment key for ${queue}`,
      `(${new Date().toISOString().slice(0, 19).replace('T', ' ')} UTC)`,
    ]
      .join(' ')
      .slice(0, 128),
    type: 'api-key',
    config: { hosts: ['api.anthropic.com'], header_name: 'x-api-key', header_format: '{}' },
    // Named groups only: a key shared with all groups is never released to an Anthropic group.
    groups: groups.map((group) => group.id),
    // Shared with no project, so no agent can use it as a proxy credential: the vault releases it
    // only to the sandbox worker, for the named groups and the exact environment ID it is bound to.
    sharing: { projects: 'none' as const },
    label: 'destructive',
  };
  const created = await runnerRequest<Credential>(install, '/credentials', 'POST', input);
  await verifyCredentialReceipt(created, input, org, install, identityKey);
  await saveCredentialSecrets(
    (path, method, body) => runnerRequest(install, path, method, body),
    org,
    {
      id: created.id,
      secret_meta: created.secret_meta,
      type: created.type,
      config: created.config,
      groups: created.groups,
    },
    { key: key.trim() },
    { installId: install, identityKey },
  );
  return created.id;
}

function EnvironmentKeyState({
  status,
  environmentId,
  state,
  provider,
  editable,
  sealKey,
}: {
  status: RunnerStatus;
  environmentId: string;
  state: ManagedAgentsEnvironmentState;
  provider?: string;
  editable: boolean;
  sealKey(key: string, queue: string): Promise<string>;
}) {
  const mutation = useRunnerMutation(status);
  const [replacing, setReplacing] = useState(false);
  const [value, setValue] = useState('');
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [saving, setSaving] = useState(false);
  const id = state.ma_environment_id;
  const label = provider ? <p className="text-xs font-medium text-fg-muted">{provider}</p> : null;
  if (state.state === 'creating' || !id)
    return (
      <div className="grid gap-1">
        {label}
        <p role="status" className="text-sm">
          Creating the Anthropic environment…
        </p>
      </div>
    );
  const prompting = state.state === 'needs_key' || replacing;
  return (
    <div className="grid gap-3">
      {label}
      {state.state === 'ready' && (
        <div className="flex flex-wrap items-center gap-2">
          <StatusPill status="succeeded" label="Ready" />
          <code className="text-xs break-all">{id}</code>
          {editable && !replacing && (
            <Button type="button" variant="secondary" onClick={() => setReplacing(true)}>
              Replace key
            </Button>
          )}
        </div>
      )}
      {state.state === 'needs_key' && state.key_problem && (
        <p role="alert" className="text-sm text-danger">
          The key bound to <code className="break-all">{id}</code>{' '}
          {state.key_problem === 'group'
            ? 'is not shared with the Anthropic runner group by name. Share it with that group under Credentials, or add a new key.'
            : 'is not active. Add a new key.'}
        </p>
      )}
      {prompting && (
        <p className="text-sm">
          Generate {state.state === 'ready' ? 'a new' : 'an'} environment key for{' '}
          <code className="break-all">{id}</code> in the Claude Console, then paste it here.
        </p>
      )}
      {prompting && !editable && (
        <p className="text-sm text-fg-muted">A runner administrator can add the key.</p>
      )}
      {prompting && editable && (
        <form
          className="grid gap-3"
          onSubmit={async (event) => {
            event.preventDefault();
            setError('');
            setMessage('');
            setSaving(true);
            try {
              const credentialId = await sealKey(value, id);
              await mutation.mutateAsync({
                path: `/environments/${environmentId}`,
                method: 'PATCH',
                body: {
                  environment_key_credential_id: credentialId,
                  environment_key_ma_environment_id: id,
                },
              });
              setValue('');
              setReplacing(false);
              setMessage('Environment key saved.');
            } catch (problem) {
              setError(runnerError(problem));
            } finally {
              setSaving(false);
            }
          }}
        >
          <Field label="Environment key">
            <Input
              type="password"
              autoComplete="new-password"
              value={value}
              onChange={(event) => setValue(event.target.value)}
              placeholder="Paste the environment key"
            />
          </Field>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" disabled={saving || !value.trim()}>
              Save key
            </Button>
            {replacing && (
              <Button
                type="button"
                variant="secondary"
                onClick={() => {
                  setReplacing(false);
                  setValue('');
                }}
              >
                Cancel
              </Button>
            )}
          </div>
        </form>
      )}
      <Problem>{error}</Problem>
      {message && (
        <p role="status" className="text-sm text-success">
          {message}
        </p>
      )}
    </div>
  );
}

function EnvironmentForm({
  status,
  editable,
  environment,
  registries,
  credentials,
}: {
  status: RunnerStatus;
  editable: boolean;
  environment?: Environment;
  registries?: string[];
  credentials?: Credential[];
}) {
  const navigate = useRunnerNavigate();
  const mutation = useRunnerMutation(status);
  const draft = useFormDraft(useUnsavedForms());
  const { root, scoped } = useRunnerRoot();
  // The sandbox choice is the Anthropic runner's: under its root with several
  // runners, otherwise whenever the install has one.
  const hasAnthropicGroup = scoped
    ? root?.kind === 'anthropic'
    : status.groups.some((group) => group.kind === 'anthropic');
  const [sandbox, setSandbox] = useState<'cloud' | 'self_hosted'>(environment?.sandbox ?? 'cloud');
  const [custom, setCustom] = useState(Boolean(environment?.image));
  const [overrideEgress, setOverrideEgress] = useState(environment?.egress != null);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [deleting, setDeleting] = useState(false);
  const path = environment ? `/environments/${environment.id}` : '/environments';

  const [review, setReview] = useState<{ body: EnvironmentInput; changes: CapChange[] }>();
  const [copied, setCopied] = useState(false);
  function readEnvironment(data: FormData) {
    const image = custom ? requiredText(data, 'image', 'Image reference', 512) : null;
    if (image && image !== environment?.image) {
      const registry = imagePattern.exec(image)?.[1];
      if (!registry)
        throw new FieldError(
          'image',
          'Image reference must use registry/repository with an optional tag or SHA-256 digest.',
        );
      if (!registries?.includes(registry))
        throw new FieldError('image', 'Image reference must use a registry in the allowed list.');
    }
    const env = readVariables(data, 'env');
    const credential_env = credentials
      ? readVariables(data, 'credential', new Set(credentials.map((item) => item.id)))
      : (environment?.credential_env ?? {});
    if (Object.keys(env).some((name) => Object.hasOwn(credential_env, name)))
      throw new FieldError(
        'credential:name',
        'Variable names must be unique across variables and credential placeholders.',
      );
    const setup = String(data.get('setup') ?? '');
    if (setup.includes('\0') || byteLength(setup) > 65536 || findSecretShapedValues(setup).length)
      throw new FieldError(
        'setup',
        'Setup script must be at most 64 KiB and contain no secrets or null characters.',
      );
    const description = readText(data, 'description');
    if (byteLength(description) > 2048)
      throw new FieldError('description', 'Description must be at most 2,048 bytes.');
    const name = requiredText(data, 'name', 'Environment name');
    if (
      byteLength(name) > 128 ||
      [...name].some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127)
    )
      throw new FieldError(
        'name',
        'Environment name must be at most 128 bytes and contain no control characters.',
      );
    const body: EnvironmentInput = {
      name,
      description,
      image,
      setup: setup || null,
      setup_timeout_s: numberField(data, 'setup-timeout', 'Setup timeout', {
        min: 1,
        max: 600,
        integer: true,
        required: true,
      })!,
      timeout_s: numberField(data, 'timeout', 'Sandbox timeout', {
        min: 1,
        max: 86400,
        integer: true,
        required: true,
      })!,
      size: readText(data, 'size') as EnvironmentInput['size'],
      env,
      credential_env,
      egress: overrideEgress ? readEgress(data) : null,
      budgets: readBudgets(data, '', undefined, name),
      // The environment key is bound to an exact Anthropic environment on this page's key panel,
      // not here. A key without one (from before queue binding) is cleared when moving to cloud.
      ...(hasAnthropicGroup ? { sandbox } : {}),
      ...(hasAnthropicGroup &&
      sandbox === 'cloud' &&
      environment?.environment_key_credential_id &&
      !environment.environment_key_ma_environment_id
        ? { environment_key_credential_id: null }
        : {}),
    };
    // Keep an unchanged reference pinned. Resolving a mutable tag is a separate action.
    if (environment && image === environment.image) delete body.image;
    return body;
  }

  async function save(body: EnvironmentInput) {
    setError('');
    try {
      const result = (await mutation.mutateAsync({
        path,
        method: environment ? 'PATCH' : 'POST',
        body,
      })) as Environment;
      draft.saved();
      if (!environment)
        await navigate(`/runner/environments/${encodeURIComponent(result.id)}`, {
          replace: true,
        });
      setMessage('Environment saved.');
    } catch (problem) {
      setError(runnerError(problem));
    } finally {
      setReview(undefined);
    }
  }

  return (
    <RunnerForm
      className="grid gap-4"
      onSubmit={async (event) => {
        event.preventDefault();
        setError('');
        setMessage('');
        const body = readEnvironment(new FormData(event.currentTarget));
        const changes = increasedCaps(
          environment?.name ?? body.name,
          environment?.budgets ?? {},
          body.budgets ?? {},
        );
        if (changes.length) setReview({ body, changes });
        else await save(body);
      }}
    >
      {review && (
        <ReviewBudgetChanges
          changes={review.changes}
          close={() => setReview(undefined)}
          onConfirm={() => save(review.body)}
          pending={mutation.isPending}
        />
      )}
      <nav
        aria-label="Environment sections"
        className="min-w-0 overflow-x-auto border-b border-border"
      >
        <ul className="flex flex-wrap items-center gap-x-4 text-sm font-medium">
          {['Image', 'Setup', 'Credentials', 'Budgets'].map((label) => (
            <li key={label}>
              <a
                href={'#environment-' + label.toLowerCase()}
                className="flex h-11 items-center text-fg-muted hover:text-accent sm:h-[34px]"
              >
                {label}
              </a>
            </li>
          ))}
        </ul>
      </nav>
      <fieldset
        {...draft.fields}
        disabled={!editable || mutation.isPending}
        className="grid min-w-0 gap-4"
      >
        <FormSection title="Environment details">
          <div className="grid items-end gap-3 sm:grid-cols-2">
            <Field label="Environment name">
              <Input name="name" defaultValue={environment?.name} />
            </Field>
            <Field label="Description">
              <Input name="description" defaultValue={environment?.description} />
            </Field>
          </div>
        </FormSection>
        {hasAnthropicGroup && (
          <FormSection
            title="Sandbox location"
            description="Where the Anthropic runner runs built-in tools for agents in this environment."
          >
            <Field label="Sandbox">
              <select
                className={selectClasses}
                name="sandbox"
                value={sandbox}
                onChange={(event) => setSandbox(event.target.value as 'cloud' | 'self_hosted')}
              >
                <option value="cloud">Anthropic cloud</option>
                <option value="self_hosted">Self-hosted (our cluster)</option>
              </select>
            </Field>
            {sandbox === 'self_hosted' && (
              <p className="text-xs text-fg-muted">
                Once an agent in an Anthropic runner group uses this environment, Runbook creates
                its Anthropic environment and shows its ID on this page, so you can add an
                environment key.
              </p>
            )}
          </FormSection>
        )}
        <FormSection
          id="environment-image"
          title="Sandbox image"
          description="Agents use the saved image digest. Updating a tag creates a new environment version."
        >
          <Field label="Image source">
            <select
              className={selectClasses}
              name="image-source"
              value={custom ? 'custom' : 'default'}
              onChange={(event) => setCustom(event.target.value === 'custom')}
            >
              <option value="default">Installation sandbox image</option>
              <option value="custom">Custom registry image</option>
            </select>
          </Field>
          {custom && (
            <>
              <Field label="Image reference">
                <Input
                  name="image"
                  defaultValue={environment?.image ?? ''}
                  placeholder={
                    registries?.[0]
                      ? registries[0] + '/image:tag'
                      : 'registry.example.com/image:tag'
                  }
                />
              </Field>
              <p className="text-xs text-fg-muted">
                {registries?.length
                  ? `Allowed registries include ${registries.join(', ')}.`
                  : 'No allowed registries.'}{' '}
                <RunnerLink to="/runner/environments" className={textLink}>
                  Registry settings
                </RunnerLink>
              </p>
            </>
          )}
          {environment?.image_digest && (
            <div className="grid gap-2 rounded-md border border-border bg-bg p-3">
              <span className="text-xs font-medium text-fg-muted">Pinned digest</span>
              <code className="text-xs break-all">{environment.image_digest}</code>
              {!environment.image_approved && (
                <div>
                  <StatusPill status="waiting" label="Not yet approved for this cluster" />
                  <p className="my-2 text-xs text-fg-muted">
                    Ask your cluster operator to approve this digest.
                  </p>
                  <Button
                    type="button"
                    variant="secondary"

                    onClick={async () => {
                      try {
                        await navigator.clipboard.writeText(environment.image_digest!);
                        setCopied(true);
                      } catch {
                        setError('Select the pinned digest to copy it manually.');
                      }
                    }}
                  >
                    Copy digest for cluster operator
                  </Button>
                  {copied && (
                    <span role="status" className="ml-2 text-xs">
                      Copied
                    </span>
                  )}
                </div>
              )}
              {editable && (
                <Button
                  className="w-fit"
                  variant="secondary"
                  type="button"
                  onClick={async () => {
                    setError('');
                    try {
                      await mutation.mutateAsync({
                        path: path + '/resolve-digest',
                        method: 'POST',
                      });
                    } catch (problem) {
                      setError(runnerError(problem));
                    }
                  }}
                >
                  <RefreshCw aria-hidden /> Update to latest
                </Button>
              )}
            </div>
          )}
        </FormSection>
        <FormSection
          id="environment-setup"
          title="Sandbox setup"
          description="The script runs as the sandbox user before the first agent command."
        >
          <Field label="Setup script">
            <textarea
              name="setup"
              className={fieldClasses + ' min-h-36 py-2 font-mono'}
              spellCheck={false}
              defaultValue={environment?.setup ?? ''}
              placeholder="#!/bin/sh"
            />
          </Field>
          <Field label="Setup timeout (seconds)">
            <Input
              inputMode="numeric"
              name="setup-timeout"
              defaultValue={environment?.setup_timeout_s ?? 120}
            />
          </Field>
        </FormSection>
        <FormSection
          title="Environment variables"
          description="Use variables for non-secret configuration."
        >
          <VariableFields name="env" initial={environment?.env} />
        </FormSection>
        <FormSection
          id="environment-credentials"
          title="Sandbox credentials"
          description="Map credentials to sandbox variables or secret files. A secret file requires a project admin to enable real-value delivery on the agent."
        >
          <p className="text-xs text-fg-muted">
            For example, map <code>GH_TOKEN</code> to a GitHub credential bound to{' '}
            <code>api.github.com</code> before running <code>gh repo view</code>. For a secret
            credential, the gateway replaces the placeholder wherever it appears in a request to the
            secret&apos;s hosts, and blocks requests that carry it anywhere else.
          </p>
          {credentials ? (
            <VariableFields
              name="credential"
              initial={environment?.credential_env}
              credentials={credentials}
            />
          ) : (
            <p className="text-sm text-fg-muted">
              {Object.keys(environment?.credential_env ?? {}).join(', ') ||
                'No credential placeholders available.'}
            </p>
          )}
        </FormSection>
        <FormSection
          title="Agent defaults"
          description="Agents can narrow these sandbox limits and host permissions."
        >
          <div className="grid items-end gap-3 sm:grid-cols-2">
            <Field label="Sandbox size">
              <select
                name="size"
                className={selectClasses}
                defaultValue={environment?.size ?? 'small'}
              >
                <option value="small">Small</option>
                <option value="medium">Medium</option>
                <option value="large">Large</option>
              </select>
            </Field>
            <Field label="Sandbox timeout (seconds)">
              <Input
                inputMode="numeric"
                name="timeout"
                defaultValue={environment?.timeout_s ?? 600}
              />
            </Field>
          </div>
          <label className="flex gap-2 text-sm">
            <input
              type="checkbox"
              name="explicit-egress"
              checked={overrideEgress}
              onChange={(event) => setOverrideEgress(event.target.checked)}
              className="accent-accent"
            />{' '}
            Set an explicit host allow-list
          </label>
          {overrideEgress && <EgressFields initial={environment?.egress ?? []} />}
        </FormSection>
        <FormSection
          id="environment-budgets"
          title="Environment budgets"
          description="Blank caps inherit the applicable limits from other scopes."
        >
          <BudgetFields initial={environment?.budgets} />
        </FormSection>
      </fieldset>
      {editable && environment && !environment.is_default && (
        <FormSection title="Remove environment">
          {deleting && <UsedBy status={status} path={path} />}
          <div className="flex flex-wrap gap-2">
            <Button
              disabled={mutation.isPending}
              type="button"
              variant={deleting ? 'destructive' : 'secondary'}
              onClick={async () => {
                if (!deleting) {
                  setDeleting(true);
                  return;
                }
                setError('');
                try {
                  await mutation.mutateAsync({ path, method: 'DELETE' });
                  draft.saved();
                  await navigate('/runner/environments');
                } catch (problem) {
                  setError(runnerError(problem));
                }
              }}
            >
              {deleting ? 'Confirm delete' : 'Delete environment'}
            </Button>
            {deleting && (
              <Button type="button" variant="secondary" onClick={() => setDeleting(false)}>
                Cancel
              </Button>
            )}
          </div>
        </FormSection>
      )}
      {editable && (
        <div className="sticky bottom-0 z-10 flex w-full justify-end border-t border-border bg-canvas py-3">
          <Button type="submit" disabled={mutation.isPending}>
            {environment ? 'Save environment' : 'Create environment'}
          </Button>
        </div>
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
