import { UsedBy } from './UsedBy';
import { RunnerSlot, RunnerDetailHeader } from './RunnerHeader';
import { DataTable } from '../../ui/lists/DataTable';
import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  ArrowRight,
  BookOpen,
  Building2,
  Cable,
  CircleCheck,
  GitBranch,
  ListTodo,
  Megaphone,
  Plus,
  ShieldCheck,
  type LucideIcon,
} from 'lucide-react';
import {
  pagerDutyConnection,
  type ConnectionPreset,
} from '../../../../runner/packages/shared/src/connection-presets';
import { EmptyState } from '../../ui/layout';
import { Button } from '../../ui/primitives/button';
import { Input } from '../../ui/primitives/input';
import { StatusPill } from '../../ui/status/StatusPill';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../ui/primitives/tabs';
import {
  runnerError,
  runnerRequest,
  runnerVaultIdentity,
  useRunnerMutation,
  useRunnerQuery,
  type Items,
  type RunnerStatus,
} from './api';
import { ConnectionTools } from './ConnectionTools';
import { Credentials, destination, type Credential } from './Credentials';
import { OAuthCredentialActions } from './OAuthCredentialActions';
import { Field, sentenceCase } from './presentation';
import {
  FieldError,
  FormSection,
  RunnerForm,
  Problem,
  ShareFields,
  endpoint,
  readShare,
  readText,
  requiredText,
  selectClasses,
  textLink,
} from './runnerForms';
import { canonicalJson } from './destination-binding';
import { readSource, validateSecret } from './credentialForm';
import { saveCredentialSecrets, verifyCredentialReceipt } from './seal';
import { inAnthropicVault } from './vault-storage';
import { readVaultTarget, VaultStorageSummary, VaultTargetFields } from './VaultTarget';
import { sharedWith, type Connection, type Project, type Share } from './resources';
import {
  connectionReaches,
  credentialReaches,
  placement,
  UnusedBadge,
  RunnerLink,
  SharedWith,
  bindsToGroup,
  useRunnerNavigate,
  useRunnerRoot,
  useProjectTableScope,
} from './roots';

/** `linked`: the server's credential is in a linked Console vault (Anthropic runner only). */
type Auth = 'oauth' | 'bearer' | 'none' | 'linked';
interface Preset {
  id: string;
  name: string;
  url: string;
  auth: Auth;
  detail: string;
  icon: LucideIcon;
  oauth?: ConnectionPreset['oauth'];
  defaultLabel?: ConnectionPreset['default_label'];
}

/** Generic public presets. An install adds its own (RUNNER_CONNECTION_PRESETS). */
const presets: Preset[] = [
  {
    id: 'notion',
    name: 'Notion',
    url: 'https://mcp.notion.com/mcp',
    auth: 'oauth',
    detail: 'Workspace pages and databases',
    icon: BookOpen,
    oauth: { extra_parameters: { prompt: 'consent' } },
  },
  {
    id: 'meta-ads',
    name: 'Meta Ads',
    url: 'https://mcp.facebook.com/ads',
    auth: 'bearer',
    detail: 'Ad accounts and campaign data',
    icon: Megaphone,
  },
  {
    id: 'github',
    name: 'GitHub',
    url: 'https://api.githubcopilot.com/mcp/readonly',
    auth: 'bearer',
    detail: 'Repositories, issues and pull requests',
    icon: GitBranch,
    defaultLabel: 'read',
  },
  {
    id: 'linear',
    name: 'Linear',
    url: 'https://mcp.linear.app/mcp/readonly',
    auth: 'bearer',
    detail: 'Issues and project tracking',
    icon: ListTodo,
    defaultLabel: 'read',
  },
  {
    id: 'pagerduty',
    name: 'PagerDuty',
    url: 'https://events.pagerduty.com/v2/enqueue',
    auth: 'none',
    detail: 'Trigger or resolve incidents from functions',
    icon: Megaphone,
  },
];
const customPreset: Preset = {
  id: 'custom',
  name: 'Custom',
  url: '',
  auth: 'none',
  detail: 'An MCP server you manage',
  icon: Cable,
};

/** The same server URL, ignoring a trailing slash and the host's case. */
function sameEndpoint(a: string, b: string) {
  const normal = (value: string) => {
    try {
      const url = new URL(value);
      return url.origin + url.pathname.replace(/\/+$/, '') + url.search;
    } catch {
      return value;
    }
  };
  return normal(a) === normal(b);
}

/** The public presets, then the install's own, then Custom. */
function presetChoices(install: readonly ConnectionPreset[] = []): Preset[] {
  return [
    ...presets,
    ...install.map((item, index): Preset => ({
      id: `install-${index}`,
      name: item.name,
      url: item.url,
      auth: item.auth,
      detail: item.description ?? 'Defined for this installation',
      icon: Building2,
      oauth: item.oauth,
      defaultLabel: item.default_label,
    })),
    customPreset,
  ];
}

const wizardKey = (credential: string) => `runner-connect:${credential}`;
function activeConnection(credential: string) {
  try {
    return sessionStorage.getItem(wizardKey(credential));
  } catch {
    return null;
  }
}
function rememberConnection(id: string, connection: string | null) {
  try {
    if (connection) sessionStorage.setItem(wizardKey(id), connection);
    else sessionStorage.removeItem(wizardKey(id));
  } catch {
    /* Storage may be disabled. Connection management remains available. */
  }
}

