// Code-based route tree (M1, plan §4; UI-2): /sign-in, /home (lands on the
// current project's Home), /tasks, /p/$project (Home),
// /p/$project/runbooks[/$rb[/{editor,runs,versions}]], /p/$project/executions,
// /x/$exe. There is deliberately no /settings/tokens (§0, F90).
import { ProjectSchedules } from '../features/runbook/Schedules';
import {
  createRootRoute,
  createRoute,
  createRouter,
  useNavigate,
  useRouterState,
  useSearch,
  lazyRouteComponent,
  Link,
  Outlet,
  redirect,
  type RouterHistory,
} from '@tanstack/react-router';
import { registerUnauthorizedHandler } from '../api/client';
import { signedIn, useMe } from '../api/hooks';
import { useEffect, useState } from 'react';
import { signOut } from '../features/auth/session';
import { isPartialMe } from '../features/mfa/hooks';
import { MfaGate } from '../features/mfa/MfaGate';
import { DeviceApprovalPage } from '../features/auth/DeviceApprovalPage';
import { AccountSettingsPage } from '../features/settings/AccountSettingsPage';
import { AccountSecurityPage } from '../features/mfa/AccountSecurityPage';
import { AuthenticatedShell } from '../features/context/AuthenticatedShell';
import { validateExecutionSearch } from '../features/executions/filters';
import { validateRunSearch } from '../features/execution/views';
import {
  ExecutionPage,
  HomeLanding,
  ProjectExecutionsPage,
  ProjectHomePage,
  ProjectRunbooksPage,
  RunbookRunsPage,
  RunbookVersionsPage,
  TasksPage,
} from './pages';
import { validateOverviewSearch } from '../features/runbook/tabs';
import { SearchPage } from '../features/search/SearchPage';
import { SignInPage } from './sign-in';
import { UnsubscribeRoute } from './unsubscribe';
import { validateAnalyticsSearch } from '../features/analytics/filters';
import { auditSearch } from '../features/admin/OrganizationAudit';
import { OrganizationAdminPage } from '../features/admin/OrganizationAdminPage';
import { ProjectSettingsPage } from '../features/admin/ProjectSettingsPage';
import { isSlackOptions, type NewRunbookSearch } from '../features/builder/templates';
import { NotFound } from '../ui/pages';
import { SkillsPage } from '../features/skills/SkillsPage';
import { WebhooksPage } from '../features/webhooks/WebhooksPage';
import { ProjectMemoryPage } from '../features/memory/ProjectMemoryPage';

/**
 * An unknown URL (walkthrough #12). Signed in, it renders inside the app
 * frame (navigation, search, sign-out) with a link back to My tasks;
 * signed out, on its own with a link to sign in.
 */
function NotFoundPage() {
  const isAuthed = signedIn();
  const page = (
    <NotFound
      target={isAuthed ? undefined : { href: '/sign-in', label: 'Go to sign in' }}
      renderLink={({ href, className, children }) => (
        <Link to={href} className={className}>
          {children}
        </Link>
      )}
    />
  );
  if (isAuthed) return <AuthenticatedShell>{page}</AuthenticatedShell>;
  return <main className="p-4">{page}</main>;
}

const publicTitles: Record<string, string> = {
  '/sign-in': 'Sign in',
  '/device': 'Connect device',
  '/unsubscribe': 'Unsubscribe',
  '/home': 'Home',
};
function RootPage() {
  const path = useRouterState({ select: (s) => s.location.pathname });
  useEffect(() => {
    const title = publicTitles[path];
    if (!title) return;
    const previous = document.title;
    document.title = title + ' · The Runbook';
    return () => {
      document.title = previous;
    };
  }, [path]);
  return <Outlet />;
}
const rootRoute = createRootRoute({
  component: RootPage,
  notFoundComponent: NotFoundPage,
});

const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/',
  beforeLoad: () => {
    throw redirect({ to: signedIn() ? '/home' : '/sign-in' });
  },
});

interface SignInSearch {
  cli?: string;
  reason?: string;
  next?: string;
}

const signInRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/sign-in',
  validateSearch: (search: Record<string, unknown>): SignInSearch => ({
    ...(search.cli === '1' ? { cli: '1' } : {}),
    ...(typeof search.reason === 'string' ? { reason: search.reason } : {}),
    ...(typeof search.next === 'string' ? { next: search.next } : {}),
  }),
  beforeLoad: ({ search }) => {
    // A CLI link goes through cookie detection and the first-factor MFA
    // flow, including when this tab previously had a different session.
    if (signedIn() && !search.reason && !search.cli) throw redirect({ to: '/home' });
  },
  component: SignInPage,
});

interface DeviceSearch {
  user_code?: string;
  code?: string;
}

const unsubscribeRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/unsubscribe',
  validateSearch: (search: Record<string, unknown>): { token?: string } => ({
    ...(typeof search.token === 'string' ? { token: search.token } : {}),
  }),
  component: UnsubscribeRoute,
});

const deviceRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/device',
  validateSearch: (search: Record<string, unknown>): DeviceSearch => ({
    ...(typeof search.user_code === 'string' ? { user_code: search.user_code } : {}),
    ...(typeof search.code === 'string' ? { code: search.code } : {}),
  }),
  beforeLoad: ({ location }) => {
    if (!signedIn()) {
      throw redirect({
        to: '/sign-in',
        search: { next: location.pathname + location.searchStr },
      });
    }
  },
  component: DeviceRoutePage,
});

/**
 * J-3: device approval is outside the app shell, so it gates a partial
 * session itself: verify or enroll first, then approve (the approval is a
 * sensitive action, so the step-up prompt may ask again when stale).
 */
function DeviceRoutePage() {
  const me = useMe();
  const navigate = useNavigate();
  const [signingOut, setSigningOut] = useState(false);
  if (isPartialMe(me.data)) {
    return (
      <MfaGate
        security={me.data.security}
        signingOut={signingOut}
        onDone={() => void me.refetch()}
        onSignOut={() => {
          setSigningOut(true);
          void signOut().then(() =>
            navigate({ to: '/sign-in', search: { reason: 'mfa-signed-out' } }),
          );
        }}
      />
    );
  }
  return <DeviceApprovalPage />;
}

const authenticatedRoute = createRoute({
  getParentRoute: () => rootRoute,
  id: '_authenticated',
  beforeLoad: ({ location }) => {
    if (!signedIn()) {
      throw redirect({
        to: '/sign-in',
        search: { next: location.pathname + location.searchStr },
      });
    }
  },
  component: AuthenticatedShell,
});

const searchRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: '/search',
  validateSearch: (search: Record<string, unknown>): { q?: string } => ({
    ...(typeof search.q === 'string' ? { q: search.q } : {}),
  }),
  component: SearchRoutePage,
});

function SearchRoutePage() {
  const navigate = useNavigate();
  const search = useSearch({ strict: false }) as { q?: string };
  return (
    <SearchPage
      initialQuery={search.q ?? ''}
      onQueryChange={(q) => void navigate({ to: '.', search: q ? { q } : {}, replace: true })}
    />
  );
}

const tasksRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: '/tasks',
  component: TasksPage,
});

// UI-2: where sign-in lands. The shell knows the current project only once
// the organization's projects load, so this page forwards to its Home.
const homeLandingRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: '/home',
  component: HomeLanding,
});

const projectHomeRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: '/p/$project',
  component: ProjectHomePage,
});

const projectRunbooksRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: '/p/$project/runbooks',
  component: ProjectRunbooksPage,
});

// UI-2: the runbook's own page, graph first (tabs in `?tab=`).
const runbookIndexRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: '/p/$project/runbooks/$rb',
  validateSearch: validateOverviewSearch,
  // Lazy: the graph and the browser compiler load only with this page.
  component: lazyRouteComponent(() => import('./runbook'), 'RunbookOverviewRoute'),
});

