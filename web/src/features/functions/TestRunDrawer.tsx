import { nativeSelectClasses } from '../../ui/primitives/input';
import { dollars } from '../execution/RunnerStep';
import { useId, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ApiError } from '../../api/client';
import { onSessionEnd } from '../../api/session-end';
import { Button, Input, Textarea } from '../../ui/primitives';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '../../ui/primitives/sheet';
import {
  functionApi,
  functionError,
  functionFailureMessage,
  type Issue,
  type TestRequest,
  type TestResult,
} from './api';
import { mapping, type Declarations } from './contract';

const samples = new Map<string, string>();
onSessionEnd(() => samples.clear());

function parseInputs(text: string) {
  try {
    const value: unknown = JSON.parse(text);
    if (mapping(value)) return value;
  } catch {
    // Recover in the JSON editor.
  }
  return null;
}

function initialSample(inputs: Declarations) {
  return JSON.stringify(
    Object.fromEntries(
      Object.entries(inputs).flatMap(([name, field]) =>
        field.default !== undefined ? [[name, field.default]] : [],
      ),
    ),
    null,
    2,
  );
}

function SampleFields({
  schema,
  sample,
  onChange,
}: {
  schema: Declarations;
  sample: Record<string, unknown>;
  onChange: (sample: Record<string, unknown>) => void;
}) {
  return Object.entries(schema).map(([name, declaration]) => {
    const field = declaration;
    const value = sample[name];
    const change = (next: unknown) => {
      const updated = { ...sample };
      if (next === undefined) delete updated[name];
      else updated[name] = next;
      onChange(updated);
    };
    const numeric = field.type === 'number' || field.type === 'integer';
    const structured = ['object', 'list', 'multi_enum'].includes(field.type);
    return (
      <label key={name} className="grid gap-1 text-sm">
        <span>
          {field.title ?? name}{' '}
          <span className="text-fg-muted">
            ({field.type}
            {field.required ? ', required' : ''})
          </span>
        </span>
        {field.description && <span className="text-fg-muted">{field.description}</span>}
        {field.type === 'boolean' || (field.options && !structured) ? (
          <select
            className={nativeSelectClasses}
            value={String(value ?? '')}
            onChange={(event) =>
              change(
                event.target.value === ''
                  ? undefined
                  : field.type === 'boolean'
                    ? event.target.value === 'true'
                    : event.target.value,
              )
            }
          >
            <option value="">Choose a value</option>
            {(field.type === 'boolean' ? ['true', 'false'] : (field.options ?? [])).map(
              (option) => (
                <option key={option}>{option}</option>
              ),
            )}
          </select>
        ) : structured ? (
          <StructuredField key={JSON.stringify(value)} value={value} onChange={change} />
        ) : (
          <Input
            type={numeric ? 'number' : 'text'}
            step={field.type === 'integer' ? 1 : 'any'}
            value={typeof value === 'string' || typeof value === 'number' ? value : ''}
            onChange={(event) =>
              change(
                event.target.value === ''
                  ? undefined
                  : numeric
                    ? event.target.valueAsNumber
                    : event.target.value,
              )
            }
          />
        )}
      </label>
    );
  });
}

function StructuredField({
  value,
  onChange,
}: {
  value: unknown;
  onChange: (value: unknown) => void;
}) {
  const [text, setText] = useState(value === undefined ? '' : JSON.stringify(value));
  const [invalid, setInvalid] = useState(false);
  return (
    <>
      <Input
        value={text}
        onChange={(event) => setText(event.target.value)}
        onBlur={() => {
          try {
            onChange(text ? JSON.parse(text) : undefined);
            setInvalid(false);
          } catch {
            setInvalid(true);
          }
        }}
        aria-invalid={invalid}
      />
      {invalid && <span role="alert">Enter a JSON value.</span>}
    </>
  );
}

export function TestResultDetails({ result }: { result: TestResult }) {
  const blocked = result.blocked_writes ?? [];
  const excluded = result.excluded_connections ?? [];
  const writeDenied = blocked.length > 0 || (result.failure === 'blocked' && excluded.length > 0);
  return (
    <section aria-label="Test result" className="grid gap-3 border-t border-border pt-3 text-sm">
      <h3 className="font-semibold">Test result</h3>
      <p role="status" className="capitalize">
        {result.status}
        {result.duration_ms != null && ` · ${result.duration_ms} ms`}
        {result.exit_code != null && ` · Exit code ${result.exit_code}`}
        {result.cost && ` · Compute ${dollars(result.cost.compute_usd)}`}
      </p>
      {result.detail || result.failure ? (
        <p>
          {result.detail ??
            (result.failure && functionFailureMessage(result.failure).replaceAll('_', ' '))}
        </p>
      ) : null}
      {result.code_digest && (
        <p className="break-all text-xs text-fg-muted">
          Code digest <code>{result.code_digest}</code>
        </p>
      )}
      {result.outputs && !writeDenied && (
        <>
          <h4 className="font-medium">Outputs</h4>
          <pre className="overflow-auto whitespace-pre-wrap">
            {JSON.stringify(result.outputs, null, 2)}
          </pre>
        </>
      )}
      {result.logs?.length ? (
        <>
          <h4 className="font-medium">Redacted logs</h4>
          <pre className="overflow-auto whitespace-pre-wrap">{result.logs.join('\n')}</pre>
        </>
      ) : null}
      {excluded.length > 0 && <p>Excluded connections: {excluded.join(', ')}.</p>}
      {!['queued', 'running'].includes(result.status) && (
        <>
          <h4 className="font-medium">Receipts</h4>
          {writeDenied ? (
            <p>
              Write blocked{blocked.length ? ` for ${blocked.join(', ')}` : ''}. Outcome
              unavailable. A published write requires an operation receipt.
            </p>
          ) : (
            <p>{result.receipt ?? 'No receipt required'}</p>
          )}
        </>
      )}
    </section>
  );
}

