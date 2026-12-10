import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Button } from '../../ui/primitives';
import { useRunnerStatus } from '../runner/api';
import { useVersionSource } from '../runbooks/hooks';
import {
  functionsUnavailableMessage,
  functionApi,
  functionError,
  useFunctionAccess,
  type Issue,
} from '../functions/api';
import { functionAvailability } from '../functions/availability';
import { ContractPanel } from '../functions/ContractPanel';
import { FunctionCode } from '../functions/FunctionCode';
import { FunctionLink } from '../functions/FunctionLink';
import {
  mapping,
  profiles,
  readContract,
  starterContract,
  template,
  type Contract,
  type Language,
} from '../functions/contract';
import { RuntimeFields } from '../functions/RuntimeFields';
import { TestRunDrawer } from '../functions/TestRunDrawer';
import { useBuilder } from './context';
import { type Raw } from './model';
import { setRunbookField, setStepField } from './ops';

const fieldClass = 'rounded-md border border-border bg-surface px-2 py-1.5';

function stepContract(run: Raw, raw: Raw): Contract {
  return {
    inputs: (mapping(run.inputs) ? run.inputs : {}) as Contract['inputs'],
    outputs: (mapping(raw.outputs) ? raw.outputs : {}) as Contract['outputs'],
    connections: Array.isArray(raw.connections)
      ? raw.connections.filter((item): item is string => typeof item === 'string')
      : [],
  };
}