function ConnectionProgress({ step }: { step: number }) {
  const steps = ['System', 'Endpoints', 'Sign-in', 'Tools', 'Sharing'];
  return (
    <ol
      aria-label="Connection progress"
      className="grid grid-cols-5 gap-1 rounded-lg border border-border bg-surface p-2 sm:gap-2"
    >
      {steps.map((label, index) => (
        <li
          key={label}
          aria-current={step === index ? 'step' : undefined}
          className={`flex min-w-0 flex-col items-center gap-1.5 rounded-md px-1 py-2 text-center text-xs sm:flex-row sm:gap-2 sm:px-2 ${step === index ? 'bg-accent-subtle font-medium text-accent' : 'text-fg-muted'}`}
        >
          {index < step ? (
            <CircleCheck className="size-4 shrink-0 text-accent" aria-hidden />
          ) : (
            <span
              className={`grid size-5 shrink-0 place-items-center rounded-full border font-mono text-[10px] ${index === step ? 'border-accent' : 'border-border'}`}
              aria-hidden
            >
              {index + 1}
            </span>
          )}
          {label}
        </li>
      ))}
    </ol>
  );
}

function connectionStatus(credential: Credential | undefined, id?: string | null) {
  if (!credential) return id ? 'Credential unavailable' : 'No sign-in needed';
  if (credential.status === 'active')
    return credential.oauth_status?.connected_account
      ? `Connected as ${credential.oauth_status.connected_account}`
      : 'Connected';
  if (credential.status === 'reconnect_required') return 'Reconnect required';
  return sentenceCase(credential.status);
}

function ConnectionStatusPill({ credential, id }: { credential?: Credential; id?: string | null }) {
  return (
    <StatusPill
      status={!id ? 'skipped' : credential?.status === 'active' ? 'succeeded' : 'waiting'}
      label={credential?.status === 'active' ? 'Connected' : connectionStatus(credential, id)}
    />
  );
}

export function shareLabel(connection: { sharing: Share }, projects: Project[]) {
  const scope = connection.sharing.projects;
  return scope === 'all'
    ? 'All projects'
    : Array.isArray(scope) && scope.length
      ? projects
          .filter((project) => scope.includes(project.id))
          .map((project) => project.title)
          .join(', ') || 'Selected projects'
      : 'Private';
}

type Props = { status: RunnerStatus; org: string; editable: boolean; projects: Project[] };

export function Connections({ status, editable, projects }: Props) {
  const query = useRunnerQuery<Items<Connection>>(status, '/mcp-servers');
  const credentials = useRunnerQuery<Items<Credential>>(status, '/credentials');
  const { project, filter } = useProjectTableScope();
  const inProject = (item: { sharing: Share }) => !project || sharedWith(item.sharing, project.id);
  const { root, roots } = useRunnerRoot();
  // Several runners: the systems this runner's group can use, marked when shared
  // or unused (shown under the first runner).
  const placeHost = (item: Credential) =>
    placement((other) => credentialReaches(item.groups, other), root, roots);
  const placeConnection = (connection: Connection) =>
    placement(
      (other) => connectionReaches(connection, credentials.data?.items, other),
      root,
      roots,
    );
  const hosts =
    credentials.data?.items.filter(
      (item) =>
        (item.type === 'api-key' || item.type === 'secret') &&
        placeHost(item).shown &&
        inProject(item),
    ) ?? [];
  const connections = (query.data?.items ?? []).filter(
    (connection) => placeConnection(connection).shown && inProject(connection),
  );
  const action = (
    <Button asChild>
      <RunnerLink to="/runner/connections/new">
        <Plus aria-hidden /> Connect a system
      </RunnerLink>
    </Button>
  );
  return (
    <div className="grid gap-4">
      {query.error && (
        <Problem>
          Connections could not be loaded.{' '}
          <Button variant="link" onClick={() => void query.refetch()}>
            Retry connections
          </Button>
        </Problem>
      )}
      {credentials.isPending && (
        <p role="status" className="text-sm text-fg-muted">
          Loading host connections…
        </p>
      )}
      {credentials.error && (
        <Problem>
          Host connections could not be loaded.{' '}
          <Button variant="link" onClick={() => void credentials.refetch()}>
            Retry credentials
          </Button>
        </Problem>
      )}
      {editable && <RunnerSlot>{action}</RunnerSlot>}
      <DataTable
        label="Connections"
        filters={filter}
        filterColumns={['Sign-in']}
        loading={query.isPending}
        columns={['Name', 'Destination', 'Status', 'Sign-in', 'Access', 'Projects']}
        emptyState={
          <EmptyState
            icon={Cable}
            title="No connected systems"
            description="Share a connection with this project to use it here."
          />
        }
        rows={[
          ...connections.map((connection) => {
            const credential = credentials.data?.items.find(
              (item) => item.id === connection.credential_id,
            );
            const { shared, unused } = placeConnection(connection);
            return {
              id: connection.id,
              values: [
                connection.name,
                connection.url,
                connectionStatus(credential, connection.credential_id),
              ],
              cells: [
                <div className="grid min-w-28 justify-items-start gap-1 wrap-anywhere">
                  <RunnerLink
                    className={textLink}
                    to={`/runner/connections/${encodeURIComponent(connection.id)}`}
                  >
                    {connection.name}
                  </RunnerLink>
                  <SharedWith with={shared} />
                  <UnusedBadge unused={unused} />
                </div>,
                <span
                  className="block wrap-anywhere font-mono text-xs md:max-w-48 xl:max-w-72"
                  title={connection.url}
                >
                  {connection.url}
                </span>,
                <div className="grid justify-items-start gap-1">
                  <ConnectionStatusPill credential={credential} id={connection.credential_id} />
                  {credential?.oauth_status?.connected_account && (
                    <span>{connectionStatus(credential)}</span>
                  )}
                  {credential?.oauth_status?.grant_expires_at && (
                    <span className="text-xs text-fg-muted">
                      Expires{' '}
                      {new Date(credential.oauth_status.grant_expires_at).toLocaleDateString()}
                    </span>
                  )}
                  {connection.pinned_snapshot_id && (
                    <span className="text-xs text-fg-muted">
                      {connection.pinned_tool_count ?? 'Pinned'}{' '}
                      {connection.pinned_tool_count === 1 ? 'tool' : 'tools'}
                    </span>
                  )}
                </div>,
                credential?.type === 'mcp-oauth'
                  ? 'OAuth'
                  : credential?.type === 'api-key'
                    ? 'API key'
                    : connection.credential_id
                      ? 'Bearer token'
                      : connection.storage === 'anthropic_vault'
                        ? 'Linked Console vault'
                        : 'None',
                sentenceCase(credential?.label ?? 'Per tool'),
                shareLabel(connection, projects),
              ],
            };
          }),
          ...hosts.map((credential) => {
            const { shared, unused } = placeHost(credential);
            return {
              id: `host-${credential.id}`,
              values: [credential.name],
              cells: [
                <div className="grid min-w-28 justify-items-start gap-1 wrap-anywhere">
                  <RunnerLink
                    className={textLink}
                    to={`/runner/connections/host-${encodeURIComponent(credential.id)}`}
                  >
                    {credential.name}
                  </RunnerLink>
                  <SharedWith with={shared} />
                  <UnusedBadge unused={unused} />
                </div>,
                <span
                  className="block wrap-anywhere font-mono text-xs md:max-w-48 xl:max-w-72"
                  title={destination(credential)}
                >
                  {destination(credential)}
                </span>,
                <StatusPill
                  status={credential.status === 'active' ? 'succeeded' : 'waiting'}
                  label={connectionStatus(credential)}
                />,
                credential.type === 'secret' ? 'Secret' : 'API key',
                sentenceCase(credential.label),
                shareLabel(credential, projects),
              ],
            };
          }),
        ]}
      />
    </div>
  );
}

