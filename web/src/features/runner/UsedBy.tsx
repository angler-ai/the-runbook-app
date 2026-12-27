import { supportsRunner06, runnerError, useRunnerQuery, type RunnerStatus } from './api';

export function UsedBy({ status, path }: { status: RunnerStatus; path: string }) {
  const supported = supportsRunner06(status.version);
  const query = useRunnerQuery<{ names: string[]; hidden: number }>(
    status,
    path + '?used_by=true',
    supported,
  );
  if (!supported) return <p>Upgrade the runner to 0.6.0 or later to check usage.</p>;
  if (query.error) return <p role="alert">{runnerError(query.error)}</p>;
  const data = query.data;
  if (data && !Array.isArray(data.names))
    return <p>Upgrade the runner to 0.6.0 or later to check usage.</p>;
  if (!data?.names) return <p role="status">Checking usage…</p>;
  return (
    <div className="max-h-48 overflow-auto break-words text-sm">
      <strong>Used by</strong>
      <ul>
        {data.names.map((name, index) => (
          <li key={index}>{name}</li>
        ))}
      </ul>
      {data.hidden > 0 && <p>{data.hidden} more without read access</p>}
      {!data.hidden && !data.names.length && <p>No current references found.</p>}
    </div>
  );
}
