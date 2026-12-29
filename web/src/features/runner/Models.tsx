import {
  assistantModel,
  assistantProvider,
  recommendedModel,
  effortLabel,
} from '../assistant/profile';
import { UsedBy } from './UsedBy';
import { useState, type ReactNode } from 'react';
import { Cpu, Plus } from 'lucide-react';
import { EmptyState } from '../../ui/layout';
import { Button } from '../../ui/primitives/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '../../ui/primitives/dialog';
import { Input } from '../../ui/primitives/input';
import { StatusPill } from '../../ui/status/StatusPill';
import {
  runnerError,
  useRunnerMutation,
  useRunnerQuery,
  type Items,
  type Row,
  type RunnerStatus,
} from './api';
import { Credentials, type Credential } from './Credentials';
import { FramedCard } from '../../ui/layout';
import { Field, Rows } from './presentation';
import {
  FieldError,
  Problem,
  RunnerForm,
  ShareFields,
  endpoint,
  numberField,
  readShare,
  readText,
  requiredText,
  selectClasses,
} from './runnerForms';
import { isAnthropicProviderType, type Named, type Project, type Share } from './resources';
import { useRunnerRoot } from './roots';

type Price = {
  id: string;
  input_usd_per_million: number;
  output_usd_per_million: number;
  cached_usd_per_million?: number;
  cache_write_usd_per_million?: number;
};
type Provider = Named & {
  type: string;
  auth?: string;
  endpoint: string | null;
  credential_id?: string | null;
  region?: string | null;
  project_id?: string | null;
  workspace_id?: string | null;
  models: Price[];
  sharing: Share;
};
type Profile = Named & {
  provider_id: string;
  model: string;
  options: Row;
  sharing: Share;
  verified_at?: string | null;
};

const sonnet = {
  id: 'claude-sonnet-5-5',
  input_usd_per_million: 2,
  output_usd_per_million: 10,
  cached_usd_per_million: 0.1,
  cache_write_usd_per_million: 2.5,
};
const sonnets = [sonnet, { ...sonnet, id: 'claude-sonnet-5-6' }];
const providerPresets = {
  anthropic: {
    name: 'Anthropic',
    endpoint: 'https://api.anthropic.com',
    models: sonnets,
    pricing: 'https://platform.claude.com/docs/en/about-claude/pricing',
  },
  vertex: {
    name: 'Vertex Claude',
    endpoint:
      'https://aiplatform.googleapis.com/v1/projects/PROJECT/locations/global/publishers/anthropic/models',
    models: sonnets,
    pricing: 'https://cloud.google.com/model-garden/pricing',
  },
  'vertex-gemini': {
    name: 'Vertex Gemini',
    endpoint:
      'https://aiplatform.googleapis.com/v1/projects/PROJECT/locations/global/publishers/google/models',
    models: [
      {
        id: 'gemini-4-hydrogen',
        input_usd_per_million: 1.5,
        output_usd_per_million: 7.5,
      },
    ],
    pricing: 'https://cloud.google.com/model-garden/pricing',
  },
  'anthropic-api': {
    name: 'Claude API',
    endpoint: 'https://api.anthropic.com',
    models: sonnets,
    pricing: 'https://platform.claude.com/docs/en/about-claude/pricing',
  },
  'anthropic-google-cloud': {
    name: 'Claude on Google Cloud',
    endpoint: '',
    models: sonnets,
    pricing: 'https://cloud.google.com/model-garden/pricing',
  },
  'openai-compatible': {
    name: 'OpenAI-compatible',
    endpoint: 'https://api.openai.com/v1',
    models: [
      {
        id: 'gpt-4o-mini',
        input_usd_per_million: 0.15,
        output_usd_per_million: 0.6,
        cached_usd_per_million: 0.075,
      },
    ],
    pricing: 'https://developers.openai.com/api/docs/pricing',
  },
};
function modelEndpoint(raw: string, type: string) {
  const value = endpoint(raw.trim(), 'Provider endpoint', {
    field: 'endpoint',
    http: type === 'openai-compatible',
  });
  const url = new URL(value);
  if (type === 'anthropic' && url.pathname !== '/')
    throw new FieldError(
      'endpoint',
      'Anthropic provider endpoint must be an origin without a path. The runner adds /v1.',
    );
  if (type === 'vertex-gemini') {
    const match =
      /^\/v1\/projects\/([\w-]+)\/locations\/([\w-]+)\/publishers\/google\/models\/?$/.exec(
        url.pathname,
      );
    const location = match?.[2];
    const host =
      location === 'global'
        ? 'aiplatform.googleapis.com'
        : location === 'us' || location === 'eu'
          ? `aiplatform.${location}.rep.googleapis.com`
          : `${location}-aiplatform.googleapis.com`;
    if (!match || match[1] === 'PROJECT' || url.hostname !== host || url.port)
      throw new FieldError(
        'endpoint',
        'Vertex Gemini endpoint must include your Google Cloud project and location and end with /publishers/google/models.',
      );
  }
  return value;
}