export function FunctionStepFields({ pointer, raw }: { pointer: string; raw: Raw }) {
  const api = useBuilder();
  const { project, draftKey, readOnly, publishedVersion, reviewUpdate, saveStep } =
    api.functions ?? { readOnly: true };
  const access = useFunctionAccess(project ?? '', Boolean(project));
  const runner = useRunnerStatus(project ? access.orgId : undefined);
  const available = functionAvailability(runner.data, project ?? '', access.policy.data?.policy);
  const [openCode, setOpenCode] = useState(false);
  const [showUpdate, setShowUpdate] = useState(false);
  const [issues, setIssues] = useState<{ source: string; items: Issue[] }>();
  const run = mapping(raw.run) ? raw.run : undefined;
  const alias = typeof run?.function === 'string' ? run.function : undefined;
  const reference = alias ? api.document.getIn(['spec', 'functions', alias]) : undefined;
  const list = useQuery({
    queryKey: functionApi.key(project ?? ''),
    enabled: Boolean(project),
    queryFn: () => functionApi.list(project!),
  });
  const byReference = list.data?.items.find(
    (item) => item.entry.reference?.replace(/^\.\//, '') === String(reference).replace(/^\.\//, ''),
  );
  const published = useVersionSource(
    draftKey ?? '',
    project && alias && publishedVersion ? String(publishedVersion) : null,
  );
  const usage = useQuery({
    queryKey: [...functionApi.key(project ?? ''), byReference?.entry.name, 'usage'],
    enabled: Boolean(project && byReference && published.data),
    queryFn: () => functionApi.usage(project!, byReference!.entry.name),
  });
  const graphId = api.model.byPointer.get(pointer)?.graphId;
  const pinned = usage.data?.items.find(
    (item) =>
      item.version_id === published.data?.runbook_version_id &&
      (item.node_id === raw.id || item.node_id === graphId),
  )?.pin.version;
  const head = byReference?.entry.version.version;
  const pinError = Boolean(publishedVersion && alias && (published.isError || usage.isError));
  const number = pinned ?? (pinError ? undefined : head);
  const pinRequired = Boolean(
    publishedVersion && alias && (published.isLoading || usage.isLoading),
  );
  const update = Boolean(pinned && head && head > pinned);
  const current = useQuery({
    queryKey: [...functionApi.key(project ?? ''), byReference?.entry.name, number],
    enabled: Boolean(project && byReference && number && openCode && !pinRequired),
    queryFn: () => functionApi.get(project!, byReference!.entry.name, number),
  });
  const next = useQuery({
    queryKey: [...functionApi.key(project ?? ''), byReference?.entry.name, head],
    enabled: Boolean(project && byReference && showUpdate && update),
    queryFn: () => functionApi.get(project!, byReference!.entry.name, head),
  });

  const source = typeof run?.script === 'string' ? run.script : '';
  const language: Language = String(
    run?.runtime ?? (String(reference).endsWith('.ts') ? 'node' : 'python'),
  ).startsWith('node')
    ? 'typescript'
    : 'python';
  const runtime =
    typeof run?.runtime === 'string' && run.runtime.includes('@')
      ? run.runtime
      : profiles(language)[0]!;
  const environment = typeof raw.environment === 'string' ? raw.environment : '';
  const selected = available.environments.find((item) => item.name === (environment || runtime));
  const reason = !access.browser
    ? 'Sign in with email or Google to test a draft.'
    : readOnly || !access.canWrite
      ? 'Project authoring access is required to test drafts.'
      : access.policy.data?.policy.enabled === false
        ? 'Enable the function beta in project settings.'
        : available.reason ||
          (runner.data &&
          (!selected || selected.status === 'retired' || !available.canServe(selected))
            ? 'Install and approve the selected runtime and Environment image.'
            : undefined);
  const contract = stepContract(run ?? {}, raw);

  function set(key: string[], value: unknown) {
    api.edit(() => setStepField(api.source, pointer, key, value), {
      coalesce: `${pointer}:${key.join('.')}`,
    });
  }

  function setTarget(
    target: Raw | undefined,
    name?: string,
    path?: string,
    templateContract?: Contract,
  ) {
    api.edit(() => {
      let text = api.source;
      let minimal = true;
      const step = (key: string[], value: unknown) => {
        const result = setStepField(text, pointer, key, value);
        text = result.text;
        minimal &&= result.minimal;
      };
      if (name && path) {
        const result = setRunbookField(text, ['spec', 'functions', name], path);
        text = result.text;
        minimal &&= result.minimal;
      }
      step(['run'], target);
      step(['environment'], undefined);
      if (target) {
        for (const key of [
          'actor',
          'agent',
          'skill',
          'skills',
          'assignee',
          'assignment',
          'checklist',
          'evidence',
        ]) {
          if (raw[key] !== undefined) step([key], undefined);
        }
      }
      if (templateContract) {
        step(['outputs'], templateContract.outputs);
        step(
          ['connections'],
          templateContract.connections.length ? templateContract.connections : undefined,
        );
        if (raw.with === undefined) step(['with'], { name: 'Runbook' });
      } else if (name) {
        step(['outputs'], undefined);
        step(['connections'], undefined);
      }
      return { text, minimal };
    });
    setOpenCode(false);
    setShowUpdate(false);
  }

  if (!project) return run ? <p role="status">{functionsUnavailableMessage}</p> : null;
  return (
    <section aria-label="Function step" className="grid gap-3 border-t border-border pt-3 text-sm">
      <label className="grid gap-1">
        Step implementation
        <select
          className={fieldClass}
          disabled={readOnly}
          value={run ? (alias ? `library:${byReference?.entry.name ?? alias}` : 'inline') : ''}
          onChange={(event) => {
            const value = event.target.value;
            if (value === 'inline') {
              setTarget(
                {
                  runtime: profiles('python')[0],
                  inputs: starterContract.inputs,
                  script: template('python', true),
                },
                undefined,
                undefined,
                starterContract,
              );
            } else if (!value) {
              setTarget(undefined);
            } else {
              const entry = list.data?.items.find(
                (item) => `library:${item.entry.name}` === value,
              )?.entry;
              if (entry?.reference) {
                const name =
                  entry.name.match(/^[A-Za-z_][A-Za-z0-9_-]*$/) &&
                  !api.document.hasIn(['spec', 'functions', entry.name])
                    ? entry.name
                    : `function-${entry.version.function_id.replace(/[^A-Za-z0-9-]/g, '-').slice(-30)}`;
                setTarget({ function: name }, name, `./${entry.reference.replace(/^\.\//, '')}`);
              }
            }
          }}
        >
          <option value="">Person or agent task</option>
          <option value="inline">Inline code</option>
          {alias && !byReference && (
            <option value={`library:${alias}`}>{alias} (library function)</option>
          )}
          {list.data?.items.map(({ entry }) => (
            <option value={`library:${entry.name}`} key={entry.version.function_id}>
              {entry.name} (library function)
            </option>
          ))}
        </select>
      </label>
      {list.isError && <p role="alert">{functionError(list.error)}</p>}
      {run && (
        <>
          {alias && (
            <div className="grid gap-2">
              <p>
                {byReference &&
                project &&
                number &&
                !pinRequired &&
                !pinError &&
                access.policy.data?.policy.enabled !== false ? (
                  <FunctionLink
                    project={project}
                    name={byReference.entry.name}
                    version={pinned}
                  >
                    {byReference.entry.name} · Version {number}
                    {pinned ? ' (published pin)' : ''}
                  </FunctionLink>
                ) : (
                  <>
                    {byReference?.entry.name ?? alias}
                    {pinRequired
                      ? ' · Loading pin…'
                      : number
                        ? ` · Version ${number}${pinned ? ' (published pin)' : ''}`
                        : ''}
                  </>
                )}
              </p>
              {pinError && <p role="alert">The published pin could not be loaded.</p>}
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={!number || pinRequired}
                  onClick={() => {
                    setOpenCode(!openCode);
                    setShowUpdate(false);
                  }}
                >
                  {openCode ? 'Close function' : 'Open function'}
                </Button>
                {update && (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      setOpenCode(true);
                      setShowUpdate(true);
                    }}
                  >
                    Update available · v{head}
                  </Button>
                )}
              </div>
              {openCode &&
                (current.isError || next.isError ? (
                  <p role="alert">Could not load function source.</p>
                ) : current.data ? (
                  <>
                    <FunctionCode
                      source={
                        showUpdate
                          ? (next.data?.version.source ?? current.data.version.source)
                          : current.data.version.source
                      }
                      original={showUpdate && next.data ? current.data.version.source : undefined}
                      readOnly
                      language={language}
                    />
                    <ContractPanel
                      language={language}
                      contract={
                        readContract(
                          showUpdate && next.data
                            ? next.data.version.source
                            : current.data.version.source,
                          language,
                        )?.contract ?? null
                      }
                    />
                    {showUpdate && next.data && (
                      <div>
                        <Button size="sm" disabled={!reviewUpdate} onClick={reviewUpdate}>
                          Review pin update
                        </Button>
                        {!reviewUpdate && (
                          <p className="mt-1 text-fg-muted">
                            Save the draft before reviewing the update.
                          </p>
                        )}
                      </div>
                    )}
                  </>
                ) : (
                  <p role="status">Loading function source…</p>
                ))}
            </div>
          )}
          {!alias && (
            <>
              <label className="grid gap-1">
                Language
                <select
                  className={fieldClass}
                  disabled={readOnly}
                  value={language}
                  onChange={(event) => {
                    const next = event.target.value as Language;
                    if (
                      source &&
                      source !== template(language, true) &&
                      !window.confirm('Replace the inline script with the other language template?')
                    )
                      return;
                    setTarget(
                      {
                        runtime: profiles(next)[0],
                        inputs: contract.inputs,
                        script: template(next, true),
                      },
                      undefined,
                      undefined,
                      contract,
                    );
                  }}
                >
                  <option value="python">Python</option>
                  <option value="typescript">TypeScript</option>
                </select>
              </label>
              <FunctionCode
                language={language}
                source={source}
                readOnly={readOnly}
                onSave={saveStep}
                diagnostics={issues?.source === source ? issues.items : undefined}
                onChange={(value) => set(['run', 'script'], value)}
              />
              <ContractPanel
                language={language}
                contract={contract}
                onChange={
                  readOnly
                    ? undefined
                    : (value) => {
                        api.edit(() => {
                          const inputs = setStepField(
                            api.source,
                            pointer,
                            ['run', 'inputs'],
                            value.inputs,
                          );
                          const outputs = setStepField(
                            inputs.text,
                            pointer,
                            ['outputs'],
                            value.outputs,
                          );
                          const connections = setStepField(
                            outputs.text,
                            pointer,
                            ['connections'],
                            value.connections.length ? value.connections : undefined,
                          );
                          return {
                            text: connections.text,
                            minimal: inputs.minimal && outputs.minimal && connections.minimal,
                          };
                        });
                      }
                }
              />
              <TestRunDrawer
                key={JSON.stringify([access.userId, project, draftKey, pointer])}
                project={project}
                sampleKey={JSON.stringify([access.userId, project, draftKey, pointer])}
                schema={contract.inputs}
                draft={{
                  source,
                  contract,
                  runtime,
                  environment: environment || undefined,
                  connections: Object.fromEntries(
                    contract.connections.flatMap((name) =>
                      available.bindings[name]
                        ? [[name, available.bindings[name].pin.fingerprint]]
                        : [],
                    ),
                  ),
                }}
                reason={reason}
                onDiagnostics={(items) => setIssues({ source, items })}
              />
            </>
          )}
          <RuntimeFields
            language={language}
            runtime={runtime}
            environment={environment}
            environments={available.environments}
            readOnly={readOnly}
            onRuntime={(value) =>
              api.edit(() => {
                const first = setStepField(api.source, pointer, ['run', 'runtime'], value);
                return setStepField(first.text, pointer, ['environment'], undefined);
              })
            }
            onEnvironment={(value) => set(['environment'], value || undefined)}
          />
          <p className="text-fg-muted">
            Timeout {String(raw.timeout ?? '30s')}. Sandbox memory 512 MiB.
          </p>
          {!alias && (
            <p className="text-fg-muted">
              Map sample input names to runbook values in the step’s with fields in YAML.
            </p>
          )}
        </>
      )}
    </section>
  );
}