export function ConnectionPage({ id, tab, ...props }: Props & { id: string; tab?: string }) {
  const hostId = id.startsWith('host-') ? id.slice(5) : undefined;
  const query = useRunnerQuery<Connection>(
    props.status,
    `/mcp-servers/${id}`,
    id !== 'new' && !hostId,
  );
  const credential = useRunnerQuery<Credential>(
    props.status,
    `/credentials/${query.data?.credential_id ?? '-'}`,
    Boolean(query.data?.credential_id),
  );
  if (hostId) return <Credentials {...props} selectedCredential={hostId} />;
  if (id === 'new')
    return props.editable ? (
      <StartConnection {...props} />
    ) : (
      <Problem>You need runner administration access to connect a system.</Problem>
    );
  if (query.error) return <Problem>{runnerError(query.error)}</Problem>;
  if (!query.data) return <p role="status">Loading connection…</p>;
  return (
    <>
      {query.data.credential_id && credential.isPending && (
        <p role="status">Loading sign-in details…</p>
      )}
      {credential.error && (
        <Problem>
          Sign-in details could not be loaded.{' '}
          <Button variant="link" onClick={() => void credential.refetch()}>
            Retry sign-in details
          </Button>
        </Problem>
      )}
      <ConnectionDetail
        key={id}
        connection={query.data}
        credential={credential.data}
        tab={tab}
        {...props}
      />
    </>
  );
}