const providerName = (type: string) =>
  providerPresets[type as keyof typeof providerPresets]?.name ?? type;
/** A price per million tokens, always with cents ($0.10, not $0.1); unset means the runner's default. */
export function usd(value: number | undefined) {
  if (value === undefined || value === null) return 'Default';
  return (
    '$' + value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 })
  );
}
const longContextModel = (id: string) => /(?:^|\/)claude-haiku-5-5(?:[-@]|$)/.test(id);
const priceFields = [
  ['input_usd_per_million', 'Input'],
  ['output_usd_per_million', 'Output'],
  ['cached_usd_per_million', 'Cache read'],
  ['cache_write_usd_per_million', 'Cache write'],
] as const;

export function Models({
  assistantPreset,
  status,
  org,
  editable,
  projects,
}: {
  status: RunnerStatus;
  org: string;
  editable: boolean;
  projects: Project[];
  assistantPreset?: boolean;
}) {
  const providers = useRunnerQuery<Items<Provider>>(status, '/providers');
  const profiles = useRunnerQuery<Items<Profile>>(status, '/profiles');
  const credentials = useRunnerQuery<Items<Credential>>(status, '/credentials', editable);
  const [editor, setEditor] = useState<
    | undefined
    | { kind: 'provider'; item?: Provider }
    | { kind: 'profile'; item?: Profile; provider?: Provider; assistant?: boolean }
  >(assistantPreset && editable ? { kind: 'profile', assistant: true } : undefined);
  const { root, scoped } = useRunnerRoot();
  // Several runners: the providers (and their profiles) of this runner's kind.
  const options = (providers.data?.items ?? []).filter(
    (provider) =>
      !scoped || isAnthropicProviderType(provider.type) === (root?.kind === 'anthropic'),
  );
  const shownProfiles = (profiles.data?.items ?? []).filter(
    (profile) => !scoped || options.some(({ id }) => id === profile.provider_id),
  );
  return (
    <div className="grid gap-6">
      {providers.error && (
        <Problem>
          Providers could not be loaded.{' '}
          <Button variant="link" onClick={() => void providers.refetch()}>
            Retry providers
          </Button>
        </Problem>
      )}
      {credentials.error && (
        <Problem>
          Provider keys could not be loaded.{' '}
          <Button variant="link" onClick={() => void credentials.refetch()}>
            Retry credentials
          </Button>
        </Problem>
      )}
      <section className="grid gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="font-semibold">Model providers</h2>
            <p className="text-sm text-fg-muted">Endpoints and prices used by the runner.</p>
          </div>
          {editable && (
            <Button onClick={() => setEditor({ kind: 'provider' })}>
              <Plus aria-hidden /> Add provider
            </Button>
          )}
        </div>
        {providers.isPending ? (
          <p role="status">Loading model providers…</p>
        ) : options.length ? (
          <div className="grid gap-3">
            {options.map((provider) => (
              <FramedCard
                key={provider.id}
                title={provider.name}
                headingLevel={3}
                action={
                  editable && (
                    <Button
                      variant="secondary"
                      onClick={() => setEditor({ kind: 'provider', item: provider })}
                    >
                      Edit<span className="sr-only"> {provider.name}</span>
                    </Button>
                  )
                }
              >
                <p className="px-4 py-3 text-xs break-all text-fg-muted">
                  {providerName(provider.type)} ·{' '}
                  {provider.endpoint ??
                    (provider.type === 'anthropic-google-cloud'
                      ? [provider.project_id, provider.workspace_id].filter(Boolean).join(' · ') ||
                        'Google Cloud'
                      : 'Default endpoint')}
                </p>
                <Rows
                  framed
                  numericColumns={[
                    'Input / 1M',
                    'Output / 1M',
                    'Cache read / 1M',
                    'Cache write / 1M',
                  ]}
                  label={provider.name + ' prices in USD per million tokens'}
                  columns={[
                    'Model',
                    'Input / 1M',
                    'Output / 1M',
                    'Cache read / 1M',
                    'Cache write / 1M',
                  ]}
                  rows={provider.models.map((item) => ({
                    id: item.id,
                    cells: [
                      <span className="font-mono text-xs wrap-anywhere">{item.id}</span>,
                      usd(item.input_usd_per_million),
                      usd(item.output_usd_per_million),
                      usd(item.cached_usd_per_million),
                      usd(item.cache_write_usd_per_million),
                    ],
                  }))}
                />
                {provider.models.some((item) => longContextModel(item.id)) && (
                  <p className="px-4 pb-3 text-xs text-fg-muted">
                    Claude Haiku 5.5 prompts over 100K input tokens cost 5× these rates. The runner
                    applies this tier automatically.
                  </p>
                )}
              </FramedCard>
            ))}
          </div>
        ) : (
          providers.data && (
            <EmptyState
              icon={Cpu}
              title="No model providers"
              description="Add the provider your runner will use for model calls."
            />
          )
        )}
      </section>
      <FramedCard
        title="Model profiles"
        action={
          editable && (
            <Button
              variant="secondary"
              disabled={!options.length}
              onClick={() => setEditor({ kind: 'profile' })}
            >
              <Plus aria-hidden /> Add profile
            </Button>
          )
        }
      >
        <p className="px-4 py-3 text-sm text-fg-muted">
          Share profiles with projects to make them available to agents. A successful model request
          verifies a profile.
        </p>
        {profiles.error && (
          <Problem>
            Profiles could not be loaded.{' '}
            <Button variant="link" onClick={() => void profiles.refetch()}>
              Retry profiles
            </Button>
          </Problem>
        )}
        {profiles.isPending && <p role="status">Loading model profiles…</p>}
        {profiles.data && (
          <Rows
            framed
            label="Model profiles"
            stackOnMobile
            columns={['Profile', 'Provider', 'Model', 'Status']}
            rows={shownProfiles.map((profile) => ({
              id: profile.id,
              cells: [
                editable ? (
                  <Button
                    size="inline"
                    variant="link"
                    onClick={() => setEditor({ kind: 'profile', item: profile })}
                  >
                    {profile.name}
                  </Button>
                ) : (
                  profile.name
                ),
                options.find((provider) => provider.id === profile.provider_id)?.name ??
                  'Unavailable provider',
                <div>
                  <span className="font-mono text-xs wrap-anywhere">{profile.model}</span>
                  <p className="text-xs text-fg-muted">{effortLabel(profile.options?.effort)}</p>
                </div>,
                <StatusPill
                  status={profile.verified_at ? 'succeeded' : 'pending'}
                  label={profile.verified_at ? 'Verified' : 'Unverified'}
                />,
              ],
            }))}
          />
        )}
      </FramedCard>
      <Dialog
        open={Boolean(editor)}
        onOpenChange={(open) => {
          if (!open) setEditor(undefined);
        }}
      >
        {editor && (
          <DialogContent className="max-w-3xl">
            <DialogHeader>
              <DialogTitle>
                {editor.item
                  ? `Edit ${editor.item.name}`
                  : editor.kind === 'profile' && editor.provider
                    ? `Choose a model${
                        Array.isArray(editor.provider.sharing.projects) &&
                        editor.provider.sharing.projects.length === 1
                          ? ' for ' +
                            (projects.find(
                              (project) =>
                                project.id === (editor.provider!.sharing.projects as string[])[0],
                            )?.title ?? 'your project')
                          : ' for your agents'
                      }`
                    : `Add model ${editor.kind}`}
              </DialogTitle>
              <DialogDescription>
                {editor.kind === 'provider'
                  ? 'Set up an endpoint and token prices for budgeting.'
                  : editor.assistant
                    ? 'Choose a provider and model for the assistant.'
                    : 'Choose a provider and model for your agents.'}
              </DialogDescription>
            </DialogHeader>
            {editor.kind === 'provider' ? (
              <ProviderForm
                initial={editor.item}
                status={status}
                org={org}
                projects={projects}
                credentials={credentials.data?.items ?? []}
                close={() => setEditor(undefined)}
                onCreated={(provider) => setEditor({ kind: 'profile', provider })}
              />
            ) : editor.assistant && (providers.isPending || credentials.isPending) ? (
              <p role="status">Loading providers…</p>
            ) : (
              <ProfileForm
                assistant={editor.assistant}
                initial={editor.item}
                status={status}
                projects={projects}
                providers={
                  editor.assistant
                    ? options.filter((provider) =>
                        assistantProvider(
                          provider,
                          credentials.data?.items,
                          root ? [root.key] : status.groups.map((group) => group.id),
                        ),
                      )
                    : options.some((item) => item.id === editor.provider?.id) || !editor.provider
                      ? options
                      : [...options, editor.provider]
                }
                suggested={editor.provider}
                close={() => setEditor(undefined)}
              />
            )}
          </DialogContent>
        )}
      </Dialog>
    </div>
  );
}