// UI-4: a new runbook in the builder, not saved yet. Its first save creates it.
const newRunbookRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: '/p/$project/runbooks/new',
  validateSearch: (search: Record<string, unknown>): NewRunbookSearch => ({
    ...(isSlackOptions(search.slack) ? { slack: search.slack } : {}),
    ...(typeof search.template === 'string' ? { template: search.template } : {}),
    ...(typeof search.name === 'string' ? { name: search.name } : {}),
    ...(typeof search.id === 'string' ? { id: search.id } : {}),
  }),
  component: lazyRouteComponent(() => import('./editor'), 'NewRunbookRoute'),
});

const runbookEditorRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: '/p/$project/runbooks/$rb/editor',
  // Lazy: Monaco, the graph and the browser compiler load only with the editor.
  component: lazyRouteComponent(() => import('./editor'), 'RunbookEditorRoute'),
});

const runbookRunsRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: '/p/$project/runbooks/$rb/runs',
  validateSearch: validateExecutionSearch,
  component: RunbookRunsPage,
});

const runbookVersionsRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: '/p/$project/runbooks/$rb/versions',
  component: RunbookVersionsPage,
});

const projectSchedulesRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: '/p/$project/schedules',
  component: ProjectSchedules,
});

const projectExecutionsRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: '/p/$project/executions',
  validateSearch: validateExecutionSearch,
  component: ProjectExecutionsPage,
});

const executionRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: '/x/$exe',
  // UI-3: the view (graph, document, steps) is in `?view=`.
  validateSearch: validateRunSearch,
  component: ExecutionPage,
});

const settingsRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: '/settings',
  component: AccountSettingsPage,
});

// J-3: Account › Security. The auth service also sends a partial session
// here with `return_to` to resume an OAuth authorization after the check.
const securitySettingsRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: '/settings/security',
  validateSearch: (search: Record<string, unknown>): { return_to?: string } =>
    typeof search.return_to === 'string' ? { return_to: search.return_to } : {},
  component: SecurityRoutePage,
});

function SecurityRoutePage() {
  const search = useSearch({ strict: false }) as { return_to?: string };
  return <AccountSecurityPage returnTo={search.return_to ?? null} />;
}

const organizationSettingsRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: '/settings/organization',
  validateSearch: (search: Record<string, unknown>) => ({
    ...(typeof search.tab === 'string' ? { tab: search.tab } : {}),
    ...auditSearch(search),
    ...(typeof search.member === 'string' ? { member: search.member } : {}),
    ...(search.tab === 'analytics' ? validateAnalyticsSearch(search) : {}),
  }),
  component: OrganizationSettings,
});

function OrganizationSettings() {
  const search = organizationSettingsRoute.useSearch();
  const navigate = organizationSettingsRoute.useNavigate();
  return (
    <OrganizationAdminPage search={search} onChange={(next) => void navigate({ search: next })} />
  );
}

const runnerSettingsRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: '/settings/organization/runner',
  validateSearch: (search: Record<string, unknown>): { tab?: string; project?: string } => ({
    ...(typeof search.tab === 'string' && { tab: search.tab }),
    ...(typeof search.project === 'string' && { project: search.project }),
  }),
  beforeLoad: ({ search, location }) => {
    const oauth =
      /^oauth-result=([A-Za-z0-9_-]{1,128})\.(connected|confirm-account|test-failed|failed)$/.exec(
        location.hash,
      );
    if (oauth) {
      let connection: string | null = null;
      try {
        connection = sessionStorage.getItem(`runner-connect:${oauth[1]}`);
      } catch {
        /* storage can be unavailable */
      }
      if (connection && /^[A-Za-z0-9_.:-]+$/.test(connection)) {
        throw redirect({
          to: '/runner/connections/$connection',
          params: { connection },
          search: { tab: oauth[2] === 'connected' ? 'tools' : 'connect', project: search.project },
          hash: location.hash,
          replace: true,
        });
      }
    }
    const pages = {
      overview: 'overview',
      providers: 'models',
      mcp: 'connections',
      credentials: 'credentials',
      policy: 'policy',
      audit: 'audit',
      proposals: 'proposals',
    } as const;
    const page =
      (search.tab && Object.hasOwn(pages, search.tab)
        ? pages[search.tab as keyof typeof pages]
        : undefined) ?? (location.hash.startsWith('oauth-') ? 'credentials' : 'overview');
    throw redirect({
      to: `/runner/${page}`,
      search: { project: search.project },
      hash: location.hash,
      replace: true,
    });
  },
});