function StartConnection({ status, org, projects }: Props) {
  const installPresets = useRunnerQuery<Items<ConnectionPreset>>(status, '/presets');
  const { root, scoped, others } = useRunnerRoot();
  const choices = presetChoices(installPresets.data?.items).filter(
    (item) => item.id !== 'pagerduty' || root?.kind === 'native',
  );
  const [presetId, setPresetId] = useState(choices[0]!.id);
  const [auth, setAuth] = useState<Auth>('oauth');
  const [alsoAllow, setAlsoAllow] = useState<string[]>([]);
  // Anthropic vault storage (design §6.6): under the Anthropic runner only.
  const [storage, setStorage] = useState<'runbook' | 'anthropic_vault'>('runbook');
  const [registration, setRegistration] = useState('dynamic');
  const [confirmed, setConfirmed] = useState<{
    name: string;
    url: string;
    transport: Connection['transport'];
  }>();
  const [createdCredential, setCreatedCredential] = useState<Credential>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const navigate = useRunnerNavigate();
  const client = useQueryClient();
  const preset = choices.find(({ id }) => id === presetId) ?? choices[0]!;
  const signsIn = auth === 'oauth' || auth === 'bearer';

  async function createPagerDuty(data: FormData) {
    if (!root || root.kind !== 'native') return;
    const install = status.install_id!;
    const reference =
      data.get('secret-source') === 'gcp-secret-manager' ? readSource(data) : undefined;
    const key = reference ? canonicalJson(reference) : String(data.get('token') ?? '');
    if (!reference) validateSecret(key, 'Integration key', true);
    const binding = pagerDutyConnection();
    const input = {
      ...binding,
      name: requiredText(data, 'name', 'Connection name'),
      config: { ...binding.config, ...(reference && { secret_source: reference }) },
      groups: [root.key],
      sharing: readShare(data),
    };
    if (input.sharing.projects === 'none')
      throw new FieldError('sharing', 'Choose at least one project.');
    const identityKey = await runnerVaultIdentity(org, install);
    const credential = await runnerRequest<Credential>(install, '/credentials', 'POST', input);
    await verifyCredentialReceipt(credential, input, org, install, identityKey);
    try {
      await saveCredentialSecrets(
        (path, method, body) => runnerRequest(install, path, method, body),
        org,
        { ...credential, ...input },
        { key },
        { installId: install, identityKey },
      );
    } catch {
      setError('Connection created. Open it in Connections to finish saving the integration key.');
      return;
    } finally {
      await client.invalidateQueries({ queryKey: ['runner-proxy', install] });
    }
    await navigate(`/runner/connections/host-${encodeURIComponent(credential.id)}`, {
      replace: true,
    });
  }

  async function create(data: FormData) {
    const install = status.install_id!;
    const request = <T,>(path: string, method?: 'GET' | 'POST', body?: unknown) =>
      runnerRequest<T>(install, path, method, body);
    const credentials = String(data.get('token') ?? '');
    if (auth === 'bearer') validateSecret(credentials, 'Bearer token', true, 'token');
    const clientId =
      auth === 'oauth' && registration === 'pre-registered'
        ? requiredText(data, 'client', 'OAuth client ID', 1024)
        : undefined;
    const method = clientId ? readText(data, 'client-auth') : '';
    let credential = createdCredential;
    const vault =
      root?.kind === 'anthropic' && signsIn && storage === 'anthropic_vault'
        ? readVaultTarget(data, projects)
        : undefined;
    const presetOAuth =
      preset.url && sameEndpoint(preset.url, confirmed!.url) ? preset.oauth : undefined;
    if (signsIn) {
      const type = auth === 'oauth' ? 'mcp-oauth' : 'mcp-bearer';
      const config = {
        url: confirmed!.url,
        ...(type === 'mcp-oauth' && {
          registration_mode: registration,
          ...(clientId && { client_id: clientId, token_endpoint_auth_method: method || 'none' }),
          // A preset's OAuth settings belong to its server: not to a URL changed under Advanced.
          ...(presetOAuth?.scopes?.length && { scopes: presetOAuth.scopes }),
          ...(presetOAuth?.extra_parameters && {
            extra_parameters: presetOAuth.extra_parameters,
          }),
        }),
      };
      const input = {
        type,
        config,
        name: confirmed!.name,
        // Created under a runner: its group, plus the runners chosen here.
        groups: bindsToGroup(root, scoped)
          ? [
              root!.key,
              ...(vault ? [] : others)
                .filter(({ key }) => alsoAllow.includes(key))
                .map(({ key }) => key),
            ]
          : ('all' as const),
        // A vault credential is shared with exactly the project whose vault holds it.
        sharing: vault ? { projects: [vault.project] } : { projects: 'none' as const },
        label: readText(data, 'connection-label') || 'destructive',
        ...(vault && {
          storage: 'anthropic_vault' as const,
          provider_id: vault.provider_id,
          vault_name: vault.vault_name,
        }),
      };
      const identity = await runnerVaultIdentity(org, install);
      if (!credential) {
        credential = await request<Credential>('/credentials', 'POST', input);
        await verifyCredentialReceipt(credential, input, org, install, identity);
        setCreatedCredential(credential);
      }
      await saveCredentialSecrets(
        request,
        org,
        { ...credential, ...input },
        auth === 'bearer' ? { token: credentials } : {},
        { installId: install, identityKey: identity },
      );
    }
    const connection = await request<Connection>('/mcp-servers', 'POST', {
      ...confirmed,
      ...(credential && { credential_id: credential.id }),
      ...((inAnthropicVault(credential) || auth === 'linked') && { storage: 'anthropic_vault' }),
      sharing: { projects: 'none' },
    });
    if (credential) rememberConnection(credential.id, connection.id);
    await client.invalidateQueries({ queryKey: ['runner-proxy', install] });
    await navigate(`/runner/connections/${encodeURIComponent(connection.id)}`, {
      search: { tab: auth === 'oauth' ? 'connect' : 'tools' },
      replace: true,
    });
  }

  return (
    <RunnerForm
      className="grid gap-4"
      onSubmit={async (event) => {
        event.preventDefault();
        setError('');
        const form = event.currentTarget;
        const data = new FormData(form);
        if (busy) return;
        if (confirmed || preset.id === 'pagerduty') {
          setBusy(true);
          try {
            if (preset.id === 'pagerduty') await createPagerDuty(data);
            else await create(data);
          } catch (problem) {
            if (problem instanceof FieldError) throw problem;
            setError(runnerError(problem));
          } finally {
            setBusy(false);
            for (const key of ['token', 'client-secret']) {
              const input = form.elements.namedItem(key);
              if (input instanceof HTMLInputElement) input.value = '';
            }
          }
        } else {
          const name = requiredText(data, 'name', 'Connection name');
          const url = endpoint(readText(data, 'url'), 'MCP server URL', {
            query: auth === 'oauth',
          });
          setConfirmed({
            name,
            url,
            transport: readText(data, 'transport') === 'sse' ? 'sse' : 'streamable-http',
          });
        }
      }}
    >
      {preset.id !== 'pagerduty' && <ConnectionProgress step={confirmed ? 1 : 0} />}
      {confirmed ? (
        <FormSection
          title={auth === 'oauth' ? 'Prepare OAuth discovery' : 'Confirm the connection endpoint'}
          description={
            auth === 'oauth'
              ? 'The runner will look up this server’s authorization endpoints for you to confirm.'
              : 'Check the destination before allowing the runner to connect.'
          }
        >
          <div className="rounded-md border border-border bg-bg p-3">
            <p className="font-medium">{confirmed.name}</p>
            <p className="mt-1 text-sm break-all text-fg-muted">{confirmed.url}</p>
          </div>
          {auth === 'bearer' && (
            <Field label="Bearer token">
              <Input type="password" name="token" autoComplete="new-password" />
            </Field>
          )}
          {auth === 'bearer' && preset.id === 'meta-ads' && (
            <p className="text-sm text-fg-muted">
              Ask your Meta Business administrator for an access token for the intended ad account
              and permissions.
            </p>
          )}
          {auth === 'linked' && (
            <p className="text-sm text-fg-muted">
              A linked Console vault holds its credential. Runbook stores no credential for it, and
              Anthropic signs in to the server. A linked vault shared with your projects must hold a
              credential for this URL. Runbook lists its tools without signing in. If the server
              needs a sign-in for that, enter them by hand under Tools.
            </p>
          )}
          {signsIn && root?.kind === 'anthropic' && (
            <>
              <Field label="Storage">
                <select
                  className={selectClasses}
                  value={storage}
                  disabled={busy || Boolean(createdCredential)}
                  onChange={(event) =>
                    setStorage(event.target.value as 'runbook' | 'anthropic_vault')
                  }
                >
                  <option value="runbook">Runbook (our vault)</option>
                  <option value="anthropic_vault">Anthropic vault</option>
                </select>
              </Field>
              {storage === 'anthropic_vault' && (
                <VaultTargetFields
                  status={status}
                  projects={projects}
                  disabled={busy || Boolean(createdCredential)}
                />
              )}
            </>
          )}
          {signsIn && bindsToGroup(root, scoped) && (
            <fieldset className="grid gap-2 rounded-md border border-border p-3">
              <legend className="px-1 text-sm font-medium">Runner groups</legend>
              <p className="text-sm text-fg-muted">Used by {root!.title}.</p>
              {(storage === 'anthropic_vault' ? [] : others).map((other) => (
                <label className="flex gap-2 text-sm" key={other.key}>
                  <input
                    type="checkbox"
                    className="accent-accent"
                    checked={alsoAllow.includes(other.key)}
                    disabled={busy || Boolean(createdCredential)}
                    onChange={(event) =>
                      setAlsoAllow((current) =>
                        event.target.checked
                          ? [...current, other.key]
                          : current.filter((key) => key !== other.key),
                      )
                    }
                  />
                  Also allow {other.title}
                </label>
              ))}
            </fieldset>
          )}
          {signsIn && (
            <details className="grid gap-3 rounded-md border border-border p-3">
              <summary className="cursor-pointer text-sm font-medium">Advanced</summary>
              <p className="my-2 text-sm text-fg-muted">
                Change these settings when your provider requires a registered app or your
                administrator has specified a credential classification.
              </p>
              {auth === 'oauth' && (
                <>
                  <Field label="Client registration">
                    <select
                      className={selectClasses}
                      value={registration}
                      onChange={(event) => setRegistration(event.target.value)}
                      disabled={busy || Boolean(createdCredential)}
                    >
                      <option value="dynamic">Dynamic registration</option>
                      <option value="pre-registered">Use an existing OAuth app</option>
                    </select>
                  </Field>
                  {registration === 'pre-registered' ? (
                    <>
                      <Field label="OAuth client ID">
                        <Input name="client" />
                      </Field>
                      <Field label="Client authentication">
                        <select name="client-auth" className={selectClasses}>
                          <option value="none">Public client</option>
                          <option value="client_secret_basic">Client secret in header</option>
                          <option value="client_secret_post">Client secret in body</option>
                        </select>
                      </Field>
                    </>
                  ) : (
                    <p className="text-sm text-fg-muted">
                      The provider determines client authentication during registration.
                    </p>
                  )}
                </>
              )}
              <Field label="Credential classification">
                <select
                  name="connection-label"
                  className={selectClasses}
                  defaultValue={preset.defaultLabel ?? 'destructive'}
                  disabled={busy}
                >
                  <option value="read">Read</option>
                  <option value="write">Write</option>
                  <option value="destructive">Destructive</option>
                </select>
              </Field>
            </details>
          )}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" disabled={busy}>
              {busy
                ? 'Preparing…'
                : auth === 'oauth'
                  ? 'Continue to discovery'
                  : 'Confirm and connect'}
              <ArrowRight aria-hidden />
            </Button>
            {!createdCredential && (
              <Button
                type="button"
                variant="secondary"
                disabled={busy}
                onClick={() => {
                  setConfirmed(undefined);
                  setError('');
                }}
              >
                Back
              </Button>
            )}
          </div>
        </FormSection>
      ) : (
        <>
          <FormSection title="Choose a system">
            <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {choices.map((option) => (
                <label
                  key={option.id}
                  htmlFor={`connection-preset-${option.id}`}
                  className={`flex cursor-pointer items-start gap-2.5 rounded-md border p-3 ${preset.id === option.id ? 'border-accent bg-accent-subtle' : 'border-border hover:bg-surface-raised'}`}
                >
                  <input
                    id={`connection-preset-${option.id}`}
                    name="preset"
                    type="radio"
                    className="mt-1 accent-accent"
                    checked={preset.id === option.id}
                    onChange={() => {
                      setPresetId(option.id);
                      setAuth(option.auth);
                      setRegistration('dynamic');
                      setError('');
                    }}
                  />
                  <span className="block text-sm font-medium">
                    <option.icon className="mb-2 size-4 text-accent" aria-hidden />
                    {option.name}
                    <span className="block text-xs font-normal text-fg-muted">{option.detail}</span>
                  </span>
                </label>
              ))}
            </div>
          </FormSection>
          {preset.id === 'pagerduty' ? (
            <PagerDutyFields projects={projects} busy={busy} />
          ) : (
            <FormSection title="Connection details">
              <div key={preset.id} className="grid gap-3">
                {preset.url && (
                  <p className="text-sm break-all text-fg-muted">Destination {preset.url}</p>
                )}
                {preset.id === 'notion' && auth === 'oauth' && (
                  <p className="text-sm text-fg-muted">
                    Expect a Notion sign-in domain. You’ll confirm the exact domain after discovery.
                  </p>
                )}
                <Field label="Sign-in method">
                  <select
                    name="auth"
                    className={selectClasses}
                    value={auth}
                    onChange={(event) => setAuth(event.target.value as Auth)}
                  >
                    <option value="oauth">OAuth</option>
                    <option value="bearer">Bearer token</option>
                    <option value="none">No authentication</option>
                    {root?.kind === 'anthropic' && (
                      <option value="linked">Credential in a linked Console vault</option>
                    )}
                  </select>
                </Field>
                {!preset.url && (
                  <Field label="MCP server URL">
                    <Input name="url" inputMode="url" placeholder="https://mcp.example.com/mcp" />
                  </Field>
                )}
                <details className="grid gap-3 rounded-md border border-border p-3">
                  <summary className="cursor-pointer text-sm font-medium">Advanced</summary>
                  <p className="my-2 text-sm text-fg-muted">
                    Use the standard HTTP transport unless your server requires server-sent events.
                  </p>
                  <Field label="Connection name">
                    <Input name="name" defaultValue={preset.id === 'custom' ? '' : preset.name} />
                  </Field>
                  {preset.url && (
                    <Field label="MCP server URL">
                      <Input name="url" inputMode="url" defaultValue={preset.url} />
                    </Field>
                  )}
                  <Field label="Transport">
                    <select name="transport" className={selectClasses}>
                      <option value="streamable-http">Streamable HTTP</option>
                      <option value="sse">Server-sent events</option>
                    </select>
                  </Field>
                </details>
              </div>
              <Button type="submit" className="w-fit">
                Continue
                <ArrowRight aria-hidden />
              </Button>
            </FormSection>
          )}
        </>
      )}
      <Problem>{error}</Problem>
    </RunnerForm>
  );
}