function ModelForm({
  status,
  path,
  close,
  children,
  save,
  existing,
  onSaved,
  saveLabel = 'Save changes',
}: {
  status: RunnerStatus;
  path: string;
  close(): void;
  children: ReactNode;
  save(data: FormData): Row;
  existing: boolean;
  onSaved?(result: unknown): void;
  saveLabel?: string;
}) {
  const mutation = useRunnerMutation(status);
  const [error, setError] = useState('');
  const [deleting, setDeleting] = useState(false);
  async function perform(method: 'POST' | 'PATCH' | 'DELETE', data?: FormData) {
    setError('');
    try {
      const result = await mutation.mutateAsync({ path, method, body: data && save(data) });
      if (method === 'POST' && onSaved) onSaved(result);
      else close();
    } catch (problem) {
      if (problem instanceof FieldError) throw problem;
      setError(runnerError(problem));
    }
  }
  return (
    <RunnerForm
      className="grid gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        return perform(existing ? 'PATCH' : 'POST', new FormData(event.currentTarget));
      }}
    >
      <fieldset className="grid min-w-0 gap-4" disabled={mutation.isPending}>
        {children}
      </fieldset>
      {deleting && <UsedBy status={status} path={path} />}
      <Problem>{error}</Problem>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={mutation.isPending}>
          {saveLabel}
        </Button>
        {existing && (
          <Button
            type="button"
            variant={deleting ? 'destructive' : 'secondary'}
            disabled={mutation.isPending}
            onClick={() => (deleting ? void perform('DELETE') : setDeleting(true))}
          >
            {deleting ? 'Confirm delete' : 'Delete'}
          </Button>
        )}
        <Button type="button" variant="secondary" onClick={close}>
          Cancel
        </Button>
      </div>
    </RunnerForm>
  );
}

