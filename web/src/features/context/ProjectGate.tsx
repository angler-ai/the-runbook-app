import { Link, Outlet } from '@tanstack/react-router';
import { FolderX } from 'lucide-react';
import { EmptyState, ErrorState, Skeleton } from '../../ui/layout';
import { useOrgContext } from './OrgContext';

export function ProjectGate({ projectRef }: { projectRef: string }) {
  const { resolveProject, isLoading, retryProjects } = useOrgContext();
  if (resolveProject(projectRef)) return <Outlet />;
  if (retryProjects)
    return <ErrorState message="Projects could not be loaded." onRetry={retryProjects} />;
  if (isLoading) return <ProjectSkeleton />;
  return <NoSuchProject projectRef={projectRef} />;
}

export function ProjectSkeleton() {
  return (
    <div aria-busy="true" className="grid gap-6">
      <p role="status" className="sr-only">
        Loading project…
      </p>
      <Skeleton className="h-28 w-full" />
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_340px]">
        <Skeleton className="h-64 w-full" />
        <Skeleton className="h-64 w-full" />
      </div>
    </div>
  );
}

/** A project this person cannot see (or that does not exist): say so, and offer theirs. */
function NoSuchProject({ projectRef }: { projectRef: string }) {
  const { projects } = useOrgContext();
  return (
    <div data-slot="home-no-project" className="mx-auto grid w-full max-w-lg gap-4 py-8">
      <EmptyState
        icon={FolderX}
        headingLevel={1}
        title="Project not found, or no access"
        description={`No project “${projectRef}” is visible to you. It may not exist, or you may not be a member.`}
        action={
          projects.length > 0 ? (
            <nav aria-label="Your projects">
              <ul className="grid gap-1 text-sm">
                {projects.map((p) => (
                  <li key={p.id}>
                    <Link
                      to="/p/$project"
                      params={{ project: p.slug }}
                      className="font-medium text-accent hover:text-accent-strong hover:underline"
                    >
                      {p.title}
                    </Link>
                  </li>
                ))}
              </ul>
            </nav>
          ) : (
            <p className="text-sm text-fg-muted">You have no projects in this organization yet.</p>
          )
        }
      />
    </div>
  );
}