function PagerDutyFields({ projects, busy }: { projects: Project[]; busy: boolean }) {
  const [source, setSource] = useState('sealed');
  return (
    <FormSection
      title="PagerDuty Events v2"
      description="Functions can trigger and resolve incidents. The gateway adds the integration key only when sending to https://events.pagerduty.com/v2/enqueue."
    >
      <Field label="Connection name">
        <Input name="name" defaultValue="pagerduty-events" />
      </Field>
      <ShareFields projects={projects} initial={{ projects: [] }} />
      <Field label="Secret source">
        <select
          className={selectClasses}
          name="secret-source"
          value={source}
          onChange={(event) => setSource(event.target.value)}
        >
          <option value="sealed">Enter a secret securely</option>
          <option value="gcp-secret-manager">Stored in Google Secret Manager</option>
        </select>
      </Field>
      {source === 'sealed' ? (
        <Field label="Integration key">
          <Input name="token" type="password" autoComplete="new-password" />
        </Field>
      ) : (
        <>
          <Field label="Secret resource name">
            <Input name="secret-resource" placeholder="projects/PROJECT/secrets/SECRET" />
          </Field>
          <Field label="Secret version">
            <Input name="secret-version" defaultValue="latest" />
          </Field>
        </>
      )}
      <Button type="submit" className="w-fit" disabled={busy}>
        Add PagerDuty
      </Button>
    </FormSection>
  );
}