function ProviderForm({
  initial,
  status,
  org,
  projects,
  credentials,
  close,
  onCreated,
}: {
  initial?: Provider;
  status: RunnerStatus;
  org: string;
  onCreated(provider: Provider): void;
  projects: Project[];
  credentials: Credential[];
  close(): void;
}) {
  const { root, scoped } = useRunnerRoot();
  // Several runners: provider types of this runner's kind.
  const kindPresets = Object.entries(providerPresets).filter(
    ([key]) => !scoped || isAnthropicProviderType(key) === (root?.kind === 'anthropic'),
  );
  const [type, setType] = useState(
    initial?.type ?? (scoped && root?.kind === 'anthropic' ? 'anthropic-api' : 'anthropic'),
  );
  const preset =
    providerPresets[type as keyof typeof providerPresets] ?? providerPresets['openai-compatible'];
  const [url, setUrl] = useState(initial?.endpoint ?? preset.endpoint);
  const [useIdentity, setUseIdentity] = useState(initial?.auth === 'attached');
  const [cloudProject, setCloudProject] = useState(initial?.project_id ?? '');
  const [region, setRegion] = useState(initial?.region ?? 'global');
  const [workspaceId, setWorkspaceId] = useState(initial?.workspace_id ?? '');
  const isClaudeApi = type === 'anthropic-api';
  const isGoogleCloud = type === 'anthropic-google-cloud';
  const isAnthropicProvider = isClaudeApi || isGoogleCloud;
  const attached = type === 'vertex' || (type === 'vertex-gemini' && useIdentity);
  const publisher = type === 'vertex' ? 'anthropic' : 'google';
  const host =
    region === 'global' ? 'aiplatform.googleapis.com' : `${region}-aiplatform.googleapis.com`;
  const destination = `https://${host}/v1/projects/${cloudProject}/locations/${region}/publishers/${publisher}/models`;
  const rebind =
    attached &&
    Boolean(initial && (initial.auth !== 'attached' || initial.endpoint !== destination));
  const [prices, setPrices] = useState<{ key: string; value: Price }[]>(() =>
    (initial?.models ?? preset.models).map((value, index) => ({ key: String(index), value })),
  );
  const [keyEditor, setKeyEditor] = useState<string>();
  const [created, setCreated] = useState<Credential>();
  const [credentialId, setCredentialId] = useState(initial?.credential_id ?? '');
  const [keyError, setKeyError] = useState('');
  const matching = [
    ...credentials,
    ...(created && !credentials.some((item) => item.id === created.id) ? [created] : []),
  ].filter(
    (item) =>
      item.type === 'model-provider' &&
      (item.status === 'active' || item.id === initial?.credential_id || item.id === created?.id) &&
      item.config.provider === type &&
      String(item.config.endpoint).replace(/\/+$/, '') === url.trim().replace(/\/+$/, ''),
  );
  const apiKeyCredentials = [
    ...credentials,
    ...(created && !credentials.some((item) => item.id === created.id) ? [created] : []),
  ].filter(
    (item) =>
      item.type === 'api-key' &&
      (item.status === 'active' || item.id === initial?.credential_id || item.id === created?.id),
  );
  return (
    <>
      <ModelForm
        status={status}
        close={close}
        onSaved={(result) => onCreated(result as Provider)}
        saveLabel={initial ? 'Save changes' : 'Save provider and choose a model'}
        existing={Boolean(initial)}
        path={initial ? `/providers/${initial.id}` : '/providers'}
        save={(data) => {
          const models = prices.map(({ key }, index) => {
            const id = requiredText(data, key + ':model', `Model name in row ${index + 1}`);
            return {
              id,
              ...Object.fromEntries(
                priceFields.flatMap(([field, label], column) => {
                  const value = numberField(data, key + ':' + field, `${label} price for ${id}`, {
                    required: column < 2,
                  });
                  return value == null ? [] : [[field, value]];
                }),
              ),
            };
          });
          if (!models.length)
            throw new Error('Add at least one model and its input and output prices.');
          if (new Set(models.map((model) => model.id)).size !== models.length)
            throw new FieldError(
              prices[0]!.key + ':model',
              'Model names must be unique within a provider.',
            );
          if (isAnthropicProvider) {
            const badModel = models.find((model) => !/^claude-[a-z0-9-]+$/.test(model.id));
            if (badModel)
              throw new FieldError(
                prices[models.indexOf(badModel)]!.key + ':model',
                'Claude providers use model names such as claude-sonnet-5-5.',
              );
          }
          // A Claude API or Google Cloud provider names its workspace: never the default one.
          if (isAnthropicProvider && !/^wrkspc_[A-Za-z0-9]+$/.test(workspaceId))
            throw new FieldError(
              'workspace_id',
              'Workspace ID must start with wrkspc_ and use only letters and digits.',
            );
          if (isGoogleCloud) {
            if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(cloudProject))
              throw new FieldError('project_id', 'Enter a Google Cloud project ID.');
            return {
              name: requiredText(data, 'name', 'Provider name'),
              type,
              auth: 'attached',
              credential_id: null,
              endpoint: null,
              project_id: cloudProject,
              workspace_id: workspaceId,
              region: 'global',
              models,
              sharing: readShare(data, 'sharing', initial?.sharing, projects),
            };
          }
          if (isClaudeApi) {
            const credential = requiredText(
              data,
              'credential',
              'An API key credential for this provider',
            );
            if (!apiKeyCredentials.some((item) => item.id === credential))
              throw new FieldError('credential', 'Choose an API key credential for this provider.');
            const trimmed = url.trim();
            return {
              name: requiredText(data, 'name', 'Provider name'),
              type,
              auth: 'stored',
              credential_id: credential,
              endpoint: trimmed ? modelEndpoint(trimmed, 'anthropic') : null,
              project_id: null,
              workspace_id: workspaceId,
              region: null,
              models,
              sharing: readShare(data, 'sharing', initial?.sharing, projects),
            };
          }
          if (attached) {
            if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(cloudProject))
              throw new FieldError('project_id', 'Enter a Google Cloud project ID.');
            if (
              region !== 'global' &&
              (region.length > 40 || !/^[a-z]+-[a-z]+[1-9][0-9]*$/.test(region))
            )
              throw new FieldError('region', 'Enter global or a region such as us-east5.');
            if (rebind && !data.has('confirm_binding'))
              throw new FieldError('confirm_binding', 'Confirm the new Vertex destination.');
          }
          return {
            name: requiredText(data, 'name', 'Provider name'),
            type,
            ...(attached
              ? {
                  auth: 'attached',
                  credential_id: null,
                  project_id: cloudProject,
                  workspace_id: null,
                  region,
                  ...(rebind && { confirm_binding: destination }),
                }
              : {
                  auth: 'stored',
                  endpoint: modelEndpoint(url, type),
                  credential_id: requiredText(
                    data,
                    'credential',
                    'A credential bound to this provider and endpoint',
                  ),
                  project_id: null,
                  workspace_id: null,
                  region: null,
                }),
            models,
            sharing: readShare(data, 'sharing', initial?.sharing, projects),
          };
        }}
      >
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Provider preset">
            <select
              value={type}
              className={selectClasses}
              onChange={(event) => {
                const next = event.target.value as keyof typeof providerPresets;
                const selected = providerPresets[next];
                setType(next);
                setUseIdentity(next === 'vertex-gemini');
                setCredentialId('');
                setUrl(selected.endpoint);
                setPrices(selected.models.map((value) => ({ key: crypto.randomUUID(), value })));
              }}
            >
              {kindPresets.map(([key, value]) => (
                <option key={key} value={key}>
                  {value.name}
                </option>
              ))}
              {!Object.hasOwn(providerPresets, type) && <option value={type}>{type}</option>}
            </select>
          </Field>
          <Field label="Provider name">
            <Input name="name" placeholder={preset.name} defaultValue={initial?.name} />
          </Field>
          {type === 'vertex-gemini' && (
            <Field label="Authentication">
              <select
                className={selectClasses}
                value={useIdentity ? 'attached' : 'stored'}
                onChange={(event) => setUseIdentity(event.target.value === 'attached')}
              >
                <option value="attached">Runner’s Google identity</option>
                <option value="stored">Stored credential</option>
              </select>
            </Field>
          )}
          {isGoogleCloud ? (
            <>
              <Field label="Google Cloud project ID">
                <Input
                  name="project_id"
                  value={cloudProject}
                  onChange={(event) => setCloudProject(event.target.value.trim())}
                />
              </Field>
              <Field label="Workspace ID">
                <Input
                  name="workspace_id"
                  value={workspaceId}
                  onChange={(event) => setWorkspaceId(event.target.value.trim())}
                  placeholder="wrkspc_…"
                />
              </Field>
              <Field label="Location">
                <Input name="region" value="global" disabled />
              </Field>
            </>
          ) : isClaudeApi ? (
            <>
              <div className="grid gap-1">
                <Field label="Workspace ID">
                  <Input
                    name="workspace_id"
                    value={workspaceId}
                    onChange={(event) => setWorkspaceId(event.target.value.trim())}
                    placeholder="wrkspc_…"
                  />
                </Field>
                <p className="text-xs text-fg-muted">
                  Use a dedicated workspace, not the Default Workspace.
                </p>
              </div>
              <Field label="Provider endpoint">
                <Input
                  name="endpoint"
                  inputMode="url"
                  value={url}
                  onChange={(event) => setUrl(event.target.value)}
                />
              </Field>
              <Field label="API key credential">
                <select
                  name="credential"
                  className={selectClasses}
                  value={
                    apiKeyCredentials.some((item) => item.id === credentialId) ? credentialId : ''
                  }
                  onChange={(event) => setCredentialId(event.target.value)}
                >
                  <option value="">Choose an API key credential</option>
                  {apiKeyCredentials.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name}
                    </option>
                  ))}
                </select>
              </Field>
            </>
          ) : attached ? (
            <>
              <Field label="Google Cloud project ID">
                <Input
                  name="project_id"
                  value={cloudProject}
                  onChange={(event) => setCloudProject(event.target.value.trim())}
                />
              </Field>
              <Field label="Location">
                <Input
                  name="region"
                  value={region}
                  onChange={(event) => setRegion(event.target.value.trim())}
                />
              </Field>
            </>
          ) : (
            <>
              <Field label="Provider endpoint">
                <Input
                  name="endpoint"
                  inputMode="url"
                  value={url}
                  onChange={(event) => {
                    setUrl(event.target.value);
                    setCredentialId('');
                    setKeyError('');
                  }}
                />
              </Field>
              <Field label="Model credential">
                <select
                  name="credential"
                  className={selectClasses}
                  value={matching.some((item) => item.id === credentialId) ? credentialId : ''}
                  onChange={(event) => setCredentialId(event.target.value)}
                >
                  <option value="">Choose a bound credential</option>
                  {matching.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name}
                    </option>
                  ))}
                </select>
              </Field>
            </>
          )}
        </div>
        {isGoogleCloud && (
          <div className="grid gap-2 rounded-md border border-border p-3">
            <h3 className="text-sm font-medium">Google Cloud setup</h3>
            <ul className="grid list-disc gap-1 pl-5 text-sm text-fg-muted">
              <li>
                <code>claude.googleapis.com</code> is enabled
              </li>
              <li>Marketplace subscription is active</li>
              <li>Workspace ID comes from the Claude Console</li>
              <li>Service account has the Claude user role</li>
            </ul>
          </div>
        )}
        {isClaudeApi && (
          <p className="text-xs text-fg-muted">
            Choose an API key credential. Create one under Credentials if none is listed. The
            endpoint is optional and defaults to the Claude API.
          </p>
        )}
        {rebind && (
          <label className="flex items-start gap-2 text-sm" key={destination}>
            <input type="checkbox" name="confirm_binding" />
            <span className="break-all">Confirm the new Vertex destination {destination}</span>
          </label>
        )}
        {!attached && type === 'vertex-gemini' && (
          <p className="text-xs text-fg-muted">
            Replace PROJECT in the endpoint with your Google Cloud project. The endpoint and
            credential must match.
          </p>
        )}
        {!attached && !isAnthropicProvider && (
          <Button
            type="button"
            className="w-fit"
            variant="secondary"
            onClick={() => {
              try {
                setKeyEditor(modelEndpoint(url, type));
              } catch (error) {
                setKeyError(runnerError(error));
              }
            }}
          >
            Add provider key
          </Button>
        )}
        <Problem>{keyError}</Problem>
        <div className="grid gap-2">
          <h3 className="font-medium">Prices per million tokens (USD)</h3>
          {'pricing' in preset && (
            <p className="text-xs text-fg-muted">
              Confirm preset prices for your account and region.{' '}
              <a className="text-accent underline" href={preset.pricing}>
                Provider pricing
              </a>
            </p>
          )}
          {prices.map(({ key, value }, index) => (
            <div
              className="grid grid-cols-2 gap-2 rounded-md border border-border p-2 sm:grid-cols-4"
              key={key}
            >
              <div className="col-span-2 sm:col-span-3">
                <Field label={`Model ${index + 1}`}>
                  <Input name={key + ':model'} defaultValue={value.id} />
                </Field>
              </div>
              <Button
                type="button"
                variant="secondary"
                className="self-end"
                onClick={() => setPrices(prices.filter((row) => row.key !== key))}
              >
                Remove<span className="sr-only"> model {index + 1}</span>
              </Button>
              {priceFields.map(([field, label]) => (
                <Field key={field} label={label}>
                  <Input inputMode="decimal" name={key + ':' + field} defaultValue={value[field]} />
                </Field>
              ))}
            </div>
          ))}
          <Button
            className="w-fit"
            variant="secondary"
            type="button"
            onClick={() =>
              setPrices([
                ...prices,
                {
                  key: crypto.randomUUID(),
                  value: { id: '', input_usd_per_million: 0, output_usd_per_million: 0 },
                },
              ])
            }
          >
            <Plus aria-hidden /> Add model
          </Button>
        </div>
        <ShareFields projects={projects} initial={initial?.sharing} />
      </ModelForm>
      <Dialog
        open={Boolean(keyEditor)}
        onOpenChange={(open) => {
          if (!open) setKeyEditor(undefined);
        }}
      >
        {keyEditor && (
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Add provider key</DialogTitle>
              <DialogDescription>
                Save the key for this endpoint and return to your provider draft.
              </DialogDescription>
            </DialogHeader>
            <Credentials
              status={status}
              org={org}
              editable
              projects={projects}
              providerKey={{
                type,
                endpoint: keyEditor,
                onSaved: (credential) => {
                  setCreated(credential);
                  setCredentialId(credential.id);
                  setKeyEditor(undefined);
                },
              }}
            />
          </DialogContent>
        )}
      </Dialog>
    </>
  );
}

