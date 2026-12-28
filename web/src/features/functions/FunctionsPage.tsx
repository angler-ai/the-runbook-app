import { FunctionRuns } from './FunctionRuns';
import { FramedCard } from '../../ui/layout/FramedCard';
import { nativeSelectClasses } from '../../ui/primitives/input';
import { FunctionWebhookUsage } from '../webhooks/FunctionWebhooks';
import { Link, useBlocker, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useRef, useState } from 'react';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from '../../ui/primitives/dropdown-menu';
import { Code, ChevronDown } from 'lucide-react';
import { ApiError } from '../../api/client';
import { useMeta, useRunbooks } from '../../api/hooks';
import { EmptyState, ErrorState, PageHeader } from '../../ui/layout';
import { Button, Input } from '../../ui/primitives';
import { useOrgContext } from '../context/OrgContext';
import { useRunnerStatus } from '../runner/api';
import { Rows } from '../runner/presentation';
import { textLink } from '../runner/runnerForms';
import {
  functionsUnavailableMessage,
  functionApi,
  functionError,
  useFunctionAccess,
  type FunctionSource,
  type FunctionVersion,
  type Issue,
  type Usage,
} from './api';
import { functionAvailability } from './availability';
import { ContractPanel } from './ContractPanel';
import {
  extension,
  languageName,
  profiles,
  readContract,
  template,
  writeContract,
  type Language,
} from './contract';
import { FunctionCode } from './FunctionCode';
import { RuntimeFields } from './RuntimeFields';
import { TestRunDrawer } from './TestRunDrawer';

import trigger from './templates/pagerduty_trigger.py?raw';
import resolve from './templates/pagerduty_resolve.py?raw';
import failed from './templates/run_failed_page.py?raw';

const maintained = new Map([
  [
    'pagerduty_trigger',
    {
      source: trigger,
      label: 'Trigger a PagerDuty incident',
      description: 'Send an alert with a stable incident key.',
    },
  ],
  [
    'pagerduty_resolve',
    {
      source: resolve,
      label: 'Resolve a PagerDuty incident',
      description: 'Close an incident using its original key.',
    },
  ],
  [
    'run_failed_page',
    {
      source: failed,
      label: 'Page on failed runs',
      description: 'Notify PagerDuty when a runbook fails.',
    },
  ],
]);

export function FunctionRoute() {
  const params = useParams({ strict: false }) as {
    project: string;
    function?: string;
    language?: string;
  };
  const search = useSearch({ strict: false }) as { version?: unknown };
  const version =
    typeof search.version === 'number' && Number.isInteger(search.version) && search.version > 0
      ? search.version
      : undefined;
  const meta = useMeta();
  const { resolveProject, isLoading } = useOrgContext();
  const project = resolveProject(params.project);
  const props = {
    project: project?.id ?? params.project,
    projectRef: project?.slug ?? params.project,
  };
  if (meta.isPending || isLoading) return <p role="status">Loading Functions…</p>;
  if (meta.isError)
    return (
      <ErrorState
        title="Could not check Functions availability"
        onRetry={() => void meta.refetch()}
      />
    );
  if (!meta.data?.capabilities?.functions)
    return <PageHeader title="Functions" description={functionsUnavailableMessage} />;
  if (!project) return <ErrorState title="Project not found" />;
  if (
    params.language !== undefined &&
    params.language !== 'python' &&
    params.language !== 'typescript' &&
    !maintained.has(params.language)
  )
    return <ErrorState title="Choose Python or TypeScript" />;
  if (params.function || params.language)
    return (
      <FunctionDetail
        {...props}
        key={`${props.project}:${params.function ?? params.language}:${version ?? 'head'}`}
        name={params.function}
        language={params.language === 'typescript' ? 'typescript' : 'python'}
        starter={params.language && maintained.has(params.language) ? params.language : undefined}
        version={version}
      />
    );
  return <FunctionsList {...props} />;
}