const runnerSearch = (
  search: Record<string, unknown>,
): { project?: string; agent?: string; connection?: string; tab?: string } => ({
  project: typeof search.project === 'string' ? search.project : undefined,
  agent: typeof search.agent === 'string' ? search.agent : undefined,
  connection: typeof search.connection === 'string' ? search.connection : undefined,
  tab: typeof search.tab === 'string' ? search.tab : undefined,
});
// `/runner` and the pre-runner-root addresses (`/runner/{page}…`) open the
// settings page, which redirects them to the first runner's root.
const runnerIndexRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: '/runner',
  validateSearch: runnerSearch,
  component: lazyRouteComponent(
    () => import('../features/runner/RunnerSettingsPage'),
    'RunnerSettingsPage',
  ),
});

const runnerPages = [
  'overview',
  'connections',
  'models',
  'environments',
  'budgets',
  'policy',
  'agents',
  'credentials',
  'audit',
  'proposals',
  'vaults',
] as const;
const runnerPage = lazyRouteComponent(
  () => import('../features/runner/RunnerSettingsPage'),
  'RunnerSettingsPage',
);
function runnerRoute<const Path extends string>(path: Path) {
  return createRoute({
    getParentRoute: () => authenticatedRoute,
    path,
    component: runnerPage,
    validateSearch: runnerSearch,
  });
}
const runnerConnectionsDetailRoute = runnerRoute('/runner/connections/$connection');
const runnerEnvironmentRoute = runnerRoute('/runner/environments/$environment');
const runnerSectionRoutes = runnerPages.map((page) => runnerRoute(`/runner/${page}` as const));

// One root per runner (design §6.7): /runner/{runner group}/{page}.
const runnerRootRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: '/runner/$runner',
  validateSearch: runnerSearch,
  beforeLoad: ({ params, search, location }) => {
    throw redirect({
      to: '/runner/$runner/overview',
      params: { runner: params.runner },
      search,
      hash: location.hash,
      replace: true,
    });
  },
});
const runnerRootSectionRoutes = runnerPages.map((page) =>
  runnerRoute(`/runner/$runner/${page}` as const),
);
const runnerCostsRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: '/runner/$runner/costs',
  component: runnerPage,
  validateSearch: (search: Record<string, unknown>) => {
    // The shell reserves project for the workspace slug. Analytics takes project IDs.
    const { project: projects, ...filters } = validateAnalyticsSearch({
      ...search,
      project: search.projects,
      runner_group: undefined,
      view: undefined,
      split:
        search.split === 'project' || search.split === 'runner_group' ? undefined : search.split,
    });
    return {
      ...filters,
      projects,
      project: typeof search.project === 'string' ? search.project : undefined,
    };
  },
});
const runnerRootConnectionRoute = runnerRoute('/runner/$runner/connections/$connection');
const runnerRootEnvironmentRoute = runnerRoute('/runner/$runner/environments/$environment');

const gitReviewRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: '/p/$project/git/reviews/$batch',
  component: lazyRouteComponent(() => import('../features/git/GitReviewPage'), 'GitReviewPage'),
});

const projectSettingsRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: '/p/$project/settings',
  component: ProjectSettingsPage,
});

