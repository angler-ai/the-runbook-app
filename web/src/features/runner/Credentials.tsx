import { UsedBy } from './UsedBy';
import { RunnerSlot, RunnerDetailHeader } from './RunnerHeader';
import {
  CREDENTIAL_TYPES,
  type CredentialType,
} from '../../../../runner/packages/shared/src/credential-manifest';
import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useMe } from '../../api/hooks';
import { useMyProjectRole } from '../execution/hooks';
import { Plus } from 'lucide-react';
import { OAUTH_EXTRA_PARAMETERS } from '../../../../runner/packages/shared/src/oauth-binding';
import type { RequestPolicy } from '../../../../runner/packages/shared/src/request-policy';
import {
  MAX_GENERIC_SECRET_BYTES,
  type OAuthDiscoveryCandidate,
} from '../../../../runner/packages/shared/src/credential-source';
import { Button } from '../../ui/primitives/button';
import { Input } from '../../ui/primitives/input';
import { Textarea } from '../../ui/primitives/textarea';
import {
  runnerError,
  runnerErrorCode,
  runnerRequest,
  runnerVaultIdentity,
  useRunnerMutation,
  useRunnerQuery,
  type Items,
  type Row,
  type RunnerStatus,
} from './api';
import { OAuthCredentialActions, oauthReturn } from './OAuthCredentialActions';
import { canonicalJson, destinationBinding } from './destination-binding';
import { Field, list, panel, Rows } from './presentation';
import {
  FieldError,
  RunnerForm,
  SaveWarnings,
  ShareFields,
  readShare,
  requiredText,
  selectClasses,
  type SaveWarning,
} from './runnerForms';
import { formDestination, validateSecret } from './credentialForm';
import { AWS_KEY_FIELDS, AwsServicesField, readAwsKeys } from './AwsFields';
import { sharedWith, type Project, type Share } from './resources';
import { readVaultTarget, VaultStorageSummary, VaultTargetFields } from './VaultTarget';
import { StatusPill } from '../../ui/status/StatusPill';
import { saveCredentialSecrets, verifyCredentialReceipt, type CredentialBinding } from './seal';
import {
  bindsToGroup,
  credentialReaches,
  placement,
  SharedWith,
  UnusedBadge,
  useRunnerRoot,
  useProjectTableScope,
} from './roots';
import {
  environmentVariableType,
  CLEANUP_PENDING,
  inAnthropicVault,
  vaultHostsProblem,
  vaultStorable,
  type VaultFields,
} from './vault-storage';

export interface Credential extends CredentialBinding, VaultFields {
  name: string;
  creation_receipt?: string;
  status: string;
  delivery: string[];
  label: string;
  label_initialized?: boolean;
  sharing: Share;
  oauth_status?: {
    purge_until?: string;
    reconnect_reason?: string;
    refresh_failure_since?: string;
    pending_account?: string | null;
    account_confirmation_signature?: string;
    account_confirmation_expires_at_ms?: number;
    account_confirmation?: string;
    account_changed?: boolean;
    connected_account?: string;
    granted_scopes?: string[];
    grant_expires_at?: string;
    access_expires_at?: string;
    expiry_warning?: boolean;
    access_only?: boolean;
    connect_result?: string;
    discovery_candidate?: OAuthDiscoveryCandidate;
  };
}

export function destination(credential: Credential) {
  const config = credential.config;
  return String(
    config.endpoint ?? config.url ?? (Array.isArray(config.hosts) ? config.hosts.join(', ') : '—'),
  );
}

function bindingPreview(input?: Parameters<typeof destinationBinding>[0]) {
  try {
    return input ? destinationBinding(input) : null;
  } catch {
    return null;
  }
}

const deliveryNames: Record<string, string> = {
  model: 'Model requests',
  mcp: 'MCP',
  proxy: 'Sandbox proxy',
  token: 'Token',
};

