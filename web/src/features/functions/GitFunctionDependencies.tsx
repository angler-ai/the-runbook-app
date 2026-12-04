import { useQuery } from '@tanstack/react-query';
import { functionApi, type Pin } from './api';
import { FunctionCode } from './FunctionCode';

export type GitDependencies = {
  functions?: { path: string; version: Pin; previous_head?: Pin | null; source: string }[];
  skills?: { path: string; digest: string; previous_head?: string | null }[];
};

export function GitFunctionDependencies({
  project,
  dependencies,
}: {
  project: string;
  dependencies: GitDependencies;
}) {
  if (!dependencies.functions?.length && !dependencies.skills?.length) return null;
  return (
    <section aria-label="Dependency changes" className="grid gap-3">
      <h2 className="font-semibold">Dependency changes</h2>
      {dependencies.functions?.map((item) => (
        <GitFunction key={item.path} project={project} item={item} />
      ))}
      {dependencies.skills?.map((item) => (
        <div key={item.path} className="rounded-md border border-border p-3">
          <p>{item.path}</p>
          <p className="break-all font-mono text-xs text-fg-muted">
            {item.previous_head ? `${item.previous_head} → ` : ''}
            {item.digest}
          </p>
        </div>
      ))}
    </section>
  );
}

function GitFunction({
  project,
  item,
}: {
  project: string;
  item: NonNullable<GitDependencies['functions']>[number];
}) {
  const before = useQuery({
    queryKey: [...functionApi.key(project), 'git-baseline', item.previous_head?.digest],
    enabled: Boolean(item.previous_head),
    retry: false,
    queryFn: async () => {
      const { items } = await functionApi.list(project);
      const name = items.find(
        ({ entry }) => entry.version.function_id === item.previous_head?.function_id,
      )?.entry.name;
      if (!name || !item.previous_head) throw new Error('Previous source is unavailable.');
      const { version } = await functionApi.get(project, name, item.previous_head.version);
      if (version.entry.version.digest !== item.previous_head.digest)
        throw new Error('Previous source is unavailable.');
      return version.source;
    },
  });
  return (
    <details className="min-w-0 rounded-md border border-border p-3">
      <summary className="cursor-pointer break-words">
        {item.path} · {item.previous_head ? `v${item.previous_head.version} → ` : ''}v
        {item.version.version}
      </summary>
      {before.isFetching ? (
        <p role="status">Loading previous source…</p>
      ) : (
        <>
          {before.isError && (
            <p role="status">Previous source is unavailable. Showing proposed code.</p>
          )}
          <FunctionCode
            source={item.source}
            original={before.data ?? (item.previous_head ? undefined : '')}
            readOnly
            language={item.path.endsWith('.py') ? 'python' : 'typescript'}
          />
        </>
      )}
    </details>
  );
}