function authorLabel(version: FunctionVersion, userName: (id: string) => string) {
  return version.author.kind === 'human'
    ? userName(version.author.user_id)
    : version.author.kind === 'agent'
      ? version.author.name
      : 'System';
}

export function FunctionsList({ project, projectRef }: { project: string; projectRef: string }) {
  const access = useFunctionAccess(project, true);
  const { directory } = useOrgContext();
  const list = useQuery({
    queryKey: functionApi.key(project),
    queryFn: () => functionApi.list(project),
  });
  const canCreate = access.canWrite && access.policy.data?.policy.enabled !== false;
  return (
    <>
      <PageHeader
        title="Functions"
        description="Reusable code with typed inputs and outputs."
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {access.canReadReceipts && (
              <Button asChild variant="secondary">
                <Link
                  to="/p/$project/receipts"
                  params={{ project: projectRef }}
                  search={{ receipt: undefined, step: undefined }}
                >
                  Operation receipts
                </Link>
              </Button>
            )}
            {canCreate && (
              <>
                {(['python', 'typescript'] as const).map((language) => (
                  <Button key={language} variant="secondary" asChild>
                    <Link
                      to="/p/$project/functions/create/$language"
                      params={{ project: projectRef, language }}
                    >
                      New {languageName(language)}
                    </Link>
                  </Button>
                ))}
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button>
                      From template <ChevronDown aria-hidden="true" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    {[...maintained].map(([language, { label, description }]) => (
                      <DropdownMenuItem key={language} asChild>
                        <Link
                          to="/p/$project/functions/create/$language"
                          params={{ project: projectRef, language }}
                        >
                          <span className="grid gap-1 py-1">
                            <strong>{label}</strong>
                            <span className="text-xs text-fg-muted">{description}</span>
                          </span>
                        </Link>
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              </>
            )}
          </div>
        }
      />
      {access.policy.data?.policy.enabled === false && (
        <p className="mb-4 text-sm text-fg-muted">
          Enable functions in project settings to save versions or run tests.
        </p>
      )}
      {list.isPending ? (
        <p role="status">Loading functions…</p>
      ) : list.isError ? (
        <ErrorState
          title="Could not load functions"
          message={functionError(list.error)}
          onRetry={() => void list.refetch()}
        />
      ) : !list.data.items.length ? (
        <EmptyState
          icon={Code}
          title="No functions yet"
          description="A function is reusable Python or TypeScript that a runbook can run with typed inputs and outputs."
        />
      ) : (
        <Rows
          label="Functions"
          table={{ filterColumns: ['Runtime'] }}
          columns={['Name', 'Runtime', 'Latest version', 'Used by', 'Last change', 'Author']}
          rows={list.data.items.map((version) => {
            const count = version.used_by_count ?? 0;
            return {
              id: version.entry.version.function_id,
              values: [
                version.entry.name,
                null,
                version.entry.version.version,
                count,
                version.created_at_ms,
              ],
              cells: [
                <Link
                  className={textLink}
                  to="/p/$project/functions/$function"
                  params={{ project: projectRef, function: version.entry.name }}
                >
                  {version.entry.name}
                </Link>,
                version.entry.family === 'python' ? 'Python' : 'TypeScript',
                `v${version.entry.version.version}`,
                count ? `Used by ${count} published runbook${count === 1 ? '' : 's'}` : 'Not used',
                new Date(version.created_at_ms).toLocaleString(),
                authorLabel(version, directory.userName),
              ],
            };
          })}
        />
      )}
    </>
  );
}

/** One row per runbook step. Version ids sort by creation, so the link opens the newest. */
function groupUsage(items: Usage[]) {
  const groups = new Map<string, { item: Usage; versions: number }>();
  for (const item of items) {
    const key = `${item.runbook_id}:${item.node_id}`;
    const group = groups.get(key);
    groups.set(key, {
      item: group && group.item.version_id > item.version_id ? group.item : item,
      versions: (group?.versions ?? 0) + 1,
    });
  }
  return [...groups.values()];
}

function FunctionDetail({
  project,
  projectRef,
  name,
  language,
  starter,
  version,
}: {
  project: string;
  projectRef: string;
  name?: string;
  language?: Language;
  starter?: string;
  version?: number;
}) {
  const head = useQuery({
    queryKey: [...functionApi.key(project), name, 'head'],
    enabled: Boolean(name),
    queryFn: () => functionApi.get(project, name!),
  });
  if (name && head.isPending) return <p role="status">Loading function…</p>;
  if (head.isError && !head.data)
    return (
      <ErrorState
        title="Could not load function"
        message={functionError(head.error)}
        onRetry={() => void head.refetch()}
      />
    );
  return (
    <FunctionDraft
      project={project}
      projectRef={projectRef}
      head={head.data}
      initialVersion={version}
      starter={starter}
      language={
        head.data
          ? head.data.version.entry.family === 'python'
            ? 'python'
            : 'typescript'
          : (language ?? 'python')
      }
    />
  );
}

function FunctionDraft({
  project,
  projectRef,
  head,
  initialVersion,
  starter,
  language,
}: {
  project: string;
  projectRef: string;
  head?: { version: FunctionSource; etag?: string };
  initialVersion?: number;
  starter?: string;
  language: Language;
}) {
  const access = useFunctionAccess(project, true);
  const runner = useRunnerStatus(access.orgId);
  const available = functionAvailability(runner.data, project, access.policy.data?.policy);
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { directory } = useOrgContext();
  const originalName = head?.version.entry.name;
  const [name, setName] = useState(originalName ?? starter ?? '');
  const [source, setSource] = useState(
    () => head?.version.source ?? maintained.get(starter ?? '')?.source ?? template(language),
  );
  const [base, setBase] = useState(() => ({ source, etag: head?.etag }));
  const [runtime, setRuntime] = useState(profiles(language)[0]!);
  const [environment, setEnvironment] = useState('');
  const [selected, setSelected] = useState<number | undefined>(initialVersion);
  const [compare, setCompare] = useState<number>();
  const [issues, setIssues] = useState<Issue[]>([]);
  const [notice, setNotice] = useState<string>();
  const [headChanged, setHeadChanged] = useState(false);
  const nameField = useId();
  const leaving = useRef(false);
  const attempt = useRef<{ request: string; key: string }>(null);
  const versions = useInfiniteQuery({
    queryKey: [...functionApi.key(project), originalName, 'versions'],
    queryFn: ({ pageParam }) => functionApi.versions(project, originalName!, pageParam),
    initialPageParam: undefined as number | undefined,
    getNextPageParam: (page) => page.next_before ?? undefined,
    enabled: Boolean(originalName),
  });
  const historical = useQuery({
    queryKey: [...functionApi.key(project), originalName, selected],
    enabled: Boolean(originalName && selected),
    queryFn: () => functionApi.get(project, originalName!, selected),
  });
  const comparison = useQuery({
    queryKey: [...functionApi.key(project), originalName, compare],
    enabled: Boolean(originalName && compare),
    queryFn: () => functionApi.get(project, originalName!, compare),
  });
  const usage = useQuery({
    queryKey: [...functionApi.key(project), originalName, 'usage'],
    enabled: Boolean(originalName),
    queryFn: () => functionApi.usage(project, originalName!),
  });
  const runbooks = useRunbooks(project);
  const names = new Map(runbooks.data?.map((row) => [row.runbook_id, row.title || row.slug]));
  const save = useMutation({
    mutationFn: async ({
      request,
      key,
    }: {
      request: { name: string; source: string; path: string };
      key: string;
    }) => functionApi.save(project, request, base.etag, key),
  });
  const dirty = source !== base.source || name !== (originalName ?? starter ?? '');
  const canWrite = access.canWrite && access.policy.data?.policy.enabled !== false;
  const readOnly = selected !== undefined || !canWrite;
  const shown = selected !== undefined ? historical.data?.version.source : source;
  const parsed = shown !== undefined ? readContract(shown, language) : null;
  const path =
    head?.version.entry.reference ?? `functions/${name || 'draft'}.${extension(language)}`;
  const chosen = available.environments.find((item) => item.name === (environment || runtime));
  const testReason = !access.browser
    ? 'Sign in with email or Google to test a draft.'
    : !access.canWrite
      ? 'Project authoring access is required to test drafts.'
      : access.policy.data?.policy.enabled === false
        ? 'Enable functions in project settings.'
        : available.reason ||
          (runner.data && (!chosen || chosen.status === 'retired' || !available.canServe(chosen))
            ? 'Install and approve the selected runtime and Environment image.'
            : undefined) ||
          (!parsed ? 'Fix the function contract before testing.' : undefined);
  const canSave =
    !readOnly &&
    /^[A-Za-z0-9_.-]{1,128}$/.test(name) &&
    name !== '.' &&
    name !== '..' &&
    !save.isPending &&
    !headChanged &&
    (dirty || !originalName);

  useBlocker({
    shouldBlockFn: () => !leaving.current && !window.confirm('Discard unsaved function changes?'),
    enableBeforeUnload: dirty,
    disabled: !dirty,
  });

  function change(next: string) {
    setSource(next);
    setIssues([]);
    setNotice(undefined);
  }

  async function saveVersion() {
    if (!canSave) return;
    const request = { name, source, path };
    const fingerprint = JSON.stringify([base.etag, request]);
    if (attempt.current?.request !== fingerprint)
      attempt.current = { request: fingerprint, key: crypto.randomUUID() };
    setNotice(undefined);
    try {
      const saved = await save.mutateAsync({ request, key: attempt.current.key });
      attempt.current = null;
      const pin = saved.entry.version;
      const etag = `"${pin.function_id}-${pin.version}-${pin.digest}"`;
      setBase({ source: request.source, etag });
      setIssues([]);
      setNotice(`Saved version ${pin.version}.`);
      queryClient.setQueryData([...functionApi.key(project), name, 'head'], {
        version: { ...saved, source: request.source },
        etag,
      });
      void queryClient.invalidateQueries({ queryKey: functionApi.key(project) });
      if (!originalName) {
        leaving.current = true;
        await navigate({
          to: '/p/$project/functions/$function',
          params: { project: projectRef, function: name },
          replace: true,
        });
      }
    } catch (error) {
      if (error instanceof ApiError) {
        setIssues(error.errors);
        if (error.status === 412) setHeadChanged(true);
      }
      setNotice(functionError(error));
    }
  }

  function select(number?: number) {
    if (selected === number) return;
    if (
      selected === undefined &&
      dirty &&
      !window.confirm('Keep the draft and open a read-only version?')
    )
      return;
    setSelected(number);
    setCompare(undefined);
  }

  const connections = Object.fromEntries(
    (parsed?.contract.connections ?? []).flatMap((name) => {
      const binding = available.bindings[name];
      return binding ? [[name, binding.pin.fingerprint]] : [];
    }),
  );

  return (
    <>
      <PageHeader
        title={originalName ?? `New ${languageName(language)} function`}
        description={
          selected !== undefined
            ? `Version ${selected} (read only)`
            : dirty
              ? 'Unsaved changes'
              : head
                ? `Latest version ${head.version.entry.version.version}`
                : 'New draft'
        }
        actions={
          canWrite && selected === undefined ? (
            <Button disabled={!canSave} onClick={() => void saveVersion()}>
              {save.isPending ? 'Saving…' : 'Save version'}
            </Button>
          ) : undefined
        }
      />
      {!originalName && (
        <label htmlFor={nameField} className="mb-4 grid max-w-sm gap-1 text-sm">
          Function name
          <Input
            id={nameField}
            value={name}
            onChange={(event) => setName(event.target.value)}
            disabled={readOnly}
            placeholder="normalize-count"
          />
          <span className="text-fg-muted">
            Use letters, numbers, periods, underscores or hyphens.
          </span>
        </label>
      )}
      {notice && (
        <p className="mb-3 text-sm" role={save.isError ? 'alert' : 'status'}>
          {notice}
        </p>
      )}
      {headChanged && head && (
        <Button
          variant="secondary"
          onClick={async () => {
            try {
              const fresh = await functionApi.get(project, name);
              queryClient.setQueryData([...functionApi.key(project), name, 'head'], fresh);
              setBase({ etag: fresh.etag, source: fresh.version.source });
              setCompare(fresh.version.entry.version.version);
              setHeadChanged(false);
            } catch (error) {
              setNotice(functionError(error));
            }
          }}
        >
          Review latest version
        </Button>
      )}
      {issues.length > 0 && selected === undefined && (
        <ul className="mb-3 grid gap-1 text-sm text-danger" aria-label="Validator diagnostics">
          {issues.map((issue, index) => (
            <li key={index}>
              {issue.line ? `Line ${issue.line}. ` : ''}
              {issue.message ?? issue.code}
            </li>
          ))}
        </ul>
      )}
      {selected !== undefined && canWrite && historical.data && (
        <Button
          className="mb-3"
          variant="secondary"
          onClick={() => {
            if (dirty && !window.confirm('Replace the current unsaved draft with this version?'))
              return;
            change(historical.data.version.source);
            setSelected(undefined);
            setCompare(undefined);
          }}
        >
          Start draft from this version
        </Button>
      )}
      <div className="mb-5 grid items-start gap-5 lg:items-stretch lg:grid-cols-[minmax(0,1fr)_minmax(14rem,19rem)]">
        <FramedCard
          title="Code"
          className="flex flex-col"
          bodyClassName="flex flex-1 flex-col overflow-hidden"
        >
          {historical.isError && selected !== undefined ? (
            <ErrorState title="Could not load version" onRetry={() => void historical.refetch()} />
          ) : shown === undefined ? (
            <p role="status">Loading version…</p>
          ) : (
            <div className="relative min-h-[max(16rem,56vh)] flex-1">
              <FunctionCode
                fill
                source={shown}
                original={comparison.data?.version.source}
                language={language}
                diagnostics={selected === undefined ? issues : []}
                readOnly={readOnly}
                onChange={change}
                onSave={() => void saveVersion()}
              />
            </div>
          )}
          {comparison.isError && compare && <p role="alert">Could not load the comparison.</p>}
        </FramedCard>
        <FramedCard
          title="Function details"
          bodyClassName="grid content-start gap-4 p-4 wrap-anywhere"
        >
          <ContractPanel
            key={selected ?? 'draft'}
            contract={parsed?.contract ?? null}
            language={language}
            onChange={
              readOnly ? undefined : (contract) => change(writeContract(source, language, contract))
            }
          />
          <RuntimeFields
            language={language}
            runtime={runtime}
            environment={environment}
            environments={available.environments}
            readOnly={readOnly}
            onRuntime={(value) => {
              setRuntime(value);
              setEnvironment('');
            }}
            onEnvironment={setEnvironment}
          />
          {head?.version.entry.profiles?.length ? (
            <p className="text-sm text-fg-muted">
              Validated runtime profiles: {head.version.entry.profiles.join(', ')}.
            </p>
          ) : null}
          <section aria-label="Test limits" className="grid gap-1 text-sm">
            <h2 className="font-semibold">Test limits</h2>
            <dl className="grid grid-cols-[1fr_auto] gap-x-3 text-fg-muted">
              <dt>Time limit</dt>
              <dd>30 seconds</dd>
              <dt>Sandbox memory</dt>
              <dd>512 MiB</dd>
            </dl>
          </section>
          {!selected && (
            <TestRunDrawer
              key={`${access.userId ?? ''}:${project}:${originalName ?? language}`}
              project={project}
              sampleKey={JSON.stringify([access.userId, project, originalName ?? language])}
              schema={parsed?.contract.inputs ?? {}}
              draft={{
                source,
                path: originalName ? `functions/${originalName}.${extension(language)}` : path,
                runtime,
                environment: environment || undefined,
                connections,
              }}
              reason={testReason}
              reasonHref={
                testReason === available.reason || access.policy.data?.policy.enabled === false
                  ? `/p/${projectRef}/settings#function-policy`
                  : undefined
              }
              onDiagnostics={setIssues}
            />
          )}
        </FramedCard>
      </div>
      {originalName && (
        <FunctionRuns
          project={project}
          projectRef={projectRef}
          name={originalName}
          versions={
            versions.data?.pages.flatMap((page) =>
              page.items.map((v) => v.entry.version.version),
            ) ?? []
          }
          runbooks={runbooks.data ?? []}
        />
      )}
      {originalName ? (
        <FunctionWebhookUsage p={project} project={projectRef} name={originalName} />
      ) : null}
      {originalName && (
        <FramedCard title="Version history" className="mt-5" bodyClassName="grid gap-3">
          <div className="flex flex-wrap items-center gap-3 px-4 pt-4 text-sm">
            <Button
              variant="secondary"
              onClick={() => select(undefined)}
              disabled={selected === undefined}
            >
              Current draft
            </Button>
            <label className="flex min-w-0 items-center gap-2 whitespace-nowrap">
              Compare with{' '}
              <select
                className={nativeSelectClasses}
                value={compare ?? ''}
                onChange={(event) => setCompare(Number(event.target.value) || undefined)}
              >
                <option value="">No comparison</option>
                {versions.data?.pages.flatMap((page) =>
                  page.items.map(({ entry }) => (
                    <option key={entry.version.version} value={entry.version.version}>
                      Version {entry.version.version}
                    </option>
                  )),
                )}
              </select>
            </label>
          </div>
          {versions.isError && (
            <ErrorState title="Could not load history" onRetry={() => void versions.refetch()} />
          )}
          {usage.isError && (
            <ErrorState title="Could not load usage" onRetry={() => void usage.refetch()} />
          )}
          {versions.data && (
            <Rows
              framed
              label="Version history"
              rightAlignedColumns={['Used by']}
              columns={['Version', 'Author and date', 'Used by']}
              rows={versions.data.pages.flatMap((page) =>
                page.items.map((version) => {
                  const number = version.entry.version.version;
                  const used = groupUsage(
                    usage.data?.items.filter((item) => item.pin.version === number) ?? [],
                  );
                  return {
                    id: String(number),
                    cells: [
                      <Button
                        variant="ghost"
                        size="sm"
                        className="px-0"
                        onClick={() => select(number)}
                        aria-pressed={selected === number}
                      >
                        Version {number}
                      </Button>,
                      <span>
                        {authorLabel(version, directory.userName)} ·{' '}
                        {new Date(version.created_at_ms).toLocaleString()}
                      </span>,
                      used.length > 0 ? (
                        <ul aria-label={`Used by version ${number}`} className="grid gap-1">
                          {used.map(({ item, versions: count }) => (
                            <li key={`${item.runbook_id}:${item.node_id}`}>
                              <Link
                                className={textLink}
                                to="/p/$project/runbooks/$rb"
                                params={{ project: projectRef, rb: item.runbook_id }}
                                search={{ tab: 'source', version: item.version_id }}
                              >
                                {names.get(item.runbook_id) ?? item.runbook_id} · {item.node_id}
                              </Link>
                              {count > 1 && (
                                <span className="text-fg-muted"> · {count} runbook versions</span>
                              )}
                            </li>
                          ))}
                        </ul>
                      ) : (
                        '—'
                      ),
                    ],
                  };
                }),
              )}
            />
          )}
          {versions.hasNextPage && (
            <div className="px-4 pb-4">
              <Button
                variant="secondary"
                disabled={versions.isFetchingNextPage}
                onClick={() => void versions.fetchNextPage()}
              >
                Load older versions
              </Button>
            </div>
          )}
        </FramedCard>
      )}
    </>
  );
}