const agentsSearch = runnerSearch;
// Agents live in the Runner section. The project URLs they used to have
// redirect, so links in older emails, notifications and bookmarks still work.
const runnerProjectAgentsRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: '/runner/agents/$project',
  validateSearch: agentsSearch,
  component: runnerPage,
});
const runnerProjectAgentRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: '/runner/agents/$project/$agent',
  validateSearch: agentsSearch,
  component: runnerPage,
});
const runnerRootProjectAgentsRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: '/runner/$runner/agents/$project',
  validateSearch: agentsSearch,
  component: runnerPage,
});
const runnerRootProjectAgentRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: '/runner/$runner/agents/$project/$agent',
  validateSearch: agentsSearch,
  component: runnerPage,
});
const projectAgentsRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: '/p/$project/agents',
  validateSearch: agentsSearch,
  beforeLoad: ({ params, search }) => {
    throw redirect({
      to: '/runner/agents/$project',
      params: { project: params.project },
      search,
      replace: true,
    });
  },
});
const projectAgentRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: '/p/$project/agents/$agent',
  validateSearch: agentsSearch,
  beforeLoad: ({ params, search }) => {
    throw redirect({
      to: '/runner/agents/$project/$agent',
      params: { project: params.project, agent: params.agent },
      search,
      replace: true,
    });
  },
});
const projectTranscriptRedirectRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: '/p/$project/agents/transcripts/$step',
  validateSearch: (search: Record<string, unknown>) => ({
    execution: typeof search.execution === 'string' ? search.execution : undefined,
    claim_id: typeof search.claim_id === 'string' ? search.claim_id : undefined,
  }),
  beforeLoad: ({ params, search }) => {
    throw redirect({
      to: '/runner/agents/$project/transcripts/$step',
      params: { project: params.project, step: params.step },
      search,
      replace: true,
    });
  },
});
function transcriptRoute<const Path extends string>(path: Path) {
  return createRoute({
    getParentRoute: () => authenticatedRoute,
    path,
    validateSearch: (search: Record<string, unknown>) => ({
      execution: typeof search.execution === 'string' ? search.execution : undefined,
      claim_id: typeof search.claim_id === 'string' ? search.claim_id : undefined,
    }),
    component: lazyRouteComponent(
      () => import('../features/agents/TranscriptPage'),
      'TranscriptPage',
    ),
  });
}
const runnerTranscriptRoute = transcriptRoute('/runner/agents/$project/transcripts/$step');
const rootedTranscriptRoute = transcriptRoute('/runner/$runner/agents/$project/transcripts/$step');

const projectSkillsRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: '/p/$project/skills',
  component: SkillsPage,
});

function functionRoute<const Path extends string>(path: Path) {
  return createRoute({
    getParentRoute: () => authenticatedRoute,
    path,
    component: lazyRouteComponent(
      () => import('../features/functions/FunctionsPage'),
      'FunctionRoute',
    ),
  });
}

const functionDetailRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: '/p/$project/functions/$function',
  validateSearch: (
    search: Record<string, unknown>,
  ): {
    version?: number;
    runRange?: '24h' | '7d' | '30d';
    runVersion?: string;
    runStatus?: string;
    runbook?: string;
  } => {
    const raw = search.version;
    const parsed = typeof raw === 'string' ? Number(raw) : typeof raw === 'number' ? raw : NaN;
    return {
      version: Number.isInteger(parsed) && parsed > 0 ? parsed : undefined,
      runRange:
        search.runRange === '24h' || search.runRange === '30d' || search.runRange === '7d'
          ? search.runRange
          : undefined,
      runVersion:
        search.runVersion === 'draft' || Number.isSafeInteger(Number(search.runVersion))
          ? String(search.runVersion)
          : undefined,
      runStatus: typeof search.runStatus === 'string' ? search.runStatus : undefined,
      runbook: typeof search.runbook === 'string' ? search.runbook : undefined,
    };
  },
  component: lazyRouteComponent(
    () => import('../features/functions/FunctionsPage'),
    'FunctionRoute',
  ),
});

const functionRoutes = [
  functionRoute('/p/$project/functions'),
  functionDetailRoute,
  functionRoute('/p/$project/functions/create/$language'),
] as const;

const publishProposalsPage = lazyRouteComponent(
  () => import('../features/functions/PublishProposalsPage'),
  'PublishProposalsPage',
);
const publishProposalsRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: '/p/$project/publish-proposals',
  component: publishProposalsPage,
});
const publishProposalRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: '/p/$project/publish-proposals/$proposal',
  component: publishProposalsPage,
});

const functionReceiptsRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: '/p/$project/receipts',
  validateSearch: (
    search: Record<string, unknown>,
  ): { receipt?: string; state?: string; step?: string } => ({
    receipt: typeof search.receipt === 'string' ? search.receipt : undefined,
    state: typeof search.state === 'string' ? search.state : undefined,
    step: typeof search.step === 'string' ? search.step : undefined,
  }),
  component: lazyRouteComponent(() => import('../features/functions/ReceiptsPage'), 'ReceiptsPage'),
});

const projectWebhooksRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: '/p/$project/webhooks',
  validateSearch: (
    search: Record<string, unknown>,
  ): {
    webhook?: string;
    new?: string;
    review?: string;
    invocation?: string;
    function?: string;
    target?: string;
  } => ({
    ...(typeof search.webhook === 'string' ? { webhook: search.webhook } : {}),
    ...(typeof search.new === 'string' ? { new: search.new } : {}),
    ...(typeof search.review === 'string' ? { review: search.review } : {}),
    ...(typeof search.invocation === 'string' ? { invocation: search.invocation } : {}),
    ...(typeof search.function === 'string' ? { function: search.function } : {}),
    ...(typeof search.target === 'string' ? { target: search.target } : {}),
  }),
  component: WebhooksPage,
});

const projectMemoryRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: '/p/$project/memory',
  component: ProjectMemoryPage,
});
// Dev only: import.meta.env.DEV is statically false in production builds, so this
// branch, the gallery route and the gallery chunk are dropped from dist.
const devRoutes = import.meta.env.DEV
  ? [
      createRoute({
        getParentRoute: () => rootRoute,
        path: '/__gallery',
        component: lazyRouteComponent(() => import('../gallery/GalleryPage')),
      }),
    ]
  : [];

const routeTree = rootRoute.addChildren([
  indexRoute,
  signInRoute,
  unsubscribeRoute,
  deviceRoute,
  authenticatedRoute.addChildren([
    searchRoute,
    tasksRoute,
    homeLandingRoute,
    projectHomeRoute,
    projectRunbooksRoute,
    newRunbookRoute,
    runbookIndexRoute,
    runbookEditorRoute,
    runbookRunsRoute,
    runbookVersionsRoute,
    projectSchedulesRoute,
    projectExecutionsRoute,
    executionRoute,
    settingsRoute,
    securitySettingsRoute,
    organizationSettingsRoute,
    runnerSettingsRoute,
    runnerIndexRoute,
    ...runnerSectionRoutes,
    runnerConnectionsDetailRoute,
    runnerEnvironmentRoute,
    projectSettingsRoute,
    gitReviewRoute,
    projectAgentsRoute,
    projectAgentRoute,
    runnerTranscriptRoute,
    rootedTranscriptRoute,
    runnerProjectAgentsRoute,
    runnerProjectAgentRoute,
    runnerRootRoute,
    ...runnerRootSectionRoutes,
    runnerCostsRoute,
    runnerRootConnectionRoute,
    runnerRootEnvironmentRoute,
    runnerRootProjectAgentsRoute,
    runnerRootProjectAgentRoute,
    projectTranscriptRedirectRoute,
    projectSkillsRoute,
    ...functionRoutes,
    functionReceiptsRoute,
    publishProposalsRoute,
    publishProposalRoute,
    projectWebhooksRoute,
    projectMemoryRoute,
  ]),
  ...devRoutes,
]);

/** `next` for the sign-in page: where the user was, unless already there. */
function nextSearch(location: { pathname: string; searchStr: string }): { next?: string } {
  return location.pathname === '/sign-in' ? {} : { next: location.pathname + location.searchStr };
}

export function createAppRouter(history?: RouterHistory) {
  const appRouter = createRouter({ routeTree, ...(history ? { history } : {}) });
  // A 401 for the current token ends the session, then lands here with
  // the page it interrupted, so signing in again returns there (U14).
  registerUnauthorizedHandler(() => {
    void appRouter.navigate({
      to: '/sign-in',
      search: { reason: 'session-expired', ...nextSearch(appRouter.state.location) },
    });
  });
  return appRouter;
}

export const router = createAppRouter();

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}
