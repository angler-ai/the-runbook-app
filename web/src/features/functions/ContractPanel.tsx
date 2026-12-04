import { useId, useState } from 'react';
import { stringify } from 'yaml';
import { Button, Input } from '../../ui/primitives';
import { selectClasses } from '../runner/runnerForms';
import {
  declarationTypes,
  parseContract,
  type Contract,
  type Declaration,
  type Declarations,
  type Language,
} from './contract';

const directions = ['inputs', 'outputs'] as const;

function Fields({ fields }: { fields: Declarations }) {
  const entries = Object.entries(fields);
  if (!entries.length) return <p className="text-fg-muted">None declared</p>;
  return (
    <dl className="grid gap-1.5">
      {entries.map(([name, field]) => (
        <div key={name}>
          <dt className="break-words font-mono text-xs font-medium">{name}</dt>
          <dd className="text-fg-muted">
            {field.type}
            {field.items ? ` of ${field.items.type}` : ''}
            {field.required ? ' · Required' : ''}
            {field.options?.length ? ` · ${field.options.join(', ')}` : ''}
            {field.description && <p>{field.description}</p>}
            {field.properties && (
              <div className="mt-1 border-l border-border pl-2">
                <Fields fields={field.properties} />
              </div>
            )}
          </dd>
        </div>
      ))}
    </dl>
  );
}

interface DraftField {
  key: number;
  name: string;
  declaration: Declaration;
}

function ContractForm({
  contract,
  language,
  onChange,
  onCancel,
}: {
  contract: Contract;
  language: Language;
  onChange: (value: Contract) => void;
  onCancel: () => void;
}) {
  const formId = useId();
  const [fields, setFields] = useState(() => ({
    inputs: Object.entries(contract.inputs).map(([name, declaration], key) => ({
      key,
      name,
      declaration,
    })),
    outputs: Object.entries(contract.outputs).map(([name, declaration], key) => ({
      key,
      name,
      declaration,
    })),
  }));
  const [connections, setConnections] = useState(contract.connections.join('\n'));
  const [error, setError] = useState('');
  return (
    <form
      className="grid gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        const unique = directions.every(
          (direction) =>
            new Set(fields[direction].map(({ name }) => name.trim())).size ===
            fields[direction].length,
        );
        const declarations = (rows: DraftField[]) =>
          Object.fromEntries(rows.map(({ name, declaration }) => [name.trim(), declaration]));
        const source = stringify({
          inputs: declarations(fields.inputs),
          outputs: declarations(fields.outputs),
          connections: connections.split(/\s+/).filter(Boolean),
        });
        const delimiters = language === 'python' ? ['"""'] : ['*/'];
        const next =
          unique &&
          !delimiters.some((delimiter) => source.includes(delimiter)) &&
          parseContract(source);
        if (next) onChange(next);
        else
          setError(
            'Use unique field and connection names and supply options for enum fields. Check for comment delimiters.',
          );
      }}
    >
      {directions.map((direction) => (
        <fieldset className="grid min-w-0 gap-2" key={direction}>
          <legend className="mb-1 text-sm font-medium capitalize">{direction}</legend>
          {fields[direction].map(({ key, name, declaration }) => {
            const update = (field: Partial<DraftField>) =>
              setFields((current) => ({
                ...current,
                [direction]: current[direction].map((row) =>
                  row.key === key ? { ...row, ...field } : row,
                ),
              }));
            return (
              <div key={key} className="grid gap-1.5 rounded-md border border-border p-2 text-xs">
                <label className="grid gap-1" htmlFor={`${formId}-${direction}-${key}-name`}>
                  Name
                  <Input
                    id={`${formId}-${direction}-${key}-name`}
                    required
                    pattern=".*[^ ].*"
                    value={name}
                    onChange={(event) => update({ name: event.target.value })}
                  />
                </label>
                <label className="grid gap-1">
                  Type
                  <select
                    className={selectClasses}
                    value={declaration.type}
                    onChange={(event) => {
                      const type = event.target.value;
                      update({
                        declaration: {
                          type,
                          required: declaration.required,
                          title: declaration.title,
                          description: declaration.description,
                          ...(type === 'list' ? { items: { type: 'string' } } : {}),
                          ...(type === 'enum' || type === 'multi_enum' ? { options: [] } : {}),
                        },
                      });
                    }}
                  >
                    {declarationTypes.map((type) => (
                      <option key={type}>{type}</option>
                    ))}
                  </select>
                </label>
                {declaration.options && (
                  <label className="grid gap-1" htmlFor={`${formId}-${direction}-${key}-options`}>
                    Options (comma separated)
                    <Input
                      id={`${formId}-${direction}-${key}-options`}
                      defaultValue={declaration.options.join(', ')}
                      onChange={(event) =>
                        update({
                          declaration: {
                            ...declaration,
                            options: event.target.value
                              .split(',')
                              .map((value) => value.trim())
                              .filter(Boolean),
                          },
                        })
                      }
                    />
                  </label>
                )}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label className="flex items-center gap-1">
                    <input
                      type="checkbox"
                      checked={Boolean(declaration.required)}
                      onChange={(event) =>
                        update({ declaration: { ...declaration, required: event.target.checked } })
                      }
                    />
                    Required
                  </label>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() =>
                      setFields((current) => ({
                        ...current,
                        [direction]: current[direction].filter((row) => row.key !== key),
                      }))
                    }
                  >
                    Remove
                  </Button>
                </div>
              </div>
            );
          })}
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() =>
              setFields((current) => ({
                ...current,
                [direction]: [
                  ...current[direction],
                  {
                    key: (current[direction].at(-1)?.key ?? -1) + 1,
                    name: '',
                    declaration: { type: 'string' },
                  },
                ],
              }))
            }
          >
            Add {direction === 'inputs' ? 'input' : 'output'}
          </Button>
        </fieldset>
      ))}
      <label className="grid gap-1 text-sm">
        Connections (one per line)
        <textarea
          className="rounded-md border border-border bg-surface p-2 font-mono text-xs"
          value={connections}
          onChange={(event) => setConnections(event.target.value)}
        />
      </label>
      {error && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button type="submit">Apply contract</Button>
        <Button type="button" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

export function ContractPanel({
  contract,
  language,
  onChange,
}: {
  contract: Contract | null;
  language: Language;
  onChange?: (contract: Contract) => void;
}) {
  const [editing, setEditing] = useState(false);
  return (
    <section
      aria-label="Function contract"
      className="grid gap-3 border-t border-border pt-3 text-sm"
    >
      <h2 className="font-semibold">Contract</h2>
      {!contract ? (
        <p role="alert">Fix the contract in the source. Include inputs, outputs and connections.</p>
      ) : editing && onChange ? (
        <ContractForm
          contract={contract}
          language={language}
          onCancel={() => setEditing(false)}
          onChange={(next) => {
            onChange(next);
            setEditing(false);
          }}
        />
      ) : (
        <>
          {directions.map((key) => (
            <div key={key}>
              <h3 className="font-medium capitalize">{key}</h3>
              <Fields fields={contract[key]} />
            </div>
          ))}
          <div>
            <h3 className="font-medium">Connections</h3>
            {contract.connections.length ? (
              <ul className="font-mono text-xs text-fg-muted">
                {contract.connections.map((name) => (
                  <li key={name} className="break-words">
                    {name}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-fg-muted">None declared</p>
            )}
          </div>
          {onChange && (
            <Button variant="secondary" onClick={() => setEditing(true)}>
              Edit contract
            </Button>
          )}
        </>
      )}
    </section>
  );
}
