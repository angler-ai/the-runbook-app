import { profiles, type Language } from './contract';
import type { Environment } from './api';

export function RuntimeFields({
  language,
  runtime,
  environment,
  environments,
  readOnly,
  onRuntime,
  onEnvironment,
}: {
  language: Language;
  runtime: string;
  environment: string;
  environments: Environment[];
  readOnly?: boolean;
  onRuntime: (runtime: string) => void;
  onEnvironment: (environment: string) => void;
}) {
  const options = environments.filter(
    (item) => item.pin.profile === runtime && item.status !== 'retired',
  );
  const selected = environments.find((item) => item.name === (environment || runtime));
  return (
    <div className="grid gap-2 text-sm">
      <label className="grid gap-1">
        Runtime
        <select
          disabled={readOnly}
          className="rounded-md border border-border bg-surface px-2 py-1.5"
          value={runtime}
          onChange={(event) => onRuntime(event.target.value)}
        >
          {profiles(language).map((profile, index) => (
            <option key={profile} value={profile}>
              {profile}
              {index === 0 ? ' (default)' : ''}
            </option>
          ))}
        </select>
      </label>
      <label className="grid gap-1">
        Environment
        <select
          disabled={readOnly}
          className="rounded-md border border-border bg-surface px-2 py-1.5"
          value={environment}
          onChange={(event) => onEnvironment(event.target.value)}
        >
          <option value="">Built-in Environment</option>
          {environment && !options.some(({ name }) => name === environment) && (
            <option value={environment}>{environment} (unavailable)</option>
          )}
          {options
            .filter(({ name }) => name !== runtime)
            .map((item) => (
              <option value={item.name} key={item.name}>
                {item.name}
                {item.status === 'deprecated' ? ' (deprecated)' : ''}
              </option>
            ))}
        </select>
      </label>
      {selected && (
        <p className="text-fg-muted">
          Interpreter {selected.pin.release}, Environment v{selected.pin.environment_version}
        </p>
      )}
      {selected?.status === 'deprecated' && (
        <p role="status">
          Deprecated.{selected.replacement && ` Use ${selected.replacement}.`}
          {selected.removal_at && ` Planned removal ${selected.removal_at}.`}
        </p>
      )}
      {selected?.status === 'retired' && (
        <p role="status">Environment image retired. Select a supported image.</p>
      )}
    </div>
  );
}