function ConnectionDetail({
  connection,
  credential,
  status,
  org,
  editable,
  projects,
  tab,
}: Props & { connection: Connection; credential?: Credential; tab?: string }) {
  const navigate = useRunnerNavigate();
  const mutation = useRunnerMutation(status);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [deleting, setDeleting] = useState(false);
  const [rotating, setRotating] = useState(false);
  const [savedSharing, setSavedSharing] = useState<Share>();
  const [retrySharing, setRetrySharing] = useState<Share>();
  const sharedProjects = projects.filter((project) =>
    sharedWith(savedSharing ?? connection.sharing, project.id),
  );
  const eligibleProjects = sharedProjects.filter((project) =>
    status.groups.some((group) => group.projects.includes(project.id)),
  );
  const path = `/mcp-servers/${connection.id}`;
  // Anthropic holds the secret (design §6.6): Runbook can't test it, and rotation writes there.
  const vaulted = inAnthropicVault(credential);
  // A vault credential is shared with exactly one project; its connection can serve only that one.
  const vaultProject =
    vaulted && Array.isArray(credential?.sharing.projects)
      ? credential.sharing.projects[0]
      : undefined;
  const projectTitle = (id: string) => projects.find((project) => project.id === id)?.title ?? id;
  const credentialPath = `/credentials/${credential?.id ?? '-'}`;
  const setupActive =
    !connection.pinned_snapshot_id ||
    (tab === 'share' && Boolean(credential && activeConnection(credential.id)));
  const shareLinked = credential && activeConnection(credential.id) === connection.id;
  const selectedTab = tab === 'tools' || tab === 'share' ? tab : 'connection';
  const next = (page: string) => {
    setMessage('');
    setError('');
    return navigate(`/runner/connections/${encodeURIComponent(connection.id)}`, {
      search: { tab: page },
      replace: true,
    });
  };
  async function perform(action: () => Promise<void>) {
    setError('');
    setMessage('');
    try {
      await action();
    } catch (problem) {
      setError(runnerError(problem));
    }
  }
  async function shareCredential(sharing: Share) {
    await mutation.mutateAsync({ path: credentialPath, method: 'PATCH', body: { sharing } });
    setRetrySharing(undefined);
  }
  const connectionActions = editable && (
    <>
      {' '}
      {!vaulted && (
        <Button
          variant="secondary"
          disabled={
            mutation.isPending ||
            Boolean(connection.credential_id && credential?.status !== 'active')
          }
          onClick={() =>
            void perform(async () => {
              const response = (await mutation.mutateAsync({
                path: credential ? credentialPath + '/test' : path + '/discover',
                method: 'POST',
                body: {},
              })) as { ok?: boolean };
              setMessage(
                response.ok === false ? 'Connection test failed.' : 'Connection test passed.',
              );
            })
          }
        >
          <ShieldCheck aria-hidden /> Test connection
        </Button>
      )}
      {(!connection.credential_id || credential?.status === 'active') && (
        <Button variant="secondary" onClick={() => void next('tools')}>
          Review tools
          <ArrowRight aria-hidden />
        </Button>
      )}
    </>
  );
  function finishSharing(sharing: Share) {
    if (credential) rememberConnection(credential.id, null);
    setSavedSharing(sharing);
    setMessage('Project access saved.');
  }

  return (
    <div className="grid gap-4">
      <RunnerDetailHeader
        title={connection.name}
        description={
          <span title={connection.url} className="block truncate">
            {connection.url}
          </span>
        }
        status={<ConnectionStatusPill credential={credential} id={connection.credential_id} />}
        className="mb-1"
      />
      {setupActive && editable && (
        <ConnectionProgress
          step={tab === 'share' ? 4 : tab === 'tools' ? 3 : credential?.config.issuer ? 2 : 1}
        />
      )}
      <Tabs value={selectedTab} onValueChange={(value) => void next(value)}>
        <TabsList aria-label="Connection details">
          <TabsTrigger value="connection">Connection</TabsTrigger>
          <TabsTrigger value="tools">Tools</TabsTrigger>
          <TabsTrigger
            value="share"
            disabled={!connection.pinned_snapshot_id && selectedTab !== 'share'}
          >
            Sharing
          </TabsTrigger>
        </TabsList>
        <TabsContent value="connection" className="grid gap-4">
          <FormSection title="Sign-in and endpoints">
            <p className="text-sm text-fg-muted">
              {connectionStatus(credential, connection.credential_id)} ·{' '}
              {connection.transport === 'sse' ? 'Server-sent events' : 'Streamable HTTP'}
            </p>
            {credential && inAnthropicVault(credential) && (
              <VaultStorageSummary credential={credential} projects={projects} />
            )}
            {credential?.type === 'mcp-oauth' && credential.status !== 'revoked' ? (
              <OAuthCredentialActions
                connectionActions={connectionActions}
                credential={credential}
                impact={shareLabel({ ...connection, sharing: credential.sharing }, projects)}
                install={status.install_id!}
                org={org}
                disabled={!editable || mutation.isPending}
                notify={setMessage}
                errors={setError}
              />
            ) : (
              editable && (
                <div className="flex flex-wrap items-center gap-2">
                  {credential?.type === 'mcp-bearer' && credential.status !== 'revoked' && (
                    <Button
                      className="w-fit"
                      variant="secondary"
                      onClick={() => setRotating(!rotating)}
                    >
                      {rotating
                        ? 'Cancel token entry'
                        : vaulted
                          ? 'Rotate bearer token'
                          : 'Replace bearer token'}
                    </Button>
                  )}
                  {connectionActions}
                </div>
              )
            )}
            {editable &&
              rotating &&
              credential?.type === 'mcp-bearer' &&
              credential.status !== 'revoked' && (
                <RunnerForm
                  className="grid gap-2"
                  onSubmit={async (event) => {
                    event.preventDefault();
                    const form = event.currentTarget;
                    const token = String(new FormData(form).get('token') ?? '');
                    form.reset();
                    validateSecret(token, 'Bearer token', true);
                    await perform(async () => {
                      const install = status.install_id!;
                      await saveCredentialSecrets(
                        (route, method, body) => runnerRequest(install, route, method, body),
                        org,
                        credential,
                        { token },
                        {
                          installId: install,
                          identityKey: await runnerVaultIdentity(org, install),
                        },
                      );
                      // The vault rotates an Anthropic copy in place; there's nothing local to test.
                      if (!vaulted)
                        await mutation.mutateAsync({
                          path: credentialPath + '/test',
                          method: 'POST',
                          body: {},
                        });
                      setRotating(false);
                      setMessage('Bearer token saved.');
                    });
                  }}
                >
                  <Field label="Bearer token">
                    <Input type="password" name="token" autoComplete="new-password" />
                  </Field>
                  <Button className="w-fit" type="submit">
                    Save token
                  </Button>
                </RunnerForm>
              )}
            <Problem>{error}</Problem>
            {message && (
              <p role="status" className="text-sm">
                {message}
              </p>
            )}
          </FormSection>
          {editable && (
            <FormSection
              title="Remove connection"
              description="Projects and agents will lose access to this connection’s tools."
            >
              {deleting && <UsedBy status={status} path={path} />}
              <div className="flex flex-wrap gap-2">
                <Button
                  variant={deleting ? 'destructive' : 'secondary'}
                  disabled={mutation.isPending}
                  onClick={() => {
                    if (!deleting) {
                      setDeleting(true);
                      return;
                    }
                    void perform(async () => {
                      await mutation.mutateAsync({ path, method: 'DELETE' });
                      await navigate('/runner/connections');
                    });
                  }}
                >
                  {deleting ? 'Confirm delete' : 'Delete connection'}
                </Button>
                {deleting && (
                  <Button variant="secondary" onClick={() => setDeleting(false)}>
                    Cancel
                  </Button>
                )}
              </div>
            </FormSection>
          )}
        </TabsContent>
        <TabsContent value="tools">
          <ConnectionTools
            connection={connection}
            status={status}
            editable={editable && (!connection.credential_id || credential?.status === 'active')}
            onPinned={!connection.pinned_snapshot_id ? () => void next('share') : undefined}
          />
        </TabsContent>
        <TabsContent value="share">
          <FormSection
            title="Share with projects"
            description="Project admins can choose from the allowed tools on shared connections."
          >
            {editable ? (
              <form
                className="grid gap-3"
                onSubmit={(event) => {
                  event.preventDefault();
                  const fields = new FormData(event.currentTarget);
                  const sharing = readShare(fields, 'sharing', connection.sharing, projects);
                  if (
                    vaultProject &&
                    (!Array.isArray(sharing.projects) ||
                      sharing.projects.some((id) => id !== vaultProject))
                  ) {
                    setMessage('');
                    setError(
                      `Share it with ${projectTitle(vaultProject)} only: its credential is in that project’s Anthropic vault.`,
                    );
                    return;
                  }
                  void perform(async () => {
                    await mutation.mutateAsync({ path, method: 'PATCH', body: { sharing } });
                    setRetrySharing(undefined);
                    if (credential && !vaulted && fields.get('share-credential') === 'on') {
                      try {
                        await shareCredential(sharing);
                      } catch (problem) {
                        setRetrySharing(sharing);
                        throw problem;
                      }
                    }
                    finishSharing(sharing);
                  });
                }}
              >
                {vaultProject && (
                  <p className="text-sm">
                    Its credential is in {projectTitle(vaultProject)}’s Anthropic vault and stays
                    shared with {projectTitle(vaultProject)} only. Agents in other projects can’t
                    use it, so share this connection with that project.
                  </p>
                )}
                <ShareFields
                  key={vaultProject ?? 'shared'}
                  projects={projects}
                  initial={
                    vaultProject && connection.sharing.projects === 'none'
                      ? { projects: [vaultProject] }
                      : connection.sharing
                  }
                />
                {credential && !vaulted && (
                  <label className="flex items-start gap-2 text-sm">
                    <input
                      type="checkbox"
                      className="mt-1 accent-accent"
                      name="share-credential"
                      defaultChecked={Boolean(shareLinked)}
                    />
                    <span>
                      Share the linked credential with the same projects
                      <span className="mt-0.5 block text-xs text-fg-muted">
                        Agents need both the connection and its credential to call authenticated
                        tools.
                      </span>
                    </span>
                  </label>
                )}
                <Button className="w-fit" type="submit" disabled={mutation.isPending}>
                  Save project access
                </Button>
              </form>
            ) : (
              <p className="text-sm text-fg-muted">{shareLabel(connection, projects)}</p>
            )}
            {retrySharing && (
              <div className="grid gap-2 text-sm">
                <p role="status">
                  Connection access was saved. The linked credential could not be shared.
                </p>
                <Button
                  className="w-fit"
                  variant="secondary"
                  disabled={mutation.isPending}
                  onClick={() =>
                    void perform(async () => {
                      await shareCredential(retrySharing);
                      finishSharing(retrySharing);
                    })
                  }
                >
                  Retry credential sharing
                </Button>
              </div>
            )}
            {!retrySharing && sharedProjects.length > 0 && (
              <FormSection title="Choose an agent">
                <p className="text-sm">
                  {connection.name} is available to{' '}
                  {sharedProjects.map(({ title }) => title).join(', ')}. Choose or create an agent
                  to grant specific tools.
                </p>
                {eligibleProjects.map((project) => (
                  <RunnerLink
                    key={project.id}
                    className={textLink + ' w-fit text-sm'}
                    to={`/runner/agents/${project.slug}`}
                    search={{ connection: connection.id }}
                  >
                    Choose an agent in {project.title}
                  </RunnerLink>
                ))}
                {!eligibleProjects.length && (
                  <RunnerLink
                    to="/runner/overview"
                    hash="runner-projects"
                    className={textLink + ' text-sm'}
                  >
                    Allow a shared project on the runner to continue
                  </RunnerLink>
                )}
              </FormSection>
            )}
            <Problem>{error}</Problem>
            {message && (
              <p role="status" className="text-sm">
                {message}
              </p>
            )}
          </FormSection>
        </TabsContent>
      </Tabs>
    </div>
  );
}