export function TestRunDrawer({
  project,
  sampleKey,
  schema,
  draft,
  reason,
  reasonHref,
  onDiagnostics,
}: {
  project: string;
  sampleKey: string;
  schema: Declarations;
  draft: Omit<TestRequest, 'inputs'>;
  reason?: string;
  reasonHref?: string;
  onDiagnostics: (issues: Issue[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const [json, setJson] = useState(false);
  const [text, setText] = useState(() => samples.get(sampleKey) ?? initialSample(schema));
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [prepared, setPrepared] = useState<{
    request: TestRequest;
    preview: TestResult;
    key: string;
  }>();
  const [started, setStarted] = useState<TestResult>();
  const hint = useId();
  const sample = parseInputs(text);
  const test = useQuery({
    queryKey: ['function-test', project, started?.id],
    enabled: open && Boolean(started?.id),
    queryFn: () => functionApi.result(project, started!.id!),
    refetchInterval: (query) => {
      const status = query.state.data?.status;
      return !status || status === 'queued' || status === 'running' ? 1000 : false;
    },
    retry: false,
  });

  function change(text: string) {
    setText(text);
    samples.set(sampleKey, text);
    setPrepared(undefined);
  }

  async function submit(start: boolean) {
    if (!sample || pending || reason) return;
    const request = { ...draft, inputs: sample };
    const same = prepared && JSON.stringify(prepared.request) === JSON.stringify(request);
    setError(null);
    setPending(true);
    try {
      if (start && same) {
        const result = await functionApi.test(project, prepared.request, prepared.key);
        setStarted(result);
        setPrepared(undefined);
      } else {
        setStarted(undefined);
        setPrepared(undefined);
        const preview = await functionApi.test(project, { ...request, preview: true });
        setPrepared({ request, preview, key: crypto.randomUUID() });
      }
      onDiagnostics([]);
    } catch (error) {
      if (error instanceof ApiError) onDiagnostics(error.errors);
      setError(functionError(error));
    } finally {
      setPending(false);
    }
  }

  const reviewed =
    prepared &&
    sample &&
    JSON.stringify(prepared.request) === JSON.stringify({ ...draft, inputs: sample });
  const result = test.data ?? started;
  const running = result?.status === 'queued' || result?.status === 'running';
  return (
    <div className="grid gap-1">
      <div>
        <Button
          variant="secondary"
          aria-describedby={reason ? hint : undefined}
          disabled={Boolean(reason)}
          onClick={() => setOpen(true)}
        >
          Test run
        </Button>
      </div>
      {reason && (
        <p id={hint} className="text-sm text-fg-muted">
          {reason}
          {reasonHref && (
            <>
              {' '}
              <a className="text-accent underline" href={reasonHref}>
                Open project settings
              </a>
            </>
          )}
        </p>
      )}
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent className="overflow-y-auto sm:max-w-lg">
          <SheetHeader>
            <SheetTitle>Test run</SheetTitle>
            <SheetDescription>
              Run the current draft with sample inputs in a native sandbox.
            </SheetDescription>
          </SheetHeader>
          <div className="grid gap-4 p-4">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-semibold">Sample inputs</h3>
              <Button
                size="sm"
                variant="secondary"
                disabled={pending || !sample}
                onClick={() => setJson(!json)}
              >
                {json || !sample ? 'Use form' : 'Edit JSON'}
              </Button>
            </div>
            {json || !sample ? (
              <Textarea
                aria-label="Sample inputs JSON"
                value={text}
                disabled={pending}
                onChange={(event) => change(event.target.value)}
                className="min-h-36 font-mono"
              />
            ) : (
              <fieldset disabled={pending} className="grid gap-3">
                {Object.keys(schema).length === 0 && (
                  <p className="text-sm text-fg-muted">This function has no inputs.</p>
                )}
                <SampleFields
                  schema={schema}
                  sample={sample}
                  onChange={(value) => change(JSON.stringify(value, null, 2))}
                />
              </fieldset>
            )}
            {!sample && <p role="alert">Enter a JSON object for the sample inputs.</p>}
            {reason && <p role="status">{reason}</p>}
            {reviewed && (
              <div className="grid gap-1 text-sm">
                <p>
                  Allowed read connections:{' '}
                  {prepared.preview.eligible_connections?.join(', ') || 'None'}.
                </p>
                <p>
                  Excluded from this test:{' '}
                  {prepared.preview.excluded_connections?.join(', ') || 'None'}.
                </p>
              </div>
            )}
            {error && <p role="alert">{error}</p>}
            {test.isError && (
              <p role="alert">
                {functionError(test.error)}{' '}
                <Button variant="secondary" onClick={() => void test.refetch()}>
                  Retry result
                </Button>
              </p>
            )}
            <div>
              <Button
                disabled={Boolean(reason) || !sample || pending || running}
                onClick={() => void submit(Boolean(reviewed))}
              >
                {pending ? 'Checking…' : reviewed ? 'Start test' : 'Review test inputs'}
              </Button>
            </div>
            {result && <TestResultDetails result={result} />}
          </div>
        </SheetContent>
      </Sheet>
    </div>
  );
}
