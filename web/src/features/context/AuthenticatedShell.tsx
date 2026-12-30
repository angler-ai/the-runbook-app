// Authenticated shell wiring: the A3 AppShell/SidebarNav with
// the real identity, org/project context, inbox count and sign-out.
import {
  Link,
  Outlet,
  useNavigate,
  useParams,
  useRouter,
  useRouterState,
} from '@tanstack/react-router';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { ApiError } from '../../api/client';
import { endSession, onSessionEnd } from '../../api/session-end';
import { tokenStore } from '../../api/token-store';
import { useExecution, useExecutionDocument, useMe, useRunbooks } from '../../api/hooks';
import { dataSummary } from '../execution/runIdentity';
import { useExecutionSearch } from '../executions/hooks';
import { useFunctionsAvailable } from '../functions/api';
import { useInbox } from '../inbox/hooks';
import { AssistantHost } from '../assistant/AssistantHost';
import { Assistant } from '../assistant/Assistant';
import { PaletteHost } from '../palette/PaletteHost';
import { CreateProjectDialog } from '../admin/CreateProjectDialog';
import { StartRunDialog } from '../start/StartRunDialog';
import {
  Activity,
  CalendarClock,
  BookOpen,
  Braces,
  CircleHelp,
  Database,
  House,
  Inbox,
  Sparkles,
  Webhook,
} from 'lucide-react';
import {
  AppShell,
  BrandMark,
  PageHeader,
  type RenderLinkProps,
  Breadcrumbs,
  ErrorState,
  SidebarNav,
  Skeleton,
  type BreadcrumbItem,
  type SidebarNavItem,
} from '../../ui/layout';
import { AppNavigation } from '../../ui/AppLink';
import { Button } from '../../ui/primitives/button';
import type { ProjectView } from '../../api/hooks';
import { ProjectGate } from './ProjectGate';
import { ProjectSwitcher, UserMenu } from './ShellMenus';
import { WelcomeDialog } from '../profile/WelcomeDialog';
import { signOut, validateMeForSignIn } from '../auth/session';
import { isPartialMe } from '../mfa/hooks';
import { MfaGate } from '../mfa/MfaGate';
import { OrgProvider, useOrgContext } from './OrgContext';
import { pickProject, rememberProject, useLastProject } from './currentProject';

import { useRunnerQuery, useRunnerStatus, type Items } from '../runner/api';
import { RunnerCrumb } from '../runner/RunnerHeader';
import { runnerPageLabels } from '../runner/navigation';
import { runnerRoots } from '../runner/roots';
import { RunnerModeNav, RunnerPageLinks, RunnerSideNav } from '../runner/RunnerSideNav';

