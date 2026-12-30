import { useState } from 'react';
import {
  AWS_DEFAULT_SERVICES,
  AWS_SERVICES,
  parseAwsKeys,
} from '../../../../runner/packages/shared/src/aws-services';
import { Input } from '../../ui/primitives/input';
import { FieldError, readText } from './runnerForms';

/** The two inputs behind an `aws-keys` credential's one sealed value. */
export const AWS_KEY_FIELDS = [
  { name: 'access_key_id', label: 'Access key ID' },
  { name: 'secret_access_key', label: 'Secret access key' },
] as const;

/** Both halves as the JSON the vault stores, or '' when neither was entered. */
export function readAwsKeys(fields: FormData, required: boolean): string {
  const [access_key_id, secret_access_key] = AWS_KEY_FIELDS.map(({ name }) =>
    readText(fields, `secret:${name}`),
  );
  if (!required && !access_key_id && !secret_access_key) return '';
  for (const { name, label } of AWS_KEY_FIELDS)
    if (!readText(fields, `secret:${name}`))
      throw new FieldError(`secret:${name}`, `${label} is required.`);
  const value = JSON.stringify({ access_key_id, secret_access_key });
  try {
    parseAwsKeys(value);
  } catch (error) {
    const message = (error as Error).message;
    throw new FieldError(
      /secret access key/.test(message) ? 'secret:secret_access_key' : 'secret:access_key_id',
      `${message.charAt(0).toUpperCase()}${message.slice(1)}.`,
    );
  }
  return value;
}

export function AwsServicesField({ initial }: { initial?: unknown }) {
  const [search, setSearch] = useState('');
  const selected = Array.isArray(initial) ? (initial as string[]) : AWS_DEFAULT_SERVICES;
  const wanted = search.trim().toLowerCase();
  const shown = AWS_SERVICES.filter(({ id, title }) =>
    `${id} ${title}`.toLowerCase().includes(wanted),
  );
  return (
    <fieldset className="grid gap-2 rounded-md border border-border p-3">
      <legend className="px-1 text-sm font-medium">AWS services</legend>
      <Input
        type="search"
        aria-label="Search AWS services"
        placeholder="Search…"
        className="max-w-md"
        value={search}
        onChange={(event) => setSearch(event.target.value)}
      />
      <div className="grid max-h-56 gap-1 overflow-auto sm:grid-cols-2">
        {/* A service the search hides stays in the form, so its choice is kept. */}
        {AWS_SERVICES.map((service) => (
          <label
            key={service.id}
            hidden={!shown.includes(service)}
            className="flex gap-2 text-sm [&[hidden]]:hidden"
          >
            <input
              type="checkbox"
              name="services"
              value={service.id}
              className="accent-accent"
              defaultChecked={selected.includes(service.id)}
            />
            {service.title}
          </label>
        ))}
        {!shown.length && <p className="text-sm text-fg-muted">No matches</p>}
      </div>
      <p className="text-xs text-fg-muted">
        The gateway allows only these services, in these regions. S3 is not supported.
      </p>
    </fieldset>
  );
}