export function Credentials({
  status,
  org,
  editable,
  projectWrite = false,
  projects = [],
  selectedCredential,
  providerKey,
}: {
  status: RunnerStatus;
  org: string;
  editable: boolean;
  projectWrite?: boolean;
  projects?: Project[];
  selectedCredential?: string;
  providerKey?: { type: string; endpoint: string; onSaved(credential: Credential): void };
}) {
  const me = useMe();
  const data = useRunnerQuery<Items<Credential>>(status, '/credentials');
  const { root, roots, scoped, others, href } = useRunnerRoot();
  // Several runners: the credentials this runner's group can use (unused ones under the first).
  const placed = (row: Credential) =>
    placement((item) => credentialReaches(row.groups, item), root, roots);
  const { project: scopeProject, filter } = useProjectTableScope();
  const listed = (data.data?.items ?? []).filter(
    (row) => placed(row).shown && (!scopeProject || sharedWith(row.sharing, scopeProject.id)),
  );
  const client = useQueryClient();
  const mutation = useRunnerMutation(status);
  const [oauth] = useState(() => (providerKey ? undefined : oauthReturn()));
  const [selected, select] = useState<string | null>(
    providerKey ? 'new' : (selectedCredential ?? oauth?.id ?? null),
  );
  const [type, setType] = useState(providerKey ? 'model-provider' : '');
  const [sourceOverride, setSourceOverride] = useState<string>();
  const [registrationOverride, setRegistrationOverride] = useState<string>();
  const [groupsOverride, setGroupsOverride] = useState<boolean>();
  const [pending, setPending] = useState(false);
  const [preview, setPreview] = useState<Row | null>();
  const [message, setMessage] = useState(
    oauth?.result === 'connected'
      ? 'OAuth connection passed.'
      : oauth?.result === 'test-failed'
        ? 'OAuth connected. The MCP connection test failed.'
        : oauth?.result === 'failed'
          ? 'OAuth authorization did not complete.'
          : '',
  );
  const [error, setError] = useState('');
  const [confirm, setConfirm] = useState<'revoke' | 'delete'>();
  const [retryRevoke, setRetryRevoke] = useState(false);
  // Anthropic vault storage (design §6.6): chosen at create, under the Anthropic runner only.
  const [storageOverride, setStorageOverride] = useState<'runbook' | 'anthropic_vault'>();
  const [vaultProject, setVaultProject] = useState('');
  const [hostsOverride, setHostsOverride] = useState<string>();
  const [unrestrictedAck, setUnrestrictedAck] = useState(false);
  const credential = data.data?.items.find(({ id }) => id === selected);
  const { data: detail } = useRunnerQuery<{ warnings?: SaveWarning[] }>(
    status,
    `/credentials/${selected}`,
    credential?.delivery?.includes('proxy') ?? false,
  );
  const chosenType = credential?.type ?? type;
  const manifest = Object.hasOwn(CREDENTIAL_TYPES, chosenType)
    ? CREDENTIAL_TYPES[chosenType as CredentialType]
    : undefined;
  const anthropicRoot = root?.kind === 'anthropic';
  const storageChoice =
    !credential && !providerKey && anthropicRoot && vaultStorable(manifest?.type);
  const scopedCreate = projectWrite && !editable && anthropicRoot && !credential;
  const vaultStored =
    inAnthropicVault(credential) ||
    Boolean(storageChoice && (scopedCreate || storageOverride === 'anthropic_vault'));
  const vaultWritten = Boolean(credential?.anthropic_credential_id);
  const environmentVariable = vaultStored && environmentVariableType(manifest?.type);
  const project =
    credential && Array.isArray(credential.sharing.projects)
      ? credential.sharing.projects[0]
      : vaultProject;
  const projectRole = useMyProjectRole(vaultStored ? project : undefined, me.data?.user?.id);
  const savedHosts = Array.isArray(credential?.config.hosts)
    ? credential.config.hosts.join(', ')
    : '';
  const vaultSecret = vaultStored && manifest?.type === 'secret';
  const unrestricted = vaultSecret && !list(hostsOverride ?? savedHosts).length;
  const canEnableUnrestricted = Boolean(project && projectRole === 'admin');
  const canEditForm =
    editable ||
    scopedCreate ||
    (projectWrite && vaultSecret && !savedHosts && canEnableUnrestricted);
  async function revoke(id: string) {
    setError('');
    setMessage('');
    try {
      await mutation.mutateAsync({ method: 'POST', path: `/credentials/${id}/revoke` });
      setConfirm(undefined);
      setRetryRevoke(false);
      setMessage('Credential revoked.');
    } catch (problem) {
      setRetryRevoke(runnerErrorCode(problem) === CLEANUP_PENDING);
      setConfirm(undefined);
      setError(runnerError(problem));
    }
  }
  function readVaultStorage(fields: FormData) {
    const target = readVaultTarget(fields, projects);
    const secretName = String(fields.get('secret-name') ?? '').trim();
    if (environmentVariable && !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(secretName))
      throw new FieldError(
        'secret-name',
        'Use letters, digits and _, starting with a letter or _, such as RATES_KEY.',
      );
    return {
      project: target.project,
      storage: {
        storage: 'anthropic_vault' as const,
        provider_id: target.provider_id,
        vault_name: target.vault_name,
        ...(environmentVariable && {
          secret_name: secretName,
          inject_body: fields.get('inject-body') === 'on',
        }),
      },
    };
  }
  const source =
    sourceOverride ?? (credential?.config.secret_source ? 'gcp-secret-manager' : 'sealed');
  const registration =
    registrationOverride ?? String(credential?.config.registration_mode ?? 'dynamic');
  const allGroups = groupsOverride ?? (!credential || credential.groups === 'all');
  const sourceConfig = credential?.config.secret_source as
    { resource?: string; version?: string } | undefined;
  const busy = status.status !== 'online' || pending || mutation.isPending;
  const locked = !canEditForm || busy;
  const savedBinding = bindingPreview(credential);
  const displayedBinding = preview === undefined ? savedBinding : preview;
  const requestPolicy = savedBinding?.request_policy as RequestPolicy | undefined;
  const bodyAuth = credential?.config.auth_placement !== undefined;
  const oauthConfigured = credential?.type === 'mcp-oauth' && Boolean(credential.config.issuer);
  const secretFields =
    manifest?.type === 'mcp-oauth' &&
    (!oauthConfigured ||
      credential?.config.registration_mode !== 'pre-registered' ||
      credential.config.token_endpoint_auth_method === 'none')
      ? []
      : (manifest?.secretFields ?? []);
  // One sealed value, entered as two inputs.
  const secretInputs = manifest?.type === 'aws-keys' ? AWS_KEY_FIELDS : secretFields;
  const credentialFields =
    manifest?.configFields.filter(
      (field) =>
        !['request_policy', 'auth_placement'].includes(field.name) &&
        !(bodyAuth && ['header_name', 'header_format', 'test'].includes(field.name)) &&
        // Anthropic holds a vault credential: Runbook's Test request doesn't apply.
        !(vaultStored && field.name === 'test') &&
        (oauthConfigured
          ? ['scopes', 'extra_parameters'].includes(field.name)
          : registration !== 'dynamic' ||
            !['client_id', 'token_endpoint_auth_method'].includes(field.name)),
    ) ?? [];
  const secretEntry = canEditForm && credential?.status !== 'revoked';
  function choose(id: string | null) {
    setPreview(undefined);
    select(id);
    setType('');
    setSourceOverride(undefined);
    setRegistrationOverride(undefined);
    setGroupsOverride(undefined);
    setStorageOverride(undefined);
    setVaultProject('');
    setHostsOverride(undefined);
    setUnrestrictedAck(false);
    setRetryRevoke(false);
    setMessage('');
    setError('');
    setConfirm(undefined);
  }
  return (
    <div className="grid gap-4">
      {selectedCredential && (
        <RunnerDetailHeader title={credential?.name ?? 'Connection'} className="mb-1" />
      )}
      {(editable || (projectWrite && anthropicRoot)) && !selectedCredential && !providerKey && (
        <RunnerSlot>
          <Button disabled={busy} onClick={() => choose('new')}>
            <Plus aria-hidden /> Add credential
          </Button>
        </RunnerSlot>
      )}
      {!selectedCredential && !providerKey && (
        <Rows
          label="Credentials"
          table={{
            filterColumns: ['Type', 'Status'],
            loading: data.isPending,
            error: data.error ? runnerError(data.error) : undefined,
            onRetry: () => void data.refetch(),
          }}
          filters={filter}
          columns={['Name', 'Type', 'Destination', 'Delivery', 'Projects', 'Status', 'Fingerprint']}
          rows={listed.map((row) => ({
            id: row.id,
            values: [row.name],
            cells: [
              <div className="grid justify-items-start gap-1 md:min-w-36">
                <Button
                  variant="link"
                  size="inline"
                  disabled={pending}
                  className="max-w-full text-left whitespace-normal wrap-anywhere"
                  title={row.name}
                  onClick={() => choose(row.id)}
                >
                  {row.name}
                </Button>
                <SharedWith with={placed(row).shared} />
                <UnusedBadge unused={placed(row).unused} />
              </div>,
              CREDENTIAL_TYPES[row.type as keyof typeof CREDENTIAL_TYPES]?.title ?? row.type,
              <span
                className="block wrap-anywhere font-mono text-xs md:max-w-32 md:truncate xl:max-w-72"
                title={destination(row)}
              >
                {destination(row)}
              </span>,
              inAnthropicVault(row)
                ? 'Anthropic vault'
                : row.delivery.map((mode) => deliveryNames[mode] ?? mode).join(', '),
              Array.isArray(row.sharing.projects)
                ? projects
                    .filter((project) => (row.sharing.projects as string[]).includes(project.id))
                    .map((project) => project.title)
                    .join(', ') || 'Selected projects'
                : row.sharing.projects === 'all'
                  ? 'All projects'
                  : 'Private',
              <StatusPill
                status={row.status === 'active' ? 'succeeded' : 'waiting'}
                label={row.status.replaceAll('_', ' ')}
                className="capitalize"
              />,
              <span className="font-mono text-xs wrap-anywhere">
                {Object.values(row.secret_meta)
                  .map(({ fingerprint }) => fingerprint)
                  .filter(Boolean)
                  .join(', ') || '—'}
              </span>,
            ],
          }))}
        />
      )}
      {selectedCredential && data.data && !credential && (
        <p role="status" className="text-sm text-fg-muted">
          This host connection is unavailable.
        </p>
      )}
      {selected && (!selectedCredential || credential) && (
        <section className={panel}>
          <h2 className="mb-3 font-semibold">
            {selectedCredential ? 'Sign-in and endpoints' : (credential?.name ?? 'Add credential')}
          </h2>
          {selected === 'new' && !providerKey && (
            <Field label="Credential type">
              <select
                className={selectClasses}
                value={type}
                disabled={locked}
                onChange={(event) => {
                  setType(event.target.value);
                  setPreview(undefined);
                  setVaultProject('');
                  setHostsOverride(undefined);
                  setUnrestrictedAck(false);
                }}
              >
                <option value="">Choose a type</option>
                {Object.values(CREDENTIAL_TYPES)
                  .filter((item) => !scopedCreate || item.type === 'secret')
                  .map((item) => (
                    <option key={item.type} value={item.type}>
                      {item.title}
                    </option>
                  ))}
              </select>
            </Field>
          )}
          {manifest && (
            <RunnerForm
              key={selected + manifest.type}
              className="mt-3"
              noValidate
              onChange={(event) => {
                if (
                  (event.target instanceof HTMLInputElement ||
                    event.target instanceof HTMLTextAreaElement) &&
                  event.target.name.startsWith('secret:')
                )
                  return;
                const fields = new FormData(event.currentTarget);
                const nextProject = String(fields.get('vault-project') ?? '');
                const nextHosts = String(fields.get('hosts') ?? '');
                if (!credential && nextProject !== vaultProject) {
                  setVaultProject(nextProject);
                  setUnrestrictedAck(false);
                }
                if (event.target instanceof HTMLInputElement && event.target.name === 'hosts') {
                  setHostsOverride(nextHosts);
                  setUnrestrictedAck(false);
                }
                try {
                  setPreview(bindingPreview(formDestination(fields, manifest, credential?.config)));
                } catch {
                  setPreview(null);
                }
              }}
              onSubmit={async (event) => {
                event.preventDefault();
                if (locked) return;
                const form = event.currentTarget;
                const fields = new FormData(form);
                let saved = credential;
                setPending(true);
                setError('');
                setMessage('');
                try {
                  // Anthropic's own limits on an environment-variable credential's hosts, said plainly.
                  const hostsProblem = environmentVariable
                    ? vaultHostsProblem(list(String(fields.get('hosts') ?? '')))
                    : undefined;
                  if (hostsProblem) throw new FieldError('hosts', hostsProblem);
                  const enteredDestination = formDestination(fields, manifest, credential?.config);
                  const label = String(fields.get('label'));
                  const name = requiredText(fields, 'name', 'Credential name');
                  const vault = vaultStored && !credential ? readVaultStorage(fields) : undefined;
                  if (
                    unrestricted &&
                    (!canEnableUnrestricted || fields.get('unrestricted-ack') !== 'on')
                  ) {
                    throw new FieldError(
                      'unrestricted-ack',
                      'A project admin must acknowledge unrestricted networking.',
                    );
                  }
                  if (!editable && !unrestricted)
                    throw new FieldError(
                      'hosts',
                      'Only an organization admin can save a host-restricted credential.',
                    );
                  const input = {
                    name,
                    ...enteredDestination,
                    // A vault credential is shared with its vault's project, fixed once written.
                    sharing: vault
                      ? { projects: [vault.project] }
                      : vaultStored && credential
                        ? credential.sharing
                        : readShare(fields, 'sharing', credential?.sharing, projects),
                    ...((!credential ||
                      credential.label_initialized === false ||
                      label !== credential.label) && { label }),
                    ...(vault && vault.storage),
                    ...(unrestricted && { unrestricted_ack: true }),
                  };
                  const reference = enteredDestination.config.secret_source;
                  const bindingChanged = Boolean(
                    credential &&
                    canonicalJson(destinationBinding(credential)) !==
                      canonicalJson(destinationBinding(enteredDestination)),
                  );
                  const sourceChanged =
                    canonicalJson(reference ?? null) !==
                    canonicalJson(credential?.config.secret_source ?? null);
                  const values = Object.fromEntries(
                    secretFields.flatMap((field) => {
                      if (reference)
                        return bindingChanged ||
                          sourceChanged ||
                          credential?.status === 'needs_secret'
                          ? [[field.name, canonicalJson(reference)]]
                          : [];
                      if (manifest.type === 'aws-keys') {
                        const keys = readAwsKeys(fields, !credential);
                        return keys ? [[field.name, keys]] : [];
                      }
                      const value = String(fields.get(`secret:${field.name}`) ?? '');
                      if (value || !credential || sourceChanged)
                        validateSecret(
                          value,
                          field.label,
                          manifest.type === 'mcp-bearer',
                          `secret:${field.name}`,
                          manifest.type === 'secret' ? MAX_GENERIC_SECRET_BYTES : undefined,
                        );
                      return value ? [[field.name, value]] : [];
                    }),
                  );
                  const identityKey =
                    !credential || Object.keys(values).length
                      ? await runnerVaultIdentity(org, status.install_id!)
                      : undefined;
                  const updated = await runnerRequest<Credential>(
                    status.install_id!,
                    credential ? `/credentials/${credential.id}` : '/credentials',
                    credential ? 'PATCH' : 'POST',
                    input,
                  );
                  if (credential && updated.id !== credential.id) {
                    setError(
                      'The credential ID changed while saving. Reopen the credential and try again.',
                    );
                    return;
                  }
                  if (!credential) {
                    await verifyCredentialReceipt(
                      updated,
                      { ...input, label },
                      org,
                      status.install_id!,
                      identityKey!,
                    );
                  }
                  saved = updated;
                  await saveCredentialSecrets(
                    (path, method, body) => runnerRequest(status.install_id!, path, method, body),
                    org,
                    {
                      id: credential?.id ?? saved.id,
                      secret_meta: saved.secret_meta,
                      ...enteredDestination,
                    },
                    values,
                    {
                      installId: status.install_id!,
                      identityKey,
                    },
                  );
                  setMessage(
                    vaultStored && !Object.keys(values).length
                      ? 'Settings saved. No secret was sent to the Anthropic vault: to write it, enter it under Rotate and save.'
                      : 'Credential saved.',
                  );
                  providerKey?.onSaved(updated);
                } catch (error) {
                  if (error instanceof FieldError) throw error;
                  setError(runnerError(error));
                } finally {
                  for (const { name } of [...manifest.secretFields, ...AWS_KEY_FIELDS]) {
                    const input = form.elements.namedItem(`secret:${name}`);
                    if (input instanceof HTMLInputElement || input instanceof HTMLTextAreaElement)
                      input.value = '';
                  }
                  if (saved) select(saved.id);
                  await client.invalidateQueries({ queryKey: ['runner-proxy', status.install_id] });
                  setPending(false);
                }
              }}
            >
              <fieldset className="grid gap-3" disabled={locked || !secretEntry}>
                <p className="text-sm text-fg-muted">{manifest.description}</p>
                {requestPolicy && (
                  <div className="text-sm">
                    <h3 className="font-medium">HTTPS request policy (read-only)</h3>
                    <ul className="text-fg-muted">
                      {requestPolicy.routes.slice(0, 3).map(({ id, method, path }) => (
                        <li key={id}>
                          {method} {path}
                        </li>
                      ))}
                      {requestPolicy.routes.length > 3 && (
                        <li>{requestPolicy.routes.length - 3} more routes</li>
                      )}
                    </ul>
                  </div>
                )}
                <Field label="Name">
                  <Input name="name" required defaultValue={credential?.name} />
                </Field>
                {storageChoice && !scopedCreate && (
                  <Field label="Storage">
                    <select
                      className={selectClasses}
                      value={storageOverride ?? 'runbook'}
                      onChange={(event) => {
                        setStorageOverride(event.target.value as 'runbook' | 'anthropic_vault');
                        setVaultProject('');
                        setUnrestrictedAck(false);
                      }}
                    >
                      <option value="runbook">Runbook (our vault)</option>
                      <option value="anthropic_vault">Anthropic vault</option>
                    </select>
                  </Field>
                )}
                {storageChoice && vaultStored && (
                  <VaultTargetFields
                    status={status}
                    projects={projects}
                    projectScoped={scopedCreate}
                    canListProject={canEnableUnrestricted}
                  />
                )}
                {credential && vaultStored && (
                  <VaultStorageSummary credential={credential} projects={projects} />
                )}
                {environmentVariable && (
                  <>
                    <div className="grid gap-1">
                      <Field label="Environment variable name">
                        <Input
                          name="secret-name"
                          className="font-mono"
                          autoComplete="off"
                          readOnly={Boolean(credential)}
                          aria-describedby={credential ? 'secret-name-fixed' : undefined}
                          defaultValue={credential?.anthropic_secret_name ?? ''}
                        />
                      </Field>
                      <p id="secret-name-fixed" className="text-xs text-fg-muted">
                        {credential
                          ? 'Revoke and re-create to change.'
                          : 'The name agents see in the sandbox, such as RATES_KEY.'}
                      </p>
                    </div>
                    {!credential && (
                      <label className="flex gap-2 text-sm">
                        <input type="checkbox" name="inject-body" className="accent-accent" />
                        Also allow the value in request bodies (headers only by default)
                      </label>
                    )}
                    <p role="note" className="rounded-md border border-warn p-2 text-sm">
                      Doesn’t work in self-hosted sandboxes: only Anthropic’s cloud sandboxes can
                      use an environment-variable credential from a vault. MCP credentials work in
                      both.
                    </p>
                  </>
                )}
                {credentialFields.map((field) => {
                  if (field.name === 'extra_parameters') {
                    const values = credential?.config.extra_parameters as
                      Record<string, string> | undefined;
                    return (
                      <fieldset
                        key={field.name}
                        className="grid gap-2 rounded-md border border-border p-3 sm:grid-cols-3"
                      >
                        <legend className="px-1 text-sm font-medium">
                          Authorization parameters (optional)
                        </legend>
                        {OAUTH_EXTRA_PARAMETERS.map((name) => (
                          <Field
                            key={name}
                            label={
                              {
                                prompt: 'Prompt',
                                access_type: 'Access type',
                                login_hint: 'Login hint',
                              }[name]
                            }
                          >
                            <Input name={name} defaultValue={values?.[name]} />
                          </Field>
                        ))}
                      </fieldset>
                    );
                  }
                  if (field.name === 'test') {
                    const value = credential?.config.test as
                      { method?: string; path?: string } | undefined;
                    const optionalProbe = manifest.type === 'google-identity';
                    return (
                      <div className="grid gap-3 sm:grid-cols-2" key={field.name}>
                        <Field label="Test method">
                          <select
                            className={selectClasses}
                            name="test-method"
                            defaultValue={value?.method ?? 'GET'}
                          >
                            <option>GET</option>
                            <option>HEAD</option>
                          </select>
                        </Field>
                        <Field label="Test path">
                          <Input
                            name="test-path"
                            defaultValue={value?.path ?? (optionalProbe ? '' : '/')}
                          />
                        </Field>
                        {manifest.type === 'secret' && (
                          <p className="text-xs text-fg-muted sm:col-span-2">
                            A {'{}'} in the path is replaced by the value, for example
                            /v1/check?token={'{}'}. Without one, Test only checks that the host
                            answers.
                          </p>
                        )}
                      </div>
                    );
                  }
                  if (manifest.type === 'aws-keys' && field.name === 'services')
                    return (
                      <AwsServicesField key={field.name} initial={credential?.config.services} />
                    );
                  if (field.name === 'registration_mode')
                    return (
                      <Field key={field.name} label={field.label}>
                        <select
                          className={selectClasses}
                          name={field.name}
                          value={registration}
                          onChange={(event) => setRegistrationOverride(event.target.value)}
                        >
                          <option value="dynamic">Dynamic registration</option>
                          <option value="pre-registered">Use an existing OAuth app</option>
                        </select>
                      </Field>
                    );
                  if (providerKey && (field.name === 'provider' || field.name === 'endpoint')) {
                    const value =
                      field.name === 'provider' ? providerKey.type : providerKey.endpoint;
                    return (
                      <div key={field.name} className="text-sm break-all">
                        <span className="font-medium">{field.label} </span>
                        {value}
                        <input type="hidden" name={field.name} value={value} />
                      </div>
                    );
                  }
                  const value = credential?.config[field.name];
                  // Once written, Anthropic keys the credential by them (design §6.6).
                  const fixed =
                    vaultStored && vaultWritten && (field.name === 'url' || field.name === 'hosts');
                  const initial =
                    value == null
                      ? ''
                      : Array.isArray(value)
                        ? value.join(', ')
                        : typeof value === 'object'
                          ? JSON.stringify(value)
                          : String(value);
                  return (
                    <div key={field.name} className="grid gap-1">
                      <Field label={field.label}>
                        {field.options ? (
                          <select
                            className={selectClasses}
                            name={field.name}
                            required={field.required}
                            defaultValue={initial}
                          >
                            <option value="">Choose an option</option>
                            {field.options.map((option) => (
                              <option key={option}>{option}</option>
                            ))}
                          </select>
                        ) : (
                          <Input
                            name={field.name}
                            defaultValue={initial}
                            required={field.required}
                            readOnly={fixed}
                            aria-describedby={fixed ? `${field.name}-fixed` : undefined}
                            inputMode={field.kind === 'url' ? 'url' : undefined}
                          />
                        )}
                      </Field>
                      {fixed ? (
                        <p id={`${field.name}-fixed`} className="text-xs text-fg-muted">
                          Fixed once written to the Anthropic vault. Revoke and re-create to change.
                        </p>
                      ) : (
                        field.help && (
                          <p className="text-xs text-fg-muted">
                            {field.name === 'hosts' && manifest.type === 'secret' && vaultStored
                              ? 'List the hosts where Anthropic should substitute this secret.'
                              : field.help}
                          </p>
                        )
                      )}
                    </div>
                  );
                })}
                {unrestricted && (
                  <div className="grid gap-2 rounded-md border border-border p-3">
                    <p className="text-sm text-warn">
                      With Hosts empty, Anthropic substitutes the real value in requests to any host
                      the sandbox can reach. This exposes the value to the agent and lets it send
                      the value anywhere the sandbox can reach. List hosts to limit where it can go.
                    </p>
                    <label className="flex items-center gap-2 text-sm">
                      <input
                        type="checkbox"
                        name="unrestricted-ack"
                        required
                        checked={unrestrictedAck}
                        disabled={!canEnableUnrestricted}
                        onChange={(event) => setUnrestrictedAck(event.target.checked)}
                      />
                      I acknowledge that the agent can send this secret anywhere the sandbox can
                      reach.
                    </label>
                    {!canEnableUnrestricted && (
                      <p className="text-sm text-fg-muted">
                        Only an admin of the vault’s project can enable unrestricted networking.
                      </p>
                    )}
                  </div>
                )}
                {manifest.type === 'mcp-oauth' &&
                  !oauthConfigured &&
                  registration === 'dynamic' && (
                    <p className="text-xs text-fg-muted">
                      Client authentication is decided by registration for dynamic clients.
                    </p>
                  )}
                {bindsToGroup(root, scoped) && root && !credential ? (
                  // Created under a runner: bound to its group, other runners by choice.
                  <fieldset className="grid gap-2 rounded-md border border-border p-3">
                    <legend className="px-1 text-sm font-medium">Runner groups</legend>
                    <input type="hidden" name="groups" value={root.key} />
                    <p className="text-sm text-fg-muted">Used by {root.title}.</p>
                    {/* Only the Anthropic runner reaches a vault credential. */}
                    {!vaultStored &&
                      others.map((other) => (
                        <label className="flex gap-2 text-sm" key={other.key}>
                          <input
                            type="checkbox"
                            name="groups"
                            value={other.key}
                            className="accent-accent"
                          />
                          Also allow {other.title}
                        </label>
                      ))}
                  </fieldset>
                ) : (
                  <fieldset className="grid gap-2 rounded-md border border-border p-3">
                    <legend className="px-1 text-sm font-medium">Bound runner groups</legend>
                    <label className="flex gap-2 text-sm">
                      <input
                        type="checkbox"
                        name="all-groups"
                        checked={allGroups}
                        onChange={(event) => setGroupsOverride(event.target.checked)}
                        className="accent-accent"
                      />
                      All runner groups
                    </label>
                    {!allGroups &&
                      status.groups.map((group) => (
                        <label className="flex gap-2 text-sm" key={group.id}>
                          <input
                            type="checkbox"
                            name="groups"
                            value={group.id}
                            className="accent-accent"
                            defaultChecked={
                              Array.isArray(credential?.groups) &&
                              credential.groups.includes(group.id)
                            }
                          />
                          {roots.find(({ key }) => key === group.id)?.title ?? group.name}
                        </label>
                      ))}
                  </fieldset>
                )}
                {!vaultStored && <ShareFields initial={credential?.sharing} projects={projects} />}
                <Field label="Label">
                  <select
                    className={selectClasses}
                    name="label"
                    defaultValue={credential?.label ?? manifest.defaultLabel}
                  >
                    <option>read</option>
                    <option>write</option>
                    <option>destructive</option>
                  </select>
                </Field>
                {secretEntry && displayedBinding && (
                  <section aria-label="Bound destination" className="grid gap-1">
                    <h3 className="text-sm font-medium">Bound destination</h3>
                    <dl className="grid gap-2 rounded-md border border-border bg-bg p-3 text-sm">
                      {Object.entries(displayedBinding)
                        .filter(
                          ([key, value]) =>
                            value != null &&
                            value !== '' &&
                            ![
                              'groups',
                              'client_id',
                              'extra_parameters',
                              'iss_supported',
                              'request_policy',
                            ].includes(key),
                        )
                        .map(([key, value]) => (
                          <div className="min-w-0" key={key}>
                            <dt className="text-xs text-fg-muted capitalize">
                              {key.replaceAll('_', ' ')}
                            </dt>
                            <dd className="break-all">
                              {value != null && typeof value === 'object' && !Array.isArray(value)
                                ? Object.entries(value)
                                    .map(
                                      ([field, value]) =>
                                        `${field.replaceAll('_', ' ')} ${String(value)}`,
                                    )
                                    .join(' · ')
                                : Array.isArray(value)
                                  ? value.join(', ') || 'None'
                                  : String(value)}
                            </dd>
                          </div>
                        ))}
                    </dl>
                  </section>
                )}
                {secretEntry && manifest.secretSources && !vaultStored && (
                  <>
                    <Field label="Secret source">
                      <select
                        name="secret-source"
                        className={selectClasses}
                        value={source}
                        onChange={(event) => setSourceOverride(event.target.value)}
                      >
                        <option value="sealed">Enter a secret securely</option>
                        <option value="gcp-secret-manager">Stored in Google Secret Manager</option>
                      </select>
                    </Field>
                    {source === 'gcp-secret-manager' && (
                      <div className="grid gap-3 sm:grid-cols-2">
                        <Field label="Secret resource name">
                          <Input
                            name="secret-resource"
                            placeholder="projects/PROJECT/secrets/SECRET"
                            defaultValue={sourceConfig?.resource}
                          />
                        </Field>
                        <Field label="Secret version">
                          <Input
                            name="secret-version"
                            defaultValue={sourceConfig?.version ?? 'latest'}
                          />
                        </Field>
                        <p className="text-xs text-fg-muted sm:col-span-2">
                          The vault reads this version at release. “latest” picks up rotations in
                          Secret Manager. Your runner operator must allow this secret for this
                          destination and grant the vault access.
                        </p>
                      </div>
                    )}
                  </>
                )}
                {secretEntry &&
                  source !== 'gcp-secret-manager' &&
                  secretInputs.map((field) => (
                    <Field
                      key={field.name}
                      label={
                        credential
                          ? `${vaultStored ? 'Rotate' : 'Replace'} ${field.label.toLowerCase()} (optional)`
                          : field.label
                      }
                    >
                      {manifest.type === 'secret' ? (
                        <Textarea
                          name={`secret:${field.name}`}
                          autoComplete="off"
                          spellCheck={false}
                          rows={4}
                          required={!credential}
                        />
                      ) : (
                        <Input
                          type="password"
                          name={`secret:${field.name}`}
                          autoComplete="new-password"
                          required={!credential}
                        />
                      )}
                    </Field>
                  ))}
                {secretEntry && (
                  <Button
                    className="w-fit"
                    type="submit"
                    disabled={
                      (unrestricted && (!canEnableUnrestricted || !unrestrictedAck)) ||
                      (!editable && !unrestricted)
                    }
                  >
                    {pending ? 'Saving…' : 'Save credential'}
                  </Button>
                )}
              </fieldset>
            </RunnerForm>
          )}
          {credential?.type === 'mcp-oauth' && credential.status !== 'revoked' && (
            <OAuthCredentialActions
              key={credential.id}
              credential={credential}
              install={status.install_id!}
              org={org}
              disabled={locked}
              handoff={oauth?.id === credential.id ? oauth : undefined}
              notify={setMessage}
              errors={setError}
            />
          )}
          {credential && editable && (
            <div className="mt-4 flex flex-wrap items-center gap-2">
              {/* Anthropic holds a vault credential's secret: Runbook has nothing to test with. */}
              {!vaultStored && (
                <Button
                  variant="secondary"
                  disabled={
                    locked ||
                    credential.status !== 'active' ||
                    (credential.type === 'secret' &&
                      (!Array.isArray(credential.config.hosts) || !credential.config.hosts.length))
                  }
                  onClick={async () => {
                    setError('');
                    setMessage('');
                    try {
                      const result = (await mutation.mutateAsync({
                        method: 'POST',
                        path: `/credentials/${credential.id}/test`,
                      })) as { ok: boolean; error_class?: string };
                      setMessage(
                        result.ok
                          ? 'Connection passed.'
                          : `Connection failed (${result.error_class ?? 'unknown error'}).`,
                      );
                    } catch (error) {
                      setError(runnerError(error));
                    }
                  }}
                >
                  Test connection
                </Button>
              )}
              {credential.status !== 'revoked' &&
                (credential.type !== 'mcp-oauth' || vaultStored) && (
                  <Button
                    variant="secondary"
                    disabled={locked}
                    onClick={() => setConfirm('revoke')}
                  >
                    Revoke
                  </Button>
                )}
              <Button variant="secondary" disabled={locked} onClick={() => setConfirm('delete')}>
                Delete
              </Button>
            </div>
          )}
          {selectedCredential && (
            <a
              className="mt-3 inline-block text-sm text-accent underline"
              href={href('/runner/connections')}
            >
              All connections
            </a>
          )}
          {manifest && credential && !vaultStored && (
            <p className="mt-2 text-sm text-fg-muted">{manifest.test}</p>
          )}
          {credential && retryRevoke && credential.status !== 'revoked' && (
            <Button
              className="mt-3"
              variant="secondary"
              disabled={locked}
              onClick={() => void revoke(credential.id)}
            >
              Retry revoke
            </Button>
          )}
          {confirm && credential && (
            <div
              className="mt-3 grid justify-items-start gap-2"
              role="group"
              aria-label="Confirm credential action"
            >
              <UsedBy status={status} path={`/credentials/${credential.id}`} />
              <p className="text-sm">
                {confirm === 'delete'
                  ? 'Delete this credential and destroy its stored secret?'
                  : 'Revoke access to this credential?'}
              </p>
              <div className="flex gap-2">
                <Button
                  variant="destructive"
                  disabled={locked}
                  onClick={async () => {
                    if (confirm === 'revoke') return revoke(credential.id);
                    setError('');
                    try {
                      await mutation.mutateAsync({
                        method: 'DELETE',
                        path: `/credentials/${credential.id}`,
                      });
                      choose(null);
                      setConfirm(undefined);
                      setMessage('Credential deleted.');
                    } catch (error) {
                      // Deleting archives at Anthropic first: a pending cleanup is finished by a revoke.
                      setRetryRevoke(runnerErrorCode(error) === CLEANUP_PENDING);
                      setConfirm(undefined);
                      setError(runnerError(error));
                    }
                  }}
                >
                  Confirm {confirm}
                </Button>
                <Button variant="secondary" onClick={() => setConfirm(undefined)}>
                  Cancel
                </Button>
              </div>
            </div>
          )}
        </section>
      )}
      <SaveWarnings warnings={credential && detail?.warnings} />
      {message && <p role="status">{message}</p>}
      {error && (
        <p role="alert" className="text-danger">
          {error}
        </p>
      )}
    </div>
  );
}