function lastWorkspacePage(key: string): string | null {
  try {
    const saved = sessionStorage.getItem(key);
    return saved && /^\/(?![/\\]|runner(?:[/?#]|$))/.test(saved) ? saved : null;
  } catch {
    return null;
  }
}

function RouteTitle({ label }: { label: string }) {
  useEffect(() => {
    const prior = document.title;
    document.title = label ? label + ' · The Runbook' : 'The Runbook';
    return () => {
      document.title = prior;
    };
  }, [label]);
  return null;
}
function ShellChrome({ children }: { children?: ReactNode }) {
  const functions = useFunctionsAvailable();
  const me = useMe();
  const tasks = useInbox();
  const { org, projects } = useOrgContext();
  const params = useParams({ strict: false }) as {
    project?: string;
    exe?: string;
    rb?: string;
    function?: string;
    agent?: string;
    step?: string;
    environment?: string;
    connection?: string;
  };
  const location = useRouterState({ select: (state) => state.location });
  const { pathname } = location;
  const runnerProject =
    pathname.startsWith('/runner') && typeof location.search.project === 'string'
      ? location.search.project
      : undefined;
  const routeProject = params.project ?? runnerProject;
  const orgId = org?.id ?? me.data?.org.id;
  // UI-2: the project never falls back to the first one on pages without
  // `$project` in their URL. A run's page uses the run's own project (the
  // same query the page reads), anything else the last project chosen.
  const executionDocument = useExecutionDocument(params.exe);
  const remembered = useLastProject(orgId);
  const current = pickProject({
    projects,
    route: routeProject,
    execution: params.exe ? executionDocument.data?.header.project_id : undefined,
    remembered,
  });
  const runnerReader = Boolean(me.data?.credential?.scopes?.includes('runner:read'));
  const runner = useRunnerStatus(runnerReader ? orgId : undefined);
  const runnerProviders = useRunnerQuery<Items<{ type: string }>>(runner.data, '/providers');
  const fromPage =
    projects.length > 0 &&
    (Boolean(routeProject && current && [current.id, current.slug].includes(routeProject)) ||
      Boolean(params.exe && current && executionDocument.data?.header.project_id === current.id));
  useEffect(() => {
    if (fromPage && current) rememberProject(orgId, current.slug);
  }, [fromPage, current, orgId]);
  // A run page's breadcrumbs name its runbook and the run (cached with the
  // run page's own read of the run).
  const runId = pathname.startsWith('/x/') ? pathname.split('/')[2] : undefined;
  const runForCrumbs = useExecution(runId);
  const navigate = useNavigate();
  const router = useRouter();
  const [workspaceHref, setWorkspaceHref] = useState(() =>
    pathname.startsWith('/runner') ? null : location.href,
  );
  const workspaceStorageKey = orgId ? `rb.workspace-page.${orgId}` : null;
  useEffect(() => {
    if (workspaceStorageKey && workspaceHref) {
      try {
        sessionStorage.setItem(workspaceStorageKey, workspaceHref);
      } catch {
        // The return link still works until this tab reloads.
      }
    }
  }, [workspaceHref, workspaceStorageKey]);
  useEffect(
    () =>
      router.subscribe('onResolved', ({ toLocation }) => {
        if (!toLocation.pathname.startsWith('/runner')) setWorkspaceHref(toLocation.href);
      }),
    [router],
  );
  // Reuse the last workspace page when the runner URL is reloaded in this tab.
  const storedWorkspace = workspaceStorageKey ? lastWorkspacePage(workspaceStorageKey) : null;
  const queryClient = useQueryClient();
  // Every way out (sign-out, a 401, the refusal below) drops the cache, so
  // the next person never renders from the last one's `me`, inbox or runs.
  useEffect(() => onSessionEnd(() => queryClient.clear()), [queryClient]);
  const [runnerDetail, setRunnerDetail] = useState<string>();
  const [signingOut, setSigningOut] = useState(false);
  const [startOpen, setStartOpen] = useState(false);
  const [createProjectOpen, setCreateProjectOpen] = useState(false);
  const paletteRunbooks = useRunbooks(current?.id);
  const paletteExecutions = useExecutionSearch(current?.id, {
    statuses: [],
    runbook: '',
    tags: [],
  });

  // A restored token must still qualify (F90): it may have gained wide
  // scopes or expired since it was stored in this tab. Cookie sessions carry full scopes.
  const [checkedAt] = useState(() => Date.now());
  const refusal = me.data && tokenStore.get() ? validateMeForSignIn(me.data, checkedAt) : null;
  const refusalKind = refusal?.kind;
  useEffect(() => {
    if (refusalKind) {
      const { pathname, searchStr } = router.state.location;
      endSession();
      void navigate({
        to: '/sign-in',
        search: { reason: 'session-expired', next: pathname + searchStr },
      });
    }
  }, [refusalKind, navigate, router]);

  async function onSignOut() {
    setSigningOut(true);
    const { revoked } = await signOut();
    await navigate({
      to: '/sign-in',
      search: { reason: revoked ? 'signed-out' : 'revoke-failed' },
    });
  }

  if (refusal) {
    return (
      <main className="p-4">
        <p role="status">That session no longer qualifies for the web app. Signing you out…</p>
      </main>
    );
  }
  if (me.isLoading) {
    return (
      <main className="grid gap-3 p-4" aria-busy="true">
        <p role="status" className="sr-only">
          Loading your session…
        </p>
        <Skeleton className="h-8 w-48" />
        <Skeleton className="h-32 w-full max-w-xl" />
      </main>
    );
  }
  // J-3: a partial session (the org requires MFA and this one has none yet)
  // reaches nothing else; verify or enroll here, or sign out.
  if (isPartialMe(me.data)) {
    const { search } = router.state.location as { search: { return_to?: unknown } };
    return (
      <MfaGate
        security={me.data.security}
        returnTo={typeof search.return_to === 'string' ? search.return_to : null}
        signingOut={signingOut}
        onSignOut={() => void onSignOut()}
        onDone={() => void me.refetch()}
      />
    );
  }
  if (me.isError) {
    const error = me.error instanceof ApiError ? me.error : null;
    return (
      <main className="grid gap-4 p-4">
        <ErrorState
          title="Could not load your session"
          message="The session check failed. Retry, or sign out and try another token."
          code={error?.code}
          requestId={error?.requestId ?? undefined}
          onRetry={() => void me.refetch()}
        />
        <p className="text-center">
          <Button variant="secondary" disabled={signingOut} onClick={() => void onSignOut()}>
            Sign out and try another token
          </Button>
        </p>
      </main>
    );
  }

  const inboxCount = tasks.data
    ? // Past the paging cap the count is a lower bound: "1000+" (U20).
      tasks.data.truncated
      ? `${tasks.data.items.length}+`
      : tasks.data.items.length
    : undefined;
  const home = current ? `/p/${current.slug}` : null;
  const runnerCrumbs =
    runner.data?.install_id && pathname.startsWith('/runner/')
      ? runnerRoots(
          runner.data,
          runnerProviders.data?.items.map(({ type }) => type),
        )
      : [];
  const [, , runnerKey, runnerPage] = pathname.split('/');
  const fallback = runnerDetailFallback(pathname);
  const root = runnerCrumbs.find(({ key }) => key === runnerKey);
  const items: SidebarNavItem[] = [];
  if (home)
    items.push({
      id: 'home',
      label: 'Home',
      href: home,
      icon: House,
      active: pathname === home || pathname === home + '/',
    });
  items.push({
    id: 'tasks',
    label: 'Inbox',
    href: '/tasks',
    icon: Inbox,
    active: pathname === '/tasks',
    count: inboxCount,
  });
  if (home) {
    const projectItem = (
      group: string,
      id: keyof typeof PROJECT_ROUTES,
      label: string,
      icon: typeof House,
    ): SidebarNavItem => {
      const href = PROJECT_ROUTES[id].replace('/p/$project', home);
      return {
        group,
        id,
        label,
        href,
        icon,
        active:
          pathname.startsWith(href) ||
          (id === 'executions' && pathname.startsWith('/x/')) ||
          (id === 'functions' && pathname.startsWith(home + '/receipts')),
      };
    };
    items.push(
      projectItem('Run', 'executions', 'Runs', Activity),
      projectItem('Run', 'runbooks', 'Runbooks', BookOpen),
      projectItem('Run', 'schedules', 'Schedules', CalendarClock),
    );
    if (functions) items.push(projectItem('Build', 'functions', 'Functions', Braces));
    items.push(
      projectItem('Build', 'skills', 'Skills', Sparkles),
      projectItem('Build', 'memory', 'Memory', Database),
      projectItem('Build', 'webhooks', 'Webhooks', Webhook),
    );
  }

  const renderNavLink = ({ item, className, children, title }: RenderLinkProps) => {
    if (item.id === 'tasks') {
      return (
        <Link
          to="/tasks"
          title={title}
          className={className}
          aria-current={item.active ? 'page' : undefined}
        >
          {children}
        </Link>
      );
    }
    if (!current) return null;
    const to = projectRoute(item.id);
    if (!to) return null;
    return (
      <Link
        to={to}
        title={title}
        activeOptions={{ exact: true }}
        params={{ project: current.slug }}
        className={className}
        aria-current={item.active ? 'page' : undefined}
      >
        {children}
      </Link>
    );
  };

  const orgTitle = org?.title ?? me.data?.org.title ?? '';
  const projectSwitcher = (compact = false) => (
    <ProjectSwitcher
      compact={compact}
      orgTitle={orgTitle}
      current={current}
      projects={projects}
      onSelect={(slug) => {
        rememberProject(orgId, slug);
        if (root) {
          const detail =
            runnerPage !== 'overview' &&
            Boolean(params.agent || params.step || params.environment || params.connection);
          void navigate({
            to: (detail
              ? `/runner/${encodeURIComponent(root.key)}/${runnerPage}`
              : pathname) as '/',
            search: {
              ...(detail || runnerPage === 'overview' ? {} : location.search),
              project: slug,
            } as never,
          });
        } else {
          const to = switchTarget(pathname, current?.slug, slug);
          if (to) void navigate({ to });
        }
      }}
      onNewProject={() => setCreateProjectOpen(true)}
    />
  );
  const account = (compact = false) => (
    <div className="mt-auto flex h-[52px] shrink-0 items-center justify-center border-t border-border px-2.5">
      <UserMenu
        compact={compact}
        userId={me.data?.user?.id}
        name={me.data?.user?.name ?? 'Signed in'}
        role={me.data?.org.role ?? undefined}
        signingOut={signingOut}
        onSignOut={() => void onSignOut()}
      />
    </div>
  );
  const brand = (
    <Link
      to={current ? '/p/$project' : '/tasks'}
      {...(current ? { params: { project: current.slug } } : {})}
      activeOptions={{ exact: true }}
      className="flex size-11 shrink-0 items-center justify-center rounded-md sm:size-9"
      aria-label={current ? 'The Runbook: home' : 'The Runbook: inbox'}
      title="The Runbook"
    >
      <BrandMark className="size-7" />
    </Link>
  );
  const navigation = (compact = false) => (
    <>
      <SidebarNav compact={compact} ariaLabel="Primary" items={items} renderLink={renderNavLink} />
      {runnerReader && (
        <RunnerSideNav
          compact={compact}
          status={runner.data}
          pathname={pathname}
          project={current?.slug}
        />
      )}
    </>
  );
  const sidebar = (search: ReactNode) => (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-14 shrink-0 items-center border-b border-border pl-2 pr-14 lg:pr-2.5">
        {brand}
        {projectSwitcher()}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2.5 pt-3 pb-4">
        {search && <div className="mb-2.5">{search}</div>}
        {root && runner.data ? (
          <>
            <RunnerModeNav
              status={runner.data}
              roots={runnerCrumbs}
              root={root}
              project={current?.slug}
              back={workspaceHref ?? storedWorkspace ?? home ?? '/tasks'}
            />
            <RunnerPageLinks root={root} page={runnerPage ?? 'overview'} project={current?.slug} />
          </>
        ) : (
          navigation()
        )}
      </div>
      {account()}
    </div>
  );

  const rail = (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-14 shrink-0 items-center justify-center border-b border-border">
        {brand}
      </div>
      <div className="flex min-h-0 flex-1 flex-col items-center gap-2 overflow-y-auto py-3">
        {projectSwitcher(true)}
        {navigation(true)}
      </div>
      {account(true)}
    </div>
  );

  const crumbRun: CrumbRun | undefined = runForCrumbs.data
    ? {
        title: runForCrumbs.data.title,
        runbook_id: runForCrumbs.data.runbook_id,
        runbook_slug: runForCrumbs.data.runbook_slug,
        summary: dataSummary(runForCrumbs.data.inputs) ?? dataSummary(runForCrumbs.data.fields),
      }
    : undefined;

  const runbookId = params.exe
    ? (executionDocument.data?.header.runbook_id ?? crumbRun?.runbook_id)
    : undefined;
  const pageBook = paletteRunbooks.data?.find((book) =>
    runbookId
      ? book.runbook_id === runbookId
      : !!params.rb && (book.runbook_id === params.rb || book.slug === params.rb),
  );
  const crumbs = shellBreadcrumbs(
    pathname,
    current,
    paletteRunbooks.data,
    crumbRun,
    runnerCrumbs,
    params.function,
    runnerDetail,
    location.search.connection,
  );
  return (
    <>
      {!params.exe && (
        <RouteTitle
          label={crumbs
            .map((c) => c.label)
            .reverse()
            .join(' · ')}
        />
      )}
      <WelcomeDialog />
      <AppShell
        className="xl:has-[[data-assistant-trigger][data-state=open]]:pr-[420px]"
        sidebar={sidebar}
        rail={root ? undefined : rail}
        breadcrumbs={
          <Breadcrumbs
            showAncestorsOnMobile={Boolean(root || fallback)}
            items={crumbs}
            renderLink={({ href, className, children }) => (
              <Link to={href} className={className}>
                {children}
              </Link>
            )}
          />
        }
        topBarActions={
          <>
            {orgId && (
              <Assistant
                key={orgId}
                org={orgId}
                navigate={(href) => void navigate({ href })}
                catalog={{
                  projects,
                  scopes: me.data?.credential.scopes ?? [],
                  functions,
                  runner: runner.data,
                  providerTypes: runnerProviders.data?.items.map((p) => p.type),
                }}
                runbookTitle={
                  pageBook?.title ?? pageBook?.slug ?? crumbRun?.runbook_slug ?? undefined
                }
                functionName={params.function}
                agent={
                  params.agent
                    ? { id: params.agent, name: runnerDetail || params.agent }
                    : undefined
                }
                context={{
                  path: pathname,
                  project_id: params.exe
                    ? (executionDocument.data?.header.project_id ?? undefined)
                    : fromPage
                      ? current?.id
                      : undefined,
                  runbook_id: runbookId ?? pageBook?.runbook_id,
                  execution_id: params.exe,
                  step_run_id:
                    params.step ??
                    executionDocument.data?.sections.find(
                      (s) =>
                        s.step_run_id === location.search.step || s.path === location.search.step,
                    )?.step_run_id,
                }}
              />
            )}
            <a
              href="https://docs.therunbook.app/"
              target="_blank"
              rel="noreferrer"
              className="inline-flex size-11 items-center justify-center rounded-md text-fg-muted hover:bg-hover hover:text-fg sm:size-8"
              aria-label="Help (opens in a new tab)"
              title="Help"
            >
              <CircleHelp className="size-[17px]" aria-hidden="true" />
            </a>
          </>
        }
        searchTrigger={
          <PaletteHost
            projectRef={current?.slug}
            scopes={me.data?.credential.scopes ?? []}
            permittedProjects={projects.map((p) => p.slug)}
            runbooks={paletteRunbooks.data ?? []}
            executions={(paletteExecutions.data?.pages[0]?.items ?? []).map((e) => ({
              id: e.id,
              title: e.title,
            }))}
            onStartRun={() => setStartOpen(true)}
          />
        }
      >
        {children ??
          (pathname.startsWith('/p/') && params.project ? (
            <ProjectGate projectRef={params.project} />
          ) : (
            <RunnerCrumb.Provider value={setRunnerDetail}>
              {fallback && !runnerDetail && <PageHeader title={fallback} />}
              <Outlet />
            </RunnerCrumb.Provider>
          ))}
        {current ? (
          <StartRunDialog
            open={startOpen}
            onOpenChange={setStartOpen}
            projectId={current.id}
            projectRef={current.slug}
            runbooks={paletteRunbooks.data ?? []}
          />
        ) : null}
        <CreateProjectDialog open={createProjectOpen} onOpenChange={setCreateProjectOpen} />
      </AppShell>
    </>
  );
}

/**
 * Where the project switcher goes: the same section in the chosen project
 * (Home for pages that belong to one runbook or run), or nowhere on pages
 * outside any project (/tasks), which follow the remembered project.
 */
export function switchTarget(
  pathname: string,
  from: string | undefined,
  to: string,
): string | null {
  if (pathname === '/tasks') return null;
  const base = from ? `/p/${from}` : null;
  if (base && pathname.startsWith(`${base}/schedules`)) return `/p/${to}/schedules`;
  if (base && pathname.startsWith(`${base}/runbooks`)) return `/p/${to}/runbooks`;
  if (base && pathname.startsWith(`${base}/executions`)) return `/p/${to}/executions`;
  if (from && pathname.startsWith(`/runner/agents/${from}`)) return `/runner/agents/${to}`;
  if (base && (pathname.startsWith(`${base}/functions`) || pathname.startsWith(`${base}/receipts`)))
    return `/p/${to}/functions`;
  if (base && pathname.startsWith(`${base}/skills`)) return `/p/${to}/skills`;
  if (base && pathname.startsWith(`${base}/webhooks`)) return `/p/${to}/webhooks`;
  if (base && pathname.startsWith(`${base}/settings`)) return `/p/${to}/settings`;
  return `/p/${to}`;
}

// A detail route needs a heading and parent link even if its query never resolves.
function runnerDetailFallback(pathname: string) {
  const [, section, , page, item, agent] = pathname.split('/');
  if (section !== 'runner' || !item) return;
  if (page === 'agents' && agent) return 'Agent';
  if (page === 'connections') return 'Connection';
  if (page === 'environments') return 'Environment';
  return undefined;
}

/** A catalog row as the breadcrumbs read it. */
interface CrumbRunbook {
  runbook_id: string;
  slug: string;
  title?: string | null;
}

/** A run as its page's breadcrumbs read it. */
export interface CrumbRun {
  title: string;
  runbook_id?: string | null;
  runbook_slug?: string | null;
  /** What tells this run apart ("customer=Northwind Goods"), if anything. */
  summary?: string;
}

/**
 * Where this page sits: project, section, and the page when it is deeper.
 * A runbook's pages name the runbook by its title (from the project's
 * catalog, by ID or slug), or "Runbook" until the catalog loads.
 */
export function shellBreadcrumbs(
  pathname: string,
  project: ProjectView | undefined,
  runbooks: readonly CrumbRunbook[] = [],
  run?: CrumbRun,
  runners: readonly { key: string; title: string }[] = [],
  functionName?: string,
  runnerDetail?: string,
  guidedConnection?: string,
): BreadcrumbItem[] {
  if (pathname === '/tasks') return [{ label: 'Inbox' }];
  if (pathname === '/search') {
    return project
      ? [{ label: project.title, href: `/p/${project.slug}` }, { label: 'Search' }]
      : [{ label: 'Search' }];
  }
  if (pathname === '/runner' || pathname.startsWith('/runner/')) {
    // The runner's name, linking to its root, then the page.
    const [, , key, page] = pathname.split('/');
    const root = runners.find((item) => item.key === key);
    const detail = runnerDetail ?? runnerDetailFallback(pathname);
    if (!root && !detail) return [{ label: 'Runner', href: '/runner' }];
    const base = '/runner/' + (root ? encodeURIComponent(root.key) : key);
    const search = project ? `?project=${encodeURIComponent(project.slug)}` : '';
    return [
      {
        label: root?.title ?? 'Runner',
        href: `${base}/overview${search}`,
      },
      {
        label: runnerPageLabels[page ?? ''] ?? 'Overview',
        ...(detail && {
          href: `${base}/${page}${search}${page === 'agents' && guidedConnection && project ? '&connection=' + encodeURIComponent(guidedConnection) : ''}`,
        }),
      },
      ...(detail ? [{ label: detail }] : []),
    ];
  }
  if (pathname.startsWith('/settings/organization')) {
    return [{ label: 'Settings' }, { label: 'Organization' }];
  }
  if (pathname === '/settings/security') {
    return [{ label: 'Profile', href: '/settings' }, { label: 'Security' }];
  }
  if (pathname === '/settings' || pathname.startsWith('/settings/')) {
    return [{ label: 'Profile' }];
  }
  if (pathname.startsWith('/x/')) {
    // Runs › the runbook › this run, each but the last linked.
    if (!project) return [{ label: run?.title ?? 'Run' }];
    const base = `/p/${project.slug}`;
    const row = run
      ? runbooks.find((r) => r.runbook_id === run.runbook_id || r.slug === run.runbook_slug)
      : undefined;
    const runbookName = row ? row.title || row.slug : run?.runbook_slug;
    const runLabel = !run
      ? 'Run'
      : run.title !== runbookName
        ? run.title
        : run.summary
          ? `Run · ${run.summary}`
          : 'Run';
    return [
      { label: 'Runs', href: `${base}/executions` },
      ...(runbookName
        ? [{ label: runbookName, href: `${base}/runbooks/${row?.runbook_id ?? run?.runbook_slug}` }]
        : []),
      { label: runLabel },
    ];
  }
  if (!project) return [{ label: 'The Runbook' }];
  const base = `/p/${project.slug}`;
  if (pathname === base || pathname === `${base}/`)
    return [{ label: project.title }, { label: 'Home' }];
  const crumbs: BreadcrumbItem[] = [{ label: project.title, href: base }];
  if (pathname.startsWith(`${base}/runbooks/`)) {
    crumbs.push({ label: 'Runbooks', href: `${base}/runbooks` });
    const [ref, page] = pathname.split('/').slice(4);
    // UI-4: the builder's new runbook (the route wins over a runbook slug `new`).
    if (ref === 'new' && !page) {
      crumbs.push({ label: 'New runbook' });
      return crumbs;
    }
    const row = runbooks.find((r) => r.runbook_id === ref || r.slug === ref);
    const name = row ? row.title || row.slug : 'Runbook';
    const sub =
      page === 'runs'
        ? 'Runs'
        : page === 'versions'
          ? 'Versions'
          : page === 'editor'
            ? 'Editor'
            : undefined;
    if (sub) {
      crumbs.push({ label: name, href: `${base}/runbooks/${ref}` });
      crumbs.push({ label: sub });
    } else {
      crumbs.push({ label: name });
    }
  } else if (pathname.startsWith(`${base}/runbooks`)) {
    crumbs.push({ label: 'Runbooks' });
  } else if (pathname.startsWith(`${base}/executions`)) {
    crumbs.push({ label: 'Runs' });
  } else if (pathname.startsWith(`${base}/schedules`)) {
    crumbs.push({ label: 'Schedules' });
  } else if (pathname.startsWith(`${base}/settings`)) {
    crumbs.push({ label: 'Settings' });
  } else if (pathname.startsWith(`${base}/functions`)) {
    crumbs.push(
      functionName ? { label: 'Functions', href: `${base}/functions` } : { label: 'Functions' },
    );
    if (functionName) crumbs.push({ label: functionName });
  } else if (pathname.startsWith(`${base}/publish-proposals`)) {
    const list = `${base}/publish-proposals`;
    if (pathname.startsWith(`${list}/`)) {
      crumbs.push({ label: 'Publication approvals', href: list }, { label: 'Proposal' });
    } else crumbs.push({ label: 'Publication approvals' });
  } else if (pathname.startsWith(`${base}/receipts`)) {
    crumbs.push({ label: 'Operation receipts' });
  } else if (pathname.startsWith(`${base}/skills`)) {
    crumbs.push({ label: 'Skills' });
  } else if (pathname.startsWith(`${base}/webhooks`)) {
    crumbs.push({ label: 'Webhooks' });
  } else if (pathname.startsWith(`${base}/memory`)) {
    crumbs.push({ label: 'Memory' });
  }
  return crumbs;
}

/**
 * Authenticated layout: org context plus the A3 shell. Its page is the
 * route's outlet, or `children` for a page outside the route tree (the
 * signed-in "Page not found", walkthrough #12).
 */
/** Each project nav item's route. An item missing here renders no link
 * (it used to fall through to Webhooks, which sent Memory there). */
const PROJECT_ROUTES = {
  home: '/p/$project',
  runbooks: '/p/$project/runbooks',
  executions: '/p/$project/executions',
  skills: '/p/$project/skills',
  schedules: '/p/$project/schedules',
  functions: '/p/$project/functions',
  webhooks: '/p/$project/webhooks',
  memory: '/p/$project/memory',
} as const;

export function projectRoute(id: string) {
  return (PROJECT_ROUTES as Record<string, (typeof PROJECT_ROUTES)[keyof typeof PROJECT_ROUTES]>)[
    id
  ];
}

export function AuthenticatedShell({ children }: { children?: ReactNode }) {
  const navigate = useNavigate();
  const follow = useCallback((href: string) => void navigate({ href }), [navigate]);
  return (
    <AppNavigation.Provider value={follow}>
      <OrgProvider>
        <AssistantHost>
          <ShellChrome>{children}</ShellChrome>
        </AssistantHost>
      </OrgProvider>
    </AppNavigation.Provider>
  );
}
