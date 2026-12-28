import { useQueries } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { ApiError } from '../../api/client';
import { runbooksQueryOptions, type useRunbooks } from '../../api/hooks';
import { useOrgContext } from '../context/OrgContext';
import type { TokenView } from './hooks';

export function tokenProject(token: TokenView) {
  return token.project_id ?? token.projects?.[0];
}

/** Share the same paginated catalog as the runbook picker, once per project. */
export function useTokenCatalogs(tokens: TokenView[]) {
  const ids = new Set<string>();
  for (const token of tokens) {
    const project = tokenProject(token);
    if (token.trigger && project) ids.add(project);
  }
  const projects = [...ids];
  const catalogs = useQueries({
    queries: projects.map((id) => ({ ...runbooksQueryOptions(id), retry: false })),
  });
  return new Map(projects.map((id, i) => [id, catalogs[i]]));
}

type Catalog = Pick<ReturnType<typeof useRunbooks>, 'data' | 'error' | 'isPending'>;

function unavailableReason(catalog: Catalog | undefined) {
  if (!catalog) return 'No access to runbook';
  if (catalog.isPending) return 'Loading runbook…';
  if (catalog.error instanceof ApiError) {
    if (catalog.error.status === 403) return 'No access to runbook';
    if (catalog.error.status === 404) return 'Project missing or inaccessible';
  }
  if (catalog.error) return 'Could not load runbook';
  return 'Runbook not found. It may have been deleted.';
}

export function ServiceTokenTrigger({
  binding,
  projectId,
  catalog,
  keepDialogOpen = false,
}: {
  binding: NonNullable<TokenView['trigger']>;
  projectId: string | undefined;
  catalog: Catalog | undefined;
  keepDialogOpen?: boolean;
}) {
  const { resolveProject } = useOrgContext();
  const project = resolveProject(projectId);
  const book = catalog?.error
    ? undefined
    : catalog?.data?.find((row) => row.runbook_id === binding.runbook_id);
  const name = book?.slug || book?.title;
  const label = (name || binding.runbook_id) + '/' + binding.trigger;
  return (
    <span className="block wrap-anywhere font-mono text-xs">
      {name && project && !project.archived ? (
        <Link
          to="/p/$project/runbooks/$rb"
          target={keepDialogOpen ? '_blank' : undefined}
          rel={keepDialogOpen ? 'noopener noreferrer' : undefined}
          params={{ project: project.slug, rb: binding.runbook_id }}
          className="text-accent underline underline-offset-2"
        >
          {label}
        </Link>
      ) : (
        label
      )}
      {book?.archived ? (
        <span className="block font-sans text-fg-muted">Archived runbook</span>
      ) : project?.archived ? (
        <span className="block font-sans text-fg-muted">Archived project</span>
      ) : !name ? (
        <span className="block font-sans text-fg-muted">{unavailableReason(catalog)}</span>
      ) : null}
    </span>
  );
}
