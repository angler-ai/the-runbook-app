import { ChevronDown } from 'lucide-react';
import { sentenceCase } from '../runner/presentation';
import { identifier, useActionName } from './actionNames';
import type { Action } from './types';

type Field = { label: string; value: unknown };

function structured(value: string): unknown {
  if (/^\s*[[{]/.test(value)) {
    try {
      const parsed: unknown = JSON.parse(value);
      // Never round an identifier or amount in the confirmation preview.
      if (JSON.stringify(parsed) === value) return parsed;
    } catch {
      // A literal string can also begin with a bracket.
    }
  }
  return value;
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

// The server sends the publication review as a single serialized field.
export function actionDetails(action: Action) {
  const fields: Field[] = [];
  const warnings: Field[] = [];
  let invalid = false;
  function add(label: string, value: unknown) {
    const warning = /^(warnings?|diagnostics)$/i.test(label);
    if (
      warning &&
      action.tool === 'publish_runbook' &&
      (value == null || (Array.isArray(value) && !value.length))
    )
      return;
    (warning && action.tool === 'publish_runbook' ? warnings : fields).push({ label, value });
  }
  for (const field of action.fields) {
    const value = structured(field.value);
    if (action.tool === 'publish_runbook' && field.label === 'Publication review') {
      if (record(value)) {
        for (const [label, item] of Object.entries(value)) add(label, item);
        continue;
      }
      invalid = true;
    }
    const label =
      action.tool === 'save_runbook_draft' && field.label === 'expected_revision'
        ? 'Based on revision'
        : field.label;
    add(label, value);
  }
  return { fields, warnings, invalid };
}

function Value({ value }: { value: unknown }) {
  if (typeof value !== 'object' || value === null)
    return <>{value === '' ? '""' : String(value)}</>;
  return (
    <pre className="font-mono text-xs whitespace-pre-wrap wrap-anywhere">
      {JSON.stringify(value, null, 2)}
    </pre>
  );
}

function Details({ value }: { value: unknown }) {
  if (record(value) && Object.keys(value).length)
    return (
      <dl className="grid gap-1">
        {Object.entries(value).map(([key, item]) => (
          <div key={key} className="flex flex-wrap justify-between gap-x-3">
            <dt>{key}</dt>
            <dd className="font-mono text-xs leading-5">
              <Value value={item} />
            </dd>
          </div>
        ))}
      </dl>
    );
  if (Array.isArray(value) && value.length)
    return (
      <ul className="grid list-disc gap-1 pl-4">
        {value.map((item, i) => (
          <li key={i}>
            <Value value={item} />
          </li>
        ))}
      </ul>
    );
  return <Value value={value} />;
}

function Identifier({
  action,
  kind,
  id,
}: {
  action: Action;
  kind: NonNullable<ReturnType<typeof identifier>>;
  id: string;
}) {
  const name = useActionName(action, kind, id);
  if (!name?.trim() || name === id) return <>{id}</>;
  return (
    <details className="group/id">
      <summary
        aria-label={`${name}, ${kind.toLowerCase()} ID`}
        className="flex cursor-pointer list-none items-center gap-1 rounded-sm focus-visible:outline-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden"
      >
        <span className="min-w-0">{name}</span>
        <ChevronDown
          aria-hidden
          className="size-3.5 shrink-0 text-fg-muted group-open/id:rotate-180"
        />
      </summary>
      <code className="mt-1 block text-xs text-fg-muted">{id}</code>
    </details>
  );
}

export function ActionFields({
  action,
  fields,
  warning = false,
}: {
  action?: Action;
  fields: Field[];
  warning?: boolean;
}) {
  return (
    <dl className="grid min-w-0 grid-cols-[42%_minmax(0,1fr)] gap-2">
      {fields.map(({ label, value }, i) => {
        // Output names are exact keys. Keep JSON types visible even for
        // nested values, including quotes around strings.
        const output = label.startsWith('Output · ');
        const kind = identifier(label);
        const stacked = warning || typeof value === 'object' || String(value).includes('\n');
        return (
          <div key={i} className={stacked ? 'col-span-2 grid min-w-0 gap-1' : 'contents'}>
            <dt className={warning ? 'font-medium' : 'text-fg-muted'}>
              {output ? label : (kind ?? sentenceCase(label))}
            </dt>
            <dd className="min-w-0 whitespace-pre-wrap">
              {kind && action && typeof value === 'string' ? (
                <Identifier action={action} kind={kind} id={value} />
              ) : output ? (
                <Value value={value} />
              ) : (
                <Details value={value} />
              )}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

// Some MCP tools return a JSON line followed by instructions for the model.
// Keep the original response available, including any diagnostics.
export function ActionResult({ action }: { action: Action }) {
  const text = action.result?.text;
  if (!text) return null;
  const result = structured(text.split('\n', 1)[0] ?? '');
  if (!record(result)) return <p className="mt-1 whitespace-pre-wrap text-sm">{text}</p>;
  let summary;
  if (
    action.status === 'failed' &&
    record(result.error) &&
    result.error.code === 'auth.scope_missing'
  ) {
    summary =
      'You don’t have permission to make this change. Ask a project administrator for access.';
  } else if (
    action.tool === 'save_runbook_draft' &&
    action.status === 'succeeded' &&
    typeof result.revision === 'number' &&
    Array.isArray(result.diagnostics) &&
    result.diagnostics.length === 0
  ) {
    summary = `Saved draft revision ${result.revision}. The published version hasn’t changed.`;
  } else return <p className="mt-1 whitespace-pre-wrap text-sm">{text}</p>;
  return (
    <>
      <p className="mt-1 text-sm">{summary}</p>
      <details className="mt-2 text-xs text-fg-muted">
        <summary className="cursor-pointer">Response details</summary>
        <pre className="mt-2 whitespace-pre-wrap">{text}</pre>
      </details>
    </>
  );
}