function ProfileForm({
  assistant,
  initial,
  status,
  projects,
  providers,
  suggested,
  close,
}: {
  assistant?: boolean;
  initial?: Profile;
  status: RunnerStatus;
  projects: Project[];
  providers: Provider[];
  suggested?: Provider;
  close(): void;
}) {
  const preset = assistant
    ? providers.find((p) => p.models.some((m) => recommendedModel(m.id)))
    : undefined;
  const [providerId, setProvider] = useState(
    initial?.provider_id ?? suggested?.id ?? preset?.id ?? '',
  );
  const provider = providers.find((item) => item.id === providerId);
  const model = assistant ? provider?.models.find((m) => recommendedModel(m.id))?.id : undefined;
  const sharing: Share | undefined = assistant
    ? { projects: 'all' }
    : (initial?.sharing ?? suggested?.sharing);
  return (
    <ModelForm
      status={status}
      close={close}
      existing={Boolean(initial)}
      path={initial ? `/profiles/${initial.id}` : '/profiles'}
      save={(data) => {
        const name = requiredText(data, 'name', 'Profile name');
        const model = requiredText(data, 'model', 'Model');
        if (!provider?.models.some((item) => item.id === model))
          throw new FieldError('model', 'Model must belong to the selected provider.');
        const {
          effort: _effort,
          max_output_tokens: _tokens,
          max_response_bytes: _bytes,
          ...options
        } = initial?.options ?? {};
        const effort = readText(data, 'effort');
        const tokens = numberField(data, 'tokens', 'Maximum output tokens', {
          min: 1,
          max: 2_147_483_647,
          integer: true,
        });
        const bytes = numberField(data, 'bytes', 'Maximum response bytes', {
          min: 1,
          max: 2_147_483_647,
          integer: true,
        });
        return {
          name,
          provider_id: provider.id,
          model,
          options: {
            ...options,
            ...(effort && { effort }),
            ...(tokens && { max_output_tokens: tokens }),
            ...(bytes && { max_response_bytes: bytes }),
          },
          sharing: readShare(data, 'sharing', sharing, projects),
        };
      }}
    >
      <Field label="Profile name">
        <Input
          name="name"
          defaultValue={assistant ? 'Assistant' : initial?.name}
          placeholder="fast"
        />
      </Field>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Provider">
          <select
            className={selectClasses}
            value={providerId}
            onChange={(event) => setProvider(event.target.value)}
          >
            <option value="">Choose provider</option>
            {providers.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Model">
          <select
            key={providerId}
            name="model"
            className={selectClasses}
            defaultValue={
              assistant
                ? (model ?? assistantModel)
                : (initial?.model ??
                  (suggested?.id === providerId ? suggested.models[0]?.id : '') ??
                  '')
            }
          >
            <option value="">Choose model</option>
            {assistant && !model && (
              <option value={assistantModel} disabled>
                {assistantModel}
              </option>
            )}
            {provider?.models.map((item) => (
              <option key={item.id} value={item.id}>
                {item.id}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Reasoning effort">
          <select
            name="effort"
            className={selectClasses}
            defaultValue={assistant ? 'low' : String(initial?.options?.effort ?? '')}
          >
            <option value="">Provider default</option>
            <option value="low">Low</option>
            <option value="medium">Medium</option>
            <option value="high">High</option>
          </select>
        </Field>
        <Field label="Maximum output tokens">
          <Input
            name="tokens"
            inputMode="numeric"
            defaultValue={String(initial?.options?.max_output_tokens ?? '')}
          />
        </Field>
      </div>
      <details className="rounded-md border border-border p-3">
        <summary className="cursor-pointer text-sm font-medium">Advanced</summary>
        <Field label="Maximum response bytes">
          <Input
            name="bytes"
            inputMode="numeric"
            defaultValue={String(initial?.options?.max_response_bytes ?? '')}
          />
        </Field>
      </details>
      {assistant && !model && (
        <p className="text-sm text-fg-muted">
          Add {assistantModel} and its prices to a provider shared with every project, then reopen
          this form.
        </p>
      )}
      <ShareFields projects={projects} initial={sharing} />
    </ModelForm>
  );
}
