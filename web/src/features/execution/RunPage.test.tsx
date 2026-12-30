// UI-3: the run page's Graph and Document views, the live overlay (mock
// SSE), the side panel, iterations, take-over (LANG7) and edge states.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
  useNavigate,
  useParams,
  useSearch,
} from '@tanstack/react-router';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Schemas } from '../../api/client';
import { tokenStore } from '../../api/token-store';
import { server } from '../../test/msw/server';
import { expectNoAxeViolations } from '../../test/axe';
import type { Outline } from '../../ui/types';
import releaseTrainJson from '../../ui/graph/fixtures/release-train.outline.json';
import { OrgProvider } from '../context/OrgContext';
import type { CompilerBackend } from '../compile/useCompiler';
import { ExecutionDocumentPage } from './ExecutionDocumentPage';
import { forgetLiveResumePoints } from './live';
import { validateRunSearch, type RunSearch } from './views';
import {
  failedInPreflight,
  midRollout,
  RIVER,
  riley,
  RUN_ID,
  stepRun,
  waitingOnApproval,
} from './fixtures/runs';

type Doc = Schemas['ExecutionDocumentView'];
type Section = Schemas['StepSection'];
const outline = releaseTrainJson as Outline;

afterEach(() => {
  forgetLiveResumePoints();
  tokenStore.clear();
  sessionStorage.clear();
});

const compiler: CompilerBackend = {
  validate: async () => ({ diagnostics: [], step_budget: 1 }),
  outline: async () => ({ outline, diagnostics: [] }),
  describe: async () => ({ runbook: null, diagnostics: [] }),
};

const me = {
  user: { id: RIVER, name: 'Riley Chen', email: 'riley@example.test' },
  org: { id: 'org_1', title: 'Acme' },
  credential: {
    kind: 'pat',
    scopes: ['runbooks:read', 'executions:read', 'executions:act', 'executions:start'],
  },
  teams: [{ id: 'team_oncall', slug: 'oncall', title: 'On-call' }],
};

/** A live stream the test writes events into. */
function controllableStream() {
  const encoder = new TextEncoder();
  let push: (text: string) => void = () => {};
  const stream = () =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        push = (text) => controller.enqueue(encoder.encode(text));
        controller.enqueue(encoder.encode(': keep-alive\n\n'));
      },
    });
  return {
    stream,
    send: (id: number, event: string) => push(`id: ${id}\nevent: ${event}\ndata: {}\n\n`),
  };
}

interface Options {
  meta?: Partial<Schemas['MetaView']>;
  sourceStatus?: number;
  logs?: string[];
  /** Called with each claim body (a take-over is a claim with `take_over: true`). */
  onClaim?: (body: unknown) => void;
  /** Step runs the human resume brief lists as people's work. */
  humanReady?: string[];
  stream?: () => ReadableStream<Uint8Array>;
}

function handlers(doc: () => Doc, options: Options = {}) {
  return [
    http.get('*/v1/me', () => HttpResponse.json(me)),
    http.get('*/v1/meta', () =>
      HttpResponse.json({
        version: '0.0.0',
        schema: {},
        capabilities: {},
        limits: { max_request_bytes: 1 },
        ...options.meta,
      }),
    ),
    http.get('*/v1/projects/:p/members', () =>
      HttpResponse.json({ items: [{ user_id: RIVER, role: 'operator' }], next_cursor: null }),
    ),
    http.get('*/v1/orgs', () =>
      HttpResponse.json({ items: [{ id: 'org_1', title: 'Acme' }], next_cursor: null }),
    ),
    http.get('*/v1/orgs/:org/projects', () =>
      HttpResponse.json({
        items: [{ id: 'prj_1', org_id: 'org_1', slug: 'ops', title: 'Platform Ops' }],
        next_cursor: null,
      }),
    ),
    http.get('*/v1/orgs/:org/users', () =>
      HttpResponse.json({ items: [{ id: RIVER, name: 'Riley Chen' }], next_cursor: null }),
    ),
    http.get('*/v1/orgs/:org/teams', () =>
      HttpResponse.json({
        items: [{ id: 'team_oncall', slug: 'oncall', title: 'On-call' }],
        next_cursor: null,
      }),
    ),
    http.get('*/v1/me/tasks', () => HttpResponse.json({ items: [], next_cursor: null })),
    http.get('*/v1/runbooks/:rb', () =>
      HttpResponse.json({ runbook_id: 'rb_release', slug: 'release-train', latest_version: 2 }),
    ),
    http.get('*/v1/runbooks/:rb/versions/:v', () =>
      options.sourceStatus
        ? HttpResponse.json(
            { code: 'auth.forbidden', title: 'Forbidden' },
            { status: options.sourceStatus },
          )
        : HttpResponse.json({ source: 'kind: Runbook # release train' }),
    ),
    http.get('*/v1/executions/:exe/next', () =>
      HttpResponse.json({
        execution_id: RUN_ID,
        schema_revision: 1,
        comments: [],
        completed_steps: [],
        decisions: [],
        next_action: { kind: 'wait' },
        ready_work: (options.humanReady ?? []).map((sr) => ({
          step_run_id: sr,
          path: sr,
          title: sr,
          actor_kind: 'human',
        })),
      }),
    ),
    http.get('*/v1/executions/:exe/report', () => HttpResponse.json(doc())),
    http.get('*/v1/executions/:exe', ({ params }) =>
      HttpResponse.json({ ...doc().header, id: params.exe, status: 'succeeded' }),
    ),
    http.get('*/v1/step-runs/:sr/logs', () =>
      HttpResponse.json({
        lines: (options.logs ?? []).map((line, i) => ({ line, seq: i + 1 })),
        has_more: false,
        next_cursor: String(options.logs?.length ?? 0),
      }),
    ),
    http.post('*/v1/step-runs/:sr/claim', async ({ request }) => {
      options.onClaim?.(await request.json());
      return HttpResponse.json({ id: 'clm_taken', generation: 2 });
    }),
    http.get(
      '*/v1/executions/:exe/events',
      () =>
        new HttpResponse(options.stream ? options.stream() : new ReadableStream({ start() {} }), {
          headers: { 'Content-Type': 'text/event-stream' },
        }),
    ),
  ];
}

function renderRun(path: string, doc: () => Doc, options: Options = {}) {
  return renderRunWith(path, doc, options);
}

function renderRunWith(
  path: string,
  doc: () => Doc,
  options: Options & { compiler?: CompilerBackend } = {},
) {
  server.use(...handlers(doc, options));
  tokenStore.set('trb_pat_good');
  const root = createRootRoute({
    component: () => (
      <main>
        <Outlet />
      </main>
    ),
  });
  function Page() {
    const { exe } = useParams({ strict: false }) as { exe: string };
    const search = useSearch({ strict: false }) as RunSearch;
    const navigate = useNavigate();
    return (
      <ExecutionDocumentPage
        executionId={exe}
        deepLinkedStep={search.step}
        view={search.view ?? 'graph'}
        onViewChange={(view) =>
          void navigate({ to: '.', search: view === 'graph' ? {} : { view }, replace: true })
        }
        compiler={options.compiler ?? compiler}
      />
    );
  }
  const page = createRoute({
    getParentRoute: () => root,
    path: '/x/$exe',
    validateSearch: validateRunSearch,
    component: Page,
  });
  const receipts = createRoute({
    getParentRoute: () => root,
    path: '/p/$project/receipts',
    validateSearch: (search: Record<string, unknown>) => ({ step: String(search.step ?? '') }),
  });
  const functions = createRoute({
    getParentRoute: () => root,
    path: '/p/$project/functions/$function',
    validateSearch: (search: Record<string, unknown>) => {
      const parsed = typeof search.version === 'string' ? Number(search.version) : NaN;
      return Number.isInteger(parsed) && parsed > 0 ? { version: parsed } : {};
    },
  });
  const router = createRouter({
    routeTree: root.addChildren([page, receipts, functions]),
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const utils = render(
    <QueryClientProvider client={client}>
      <OrgProvider>
        <RouterProvider router={router} />
      </OrgProvider>
    </QueryClientProvider>,
  );
  return { router, client, ...utils };
}

// React Flow keeps nodes hidden until measured (never, in jsdom): query
// cards by their data hooks.
async function card(id: string): Promise<HTMLElement> {
  return waitFor(() => {
    const el = document.querySelector<HTMLElement>(`[data-node-id="${id}"]`);
    if (!el) throw new Error(`no card ${id}`);
    return el;
  });
}

/** The low-risk release with us-west's health check ready for an agent (no claim). */
function readyAgentCheck(edit?: (section: Section, doc: Doc) => void): () => Doc {
  return () => {
    const doc = midRollout();
    const health = doc.sections.find((s) => s.path === 'rollout[1].settle#1.region_health')!;
    health.status = 'ready';
    delete health.actor;
    const step = doc.header.steps.find((s) => s.id === health.step_run_id)!;
    step.status = 'ready';
    step.claim = null;
    step.actor = null;
    edit?.(health, doc);
    return doc;
  };
}

/** Open us-west's health check in the side panel. */
async function openPanel(): Promise<HTMLElement> {
  fireEvent.click(within(await card('region_health')).getByRole('button', { name: /error rate/i }));
  return screen.findByRole('complementary', { name: 'Step details' });
}

describe('the live execution graph', () => {
  it('opens on the graph with each step run’s state over the runbook', async () => {
    renderRun(`/x/${RUN_ID}`, waitingOnApproval);
    expect(
      await screen.findByRole('heading', { level: 1, name: /release v2026\.11\.14/i }),
    ).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Graph', selected: true })).toBeInTheDocument();
    const changelog = await card('changelog');
    expect(changelog).toHaveAttribute('data-state', 'succeeded');
    expect(within(changelog).getByText('Pass')).toBeInTheDocument();
    expect(within(changelog).getByText(/release-agent · claude-sonnet/)).toBeInTheDocument();
    const cab = await card('cab_review');
    expect(cab).toHaveAttribute('data-state', 'waiting');
    expect(cab).toHaveAttribute('data-current', 'true');
    expect(within(cab).getByText('Approval · team oncall')).toBeInTheDocument();
    // The branches the risk switch did not take are dimmed; catch and
    // finally have not run.
    expect(await card('lead_signoff')).toHaveAttribute('data-dimmed', 'true');
    expect(within(await card('lead_signoff')).getByText('Not taken')).toBeInTheDocument();
    expect(await card('preflight_failed')).toHaveAttribute('data-dimmed', 'true');
    expect(await card('retro_notes')).toHaveAttribute('data-dimmed', 'true');
    expect(await card('hold_if_rejected')).not.toHaveAttribute('data-dimmed');
    // The header: runbook and version, progress, who started it.
    expect(screen.getByRole('link', { name: 'release-train' })).toHaveAttribute(
      'href',
      '/p/ops/runbooks/rb_release',
    );
    expect(await screen.findByText('Older version · latest is v2')).toBeInTheDocument();
    expect(screen.getByRole('progressbar', { name: '1 of 7 steps done' })).toBeInTheDocument();
    const details = await screen.findByRole('region', { name: 'Details' });
    expect(details).toHaveTextContent('v1');
    expect(details).toHaveTextContent(/Started by\s*Riley Chen/);
  });

  it('queries step receipts by project ID and links to the project slug', async () => {
    const doc = waitingOnApproval();
    const section = doc.sections.find((item) => item.path === 'preflight')!;
    const filters: (string | null)[] = [];
    server.use(
      http.get('*/v1/projects/prj_1/function-receipts', ({ request }) => {
        filters.push(new URL(request.url).searchParams.get('step_run_id'));
        return HttpResponse.json({ items: [] });
      }),
    );
    renderRunWith(`/x/${RUN_ID}`, () => doc, {
      meta: { capabilities: { functions: true } },
      compiler: {
        ...compiler,
        outline: async () => ({
          outline: {
            ...outline,
            steps: outline.steps.map((node) =>
              node.id === 'preflight' ? { ...node, function: { runtime: 'python' } } : node,
            ),
          },
          diagnostics: [],
        }),
      },
    });
    fireEvent.click(
      within(await card('preflight')).getByRole('button', { name: /^Preflight, Function step,/i }),
    );
    expect(
      await screen.findByRole('link', { name: 'Find receipts for this step' }),
    ).toHaveAttribute('href', `/p/ops/receipts?step=${section.step_run_id}`);
    await waitFor(() => expect(filters).toEqual([section.step_run_id]));
  });

  it('links a function step to the pinned version that ran', async () => {
    const digest = 'sha256:' + 'b'.repeat(64);
    server.use(
      http.get('*/v1/projects/prj_1/functions', () =>
        HttpResponse.json({
          items: [
            {
              entry: {
                name: 'reply',
                reference: 'functions/reply.py',
                family: 'python',
                version: { function_id: 'fn_reply', version: 3, digest: 'a'.repeat(64) },
              },
              author: { kind: 'human', user_id: RIVER },
              created_at_ms: 1,
            },
          ],
        }),
      ),
      http.get('*/v1/projects/prj_1/function-receipts', () =>
        HttpResponse.json({ items: [] }),
      ),
    );
    renderRunWith(`/x/${RUN_ID}`, () => {
      const doc = waitingOnApproval();
      const section = doc.sections.find((item) => item.path === 'preflight')!;
      const step = doc.header.steps.find((item) => item.id === section.step_run_id)!;
      step.function = {
        environment: {
          environment_id: 'tools-node',
          environment_version: 4,
          profile: 'node@26',
          release: '26.8.1',
          image_digest: digest,
        },
        environment_name: 'Incident tools',
        version: { function_id: 'fn_reply', version: 3, digest: 'a'.repeat(64) },
        source_digest: 'a'.repeat(64),
      };
      return doc;
    }, {
      meta: { capabilities: { functions: true } },
      compiler: {
        ...compiler,
        outline: async () => ({
          outline: {
            ...outline,
            steps: outline.steps.map((node) =>
              node.id === 'preflight'
                ? { ...node, function: { runtime: 'python', alias: 'reply' } }
                : node,
            ),
          },
          diagnostics: [],
        }),
      },
    });
    fireEvent.click(
      within(await card('preflight')).getByRole('button', { name: /^Preflight, Function step,/i }),
    );
    const panel = await screen.findByRole('complementary', { name: 'Step details' });
    const link = await within(panel).findByRole('link', { name: 'reply v3' });
    expect(link).toHaveAttribute('href', '/p/ops/functions/reply?version=3');
  });

  it('shows the runner agent and its selected profile in the graph and step panel', async () => {
    renderRun(`/x/${RUN_ID}`, () => {
      const doc = waitingOnApproval();
      const section = doc.sections.find((s) => s.path === 'changelog')!;
      const step = doc.header.steps.find((s) => s.id === section.step_run_id)!;
      if (section.actor?.kind !== 'agent') throw new Error('Expected an agent actor');
      section.actor = { ...section.actor, name: 'rn_1', principal_id: 'runner:rn_1', model: 'claude-provider-model' };
      step.runner = { agent_id: 'agt_1', agent_name: 'release-reviewer', model: 'sonnet' };
      return doc;
    });
    const changelog = await card('changelog');
    expect(within(changelog).getByText('release-reviewer · sonnet')).toBeInTheDocument();
    fireEvent.click(within(changelog).getByRole('button', { name: /changelog/i }));
    const panel = await screen.findByRole('complementary', { name: 'Step details' });
    expect(within(panel).getByText('release-reviewer · sonnet')).toBeInTheDocument();
    expect(within(panel).queryByText('rn_1')).not.toBeInTheDocument();
  });

  it('opens the selected step run in the side panel, with its log and the definition folded', async () => {
    renderRun(`/x/${RUN_ID}`, waitingOnApproval, {
      logs: ['dry run on replica-2: 2 pending migrations, both additive'],
    });
    const migrations = await card('migrations');
    fireEvent.click(within(migrations).getByRole('button', { name: /database migrations/i }));
    const panel = await screen.findByRole('complementary', { name: 'Step details' });
    expect(within(panel).getByText(/two additive migrations/i)).toBeInTheDocument();
    const outputs = within(panel).getByRole('button', { name: 'Outputs (1)' });
    expect(outputs).toHaveAttribute('aria-expanded', 'false');
    await userEvent.setup().click(outputs);
    expect(within(panel).getByRole('rowheader', { name: 'pending' })).toBeInTheDocument();
    expect(within(panel).getByText('Definition')).toBeInTheDocument();
    await userEvent.setup().click(within(panel).getByRole('button', { name: /show log/i }));
    expect(await within(panel).findByText(/both additive/)).toBeInTheDocument();
    await expectNoAxeViolations(document.body);
  });

  it('shows an approval’s prompt and votes in the panel', async () => {
    renderRun(`/x/${RUN_ID}`, waitingOnApproval);
    fireEvent.click(
      within(await card('cab_review')).getByRole('button', { name: /change advisory/i }),
    );
    const panel = await screen.findByRole('complementary', { name: 'Step details' });
    expect(
      within(panel).getByText('Approve the high-risk release v2026.11.14?'),
    ).toBeInTheDocument();
    expect(within(panel).getByText(/no votes yet/i)).toBeInTheDocument();
  });

  it('counts iterations and lets the person pick one', async () => {
    renderRun(`/x/${RUN_ID}`, midRollout);
    const rollout = await card('rollout');
    await waitFor(() => expect(within(rollout).getByText('region 2 of 3')).toBeInTheDocument());
    expect(within(rollout).getByText(/us-west/)).toBeInTheDocument();
    expect(within(await card('settle')).getByText('attempt 1 of 4')).toBeInTheDocument();
    expect(await card('region_health')).toHaveAttribute('data-state', 'running');
    fireEvent.click(
      within(rollout).getByRole('button', { name: 'Previous iteration of Roll out per region' }),
    );
    await waitFor(() => expect(within(rollout).getByText('region 1 of 3')).toBeInTheDocument());
    expect(within(await card('settle')).getByText('attempt 2 of 4')).toBeInTheDocument();
    expect(await card('region_health')).toHaveAttribute('data-state', 'succeeded');
    fireEvent.click(
      within(await card('settle')).getByRole('button', {
        name: 'Previous iteration of Wait for region to settle',
      }),
    );
    await waitFor(() =>
      expect(
        within(document.querySelector('[data-node-id="region_health"]')!).getByText('Fail'),
      ).toBeInTheDocument(),
    );
    // The default branch ran; the cases did not.
    expect(await card('auto_ok')).toHaveAttribute('data-state', 'succeeded');
    expect(await card('cab_review')).toHaveAttribute('data-dimmed', 'true');
  });

  it('updates in place from the event stream, without re-drawing the graph', async () => {
    let doc = waitingOnApproval();
    const live = controllableStream();
    renderRun(`/x/${RUN_ID}`, () => doc, { stream: live.stream });
    const cab = await card('cab_review');
    expect(cab).toHaveAttribute('data-state', 'waiting');
    await screen.findByText('Live');
    // The approval is decided elsewhere; the stream says something changed.
    doc = waitingOnApproval();
    const section = doc.sections.find((s) => s.path === 'cab_review')!;
    const step = doc.header.steps.find((s) => s.path === 'cab_review')!;
    section.status = 'succeeded';
    step.status = 'succeeded';
    section.outputs = { decision: 'ship', decided_by: RIVER };
    act(() => live.send(20, 'ApprovalDecided'));
    await waitFor(
      () =>
        expect(document.querySelector('[data-node-id="cab_review"]')).toHaveAttribute(
          'data-state',
          'succeeded',
        ),
      { timeout: 3000 },
    );
    // The same card element: state changed in place, nothing re-mounted.
    expect(document.querySelector('[data-node-id="cab_review"]')).toBe(cab);
    expect(screen.getByText('Live')).toBeInTheDocument();
  });

  it('links a call step to its child run and shows the child’s status', async () => {
    const doc = midRollout();
    const verify = doc.header.steps.find((s) => s.path === 'verify')!;
    verify.status = 'waiting';
    verify.call = { child_execution_id: 'exe_CHILD', started: true };
    doc.sections.find((s) => s.path === 'verify')!.status = 'waiting';
    const { router } = renderRun(`/x/${RUN_ID}`, () => doc);
    const link = await waitFor(() =>
      within(document.querySelector<HTMLElement>('[data-node-id="verify"]')!).getByRole('link', {
        name: /child run · succeeded/i,
      }),
    );
    expect(link).toHaveAttribute('href', '/x/exe_CHILD');
    // Followed in the app (the router), not by reloading it.
    expect(fireEvent.click(link)).toBe(false);
    await waitFor(() => expect(router.state.location.pathname).toBe('/x/exe_CHILD'));
  });

  it('reads only the child runs in view, and refreshes them with the parent (a foreach of 50 calls)', async () => {
    // The release train with a call inside the rollout: one child per region.
    const withCall = structuredClone(outline);
    const rollout = withCall.steps.find((n) => n.id === 'rollout')!;
    rollout.children = [
      ...(rollout.children ?? []),
      { id: 'notify', path: 'rollout.notify', kind: 'call', call: { runbook: 'notify-region' } },
    ];
    const callCompiler: CompilerBackend = {
      ...compiler,
      outline: async () => ({ outline: withCall, diagnostics: [] }),
    };
    const build = (childStatus: Schemas['StepView']['status']) => {
      const doc = midRollout();
      const steps = doc.header.steps;
      const roll = steps.find((s) => s.path === 'rollout')!;
      roll.iterations = { started: 50, total: 50 };
      for (let i = 2; i < 50; i += 1) {
        const run = stepRun(`rollout[${i}].deploy_region`, { status: 'succeeded' });
        doc.sections.push(run.section);
        steps.push(run.step);
      }
      for (let i = 0; i < 50; i += 1) {
        const run = stepRun(`rollout[${i}].notify`, {
          status: childStatus,
          step: { call: { child_execution_id: `exe_CHILD${i}`, started: true } },
        });
        doc.sections.push(run.section);
        steps.push(run.step);
      }
      return doc;
    };
    let doc = build('waiting');
    const reads: string[] = [];
    let childState = 'running';
    const live = controllableStream();
    const { client } = renderRunWith(`/x/${RUN_ID}`, () => doc, {
      stream: live.stream,
      compiler: callCompiler,
    });
    server.use(
      http.get('*/v1/executions/:exe', ({ params }) => {
        const exe = String(params.exe);
        if (exe === RUN_ID) return HttpResponse.json(doc.header);
        reads.push(exe);
        return HttpResponse.json({ ...doc.header, id: exe, status: childState });
      }),
    );
    await waitFor(() =>
      expect(
        within(document.querySelector<HTMLElement>('[data-node-id="notify"]')!).getByRole('link', {
          name: /child run · running/i,
        }),
      ).toBeInTheDocument(),
    );
    // One read: the iteration on screen (us-west), not one per region.
    expect(reads).toEqual(['exe_CHILD1']);
    await screen.findByText('Live');
    // The parent changes: the child on screen is read again, and its new state shows.
    childState = 'succeeded';
    doc = build('succeeded');
    act(() => live.send(30, 'StepCompleted'));
    await waitFor(
      () =>
        expect(
          within(document.querySelector<HTMLElement>('[data-node-id="notify"]')!).getByRole(
            'link',
            { name: /child run · succeeded/i },
          ),
        ).toBeInTheDocument(),
      { timeout: 3000 },
    );
    expect(reads).toEqual(['exe_CHILD1', 'exe_CHILD1']);
    // A finished child is final: later parent refreshes do not read it again.
    act(() => live.send(31, 'StepCompleted'));
    await waitFor(
      () =>
        expect(
          client.getQueryState(['executions', RUN_ID, 'report'])?.dataUpdateCount,
        ).toBeGreaterThanOrEqual(3),
      { timeout: 3000 },
    );
    await new Promise((r) => setTimeout(r, 50));
    expect(reads).toEqual(['exe_CHILD1', 'exe_CHILD1']);
  });

  it('keeps the side panel on the step run the person opened when a new iteration starts', async () => {
    let doc = midRollout();
    const live = controllableStream();
    renderRun(`/x/${RUN_ID}`, () => doc, { stream: live.stream });
    const panel = await openPanel();
    const opened = doc.sections.find((s) => s.path === 'rollout[1].settle#1.region_health')!;
    expect(within(panel).getByText('us-west · attempt 1')).toBeInTheDocument();
    await screen.findByText('Live');
    // us-west's first check fails and the loop starts attempt 2.
    doc = midRollout();
    const first = doc.sections.find((s) => s.path === 'rollout[1].settle#1.region_health')!;
    const firstStep = doc.header.steps.find((s) => s.id === first.step_run_id)!;
    first.status = 'succeeded';
    firstStep.status = 'succeeded';
    first.verdict = 'fail';
    const next = stepRun('rollout[1].settle#2.region_health', { status: 'claimed', actor: riley });
    doc.sections.push(next.section);
    doc.header.steps.push(next.step);
    act(() => live.send(40, 'StepCompleted'));
    await waitFor(
      () =>
        expect(
          screen
            .getByRole('complementary', { name: 'Step details' })
            .querySelector('[data-slot="run-details"]'),
        ).toHaveAttribute('data-step-run', opened.step_run_id),
      { timeout: 3000 },
    );
    // The card's state came from the new read, and the panel stayed put.
    await waitFor(
      () =>
        expect(document.querySelector('[data-node-id="region_health"]')).toHaveAttribute(
          'data-state',
          'succeeded',
        ),
      { timeout: 3000 },
    );
    expect(
      screen
        .getByRole('complementary', { name: 'Step details' })
        .querySelector('[data-slot="run-details"]'),
    ).toHaveAttribute('data-step-run', opened.step_run_id);
    // Closed, the graph follows the run again: attempt 2.
    fireEvent.click(screen.getByRole('button', { name: 'Close step details' }));
    await waitFor(() =>
      expect(
        within(document.querySelector<HTMLElement>('[data-node-id="settle"]')!).getByText(
          'attempt 2 of 4',
        ),
      ).toBeInTheDocument(),
    );
  });

  it('takes over a ready agent step with a take-over claim (LANG7)', async () => {
    const onClaim = vi.fn();
    renderRun(`/x/${RUN_ID}`, readyAgentCheck(), { onClaim });
    const panel = await openPanel();
    await userEvent
      .setup()
      .click(await within(panel).findByRole('button', { name: /^take over$/i }));
    await waitFor(() => expect(onClaim).toHaveBeenCalled());
    expect(onClaim.mock.calls[0]?.[0]).toMatchObject({
      actor: { kind: 'human' },
      take_over: true,
    });
  });

  it('offers no take-over on a paused run or on a step that is not an agent’s (LANG7)', async () => {
    const paused = renderRun(
      `/x/${RUN_ID}`,
      readyAgentCheck((_section, doc) => {
        doc.header.status = 'paused';
      }),
    );
    let panel = await openPanel();
    expect(within(panel).getByText('Status')).toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 50));
    expect(within(panel).queryByRole('button', { name: /take over/i })).not.toBeInTheDocument();
    paused.unmount();

    renderRun(
      `/x/${RUN_ID}`,
      readyAgentCheck((section) => {
        section.task_actor = 'any';
      }),
    );
    panel = await openPanel();
    await new Promise((r) => setTimeout(r, 50));
    expect(within(panel).queryByRole('button', { name: /take over/i })).not.toBeInTheDocument();
  });

  it('offers a plain claim, not take-over, where a person’s claim is the action (LANG7)', async () => {
    let sr = '';
    renderRun(
      `/x/${RUN_ID}`,
      readyAgentCheck((section) => {
        sr = section.step_run_id;
      }),
      {
        get humanReady() {
          return [sr];
        },
      },
    );
    const panel = await openPanel();
    expect(
      await within(panel).findByRole('button', { name: 'Claim this step' }),
    ).toBeInTheDocument();
    expect(within(panel).queryByRole('button', { name: /take over/i })).not.toBeInTheDocument();
  });

  it('shows a strict assignee, and no claim, to anyone else (LANG7)', async () => {
    let sr = '';
    renderRun(
      `/x/${RUN_ID}`,
      readyAgentCheck((section) => {
        sr = section.step_run_id;
        section.task_actor = 'human';
        section.assignee = {
          to: 'team:sre',
          strict: true,
          recipients: [{ kind: 'team', reference: 'team_sre' }],
        };
      }),
      {
        get humanReady() {
          return [sr];
        },
      },
    );
    const panel = await openPanel();
    const assigned = await within(panel).findByText(/\(strict\)/);
    expect(assigned.closest('div')).toHaveTextContent(/assigned to\s*team_sre \(strict\)/i);
    expect(within(panel).getAllByText(/\(strict\)/)).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 50));
    expect(
      within(panel).queryByRole('button', { name: 'Claim this step' }),
    ).not.toBeInTheDocument();
    expect(within(panel).queryByRole('button', { name: /take over/i })).not.toBeInTheDocument();
  });

  it('shows a strict assignee to the assignee too, with the claim (LANG7)', async () => {
    let sr = '';
    renderRun(
      `/x/${RUN_ID}`,
      readyAgentCheck((section) => {
        sr = section.step_run_id;
        section.task_actor = 'any';
        section.assignee = {
          to: 'team:oncall',
          strict: true,
          recipients: [{ kind: 'team', reference: 'team_oncall' }],
        };
      }),
      {
        get humanReady() {
          return [sr];
        },
      },
    );
    const panel = await openPanel();
    expect(
      await within(panel).findByRole('button', { name: 'Claim this step' }),
    ).toBeInTheDocument();
    expect(
      within(panel)
        .getByText(/\(strict\)/)
        .closest('div'),
    ).toHaveTextContent(/assigned to\s*oncall \(strict\)/i);
  });

  it('says who took a step over on its card, in the panel and in the document (LANG7)', async () => {
    const doc = () => {
      const d = midRollout();
      const health = d.sections.find((s) => s.path === 'rollout[1].settle#1.region_health')!;
      health.actor = riley;
      health.taken_over = { by: riley, at_ms: 1_794_500_100_000, previous_actor_kind: 'agent' };
      const step = d.header.steps.find((s) => s.id === health.step_run_id)!;
      step.actor = riley;
      return d;
    };
    const { router } = renderRun(`/x/${RUN_ID}`, doc);
    expect(await card('region_health')).toHaveTextContent('Taken over by Riley Chen');
    const panel = await openPanel();
    expect(within(panel).getByText(/taken over by riley chen/i)).toBeInTheDocument();
    await router.navigate({ to: '.', search: { view: 'document' } });
    const article = await screen.findByRole('article', { name: /as a document/i });
    const callout = article.querySelector('[data-slot="doc-takeover"]');
    expect(callout).toHaveTextContent('Taken over by Riley Chen from an agent.');
  });

  it('links the Slack question and reply beside the run data', async () => {
    const doc = waitingOnApproval();
    doc.header.slack_question_url = 'https://team.slack.com/archives/C1/p123';
    doc.header.slack_reply_url = 'https://team.slack.com/archives/C1/p124';
    doc.header.inputs = { asked_by: '<b>Sam</b>', question: 'Why?' };
    doc.outputs = { answer: 'A helpful answer' };
    renderRun(`/x/${RUN_ID}`, () => doc);
    expect(await screen.findByRole('link', { name: 'Slack question' })).toHaveAttribute(
      'target',
      '_blank',
    );
    expect(screen.getByRole('link', { name: 'Slack reply' })).toHaveAttribute(
      'href',
      doc.header.slack_reply_url,
    );
    expect(screen.getByText('<b>Sam</b>')).toBeVisible();
    expect(screen.getByText('A helpful answer')).toBeVisible();
    expect(screen.getByRole('link', { name: 'Replied in Slack' })).toHaveAttribute('target', '_blank');
  });
  it('rejects offsite and insecure Slack links', async () => {
    const doc = waitingOnApproval();
    doc.header.slack_question_url = 'https://slack.com.example.com/archives/C1/p123';
    doc.header.slack_reply_url = 'http://team.slack.com/archives/C1/p124';
    doc.header.inputs = { question: 'Why?' };
    renderRun(`/x/${RUN_ID}`, () => doc);
    await screen.findByText('Why?');
    expect(screen.queryByRole('link', { name: /Slack (question|reply)/ })).toBeNull();
  });

  it('shows Slack feedback without naming the voters', async () => {
    const doc = waitingOnApproval();
    doc.slack_feedback = { up: 2, down: 1 };
    renderRun(`/x/${RUN_ID}`, () => doc);
    expect(await screen.findByText('Slack feedback · 2 helpful · 1 unhelpful')).toBeVisible();
  });

  it('folds undelivered notifications into a compact notice that can be dismissed', async () => {
    const doc = waitingOnApproval();
    doc.header.notifications_not_delivered = [
      { event_id: 'evt_01UNDELIVERED', event_type: 'step.blocked', reason: 'no_subscriber' },
    ];
    renderRun(`/x/${RUN_ID}`, () => doc);
    const summary = await screen.findByText('1 notification not delivered');
    const notice = summary.closest('[data-slot="undelivered-notice"]') as HTMLElement;
    expect(notice.tagName).toBe('DETAILS');
    expect(within(notice).getByText('evt_01UNDELIVERED')).not.toBeVisible();
    fireEvent.click(summary);
    expect(within(notice).getByText('evt_01UNDELIVERED')).toBeVisible();
    await userEvent.setup().click(screen.getByRole('button', { name: /dismiss/i }));
    expect(screen.queryByText('1 notification not delivered')).not.toBeInTheDocument();
  });

  it('says why there is no graph for a preview run or an unreadable runbook', async () => {
    const preview = waitingOnApproval();
    preview.header.runbook_version = null;
    const { unmount } = renderRun(`/x/${RUN_ID}`, () => preview);
    expect(await screen.findByText('No graph for a preview run')).toBeInTheDocument();
    unmount();
    renderRun(`/x/${RUN_ID}`, waitingOnApproval, { sourceStatus: 403 });
    expect(await screen.findByText('The runbook is not visible to you')).toBeInTheDocument();
    await userEvent
      .setup()
      .click(screen.getByRole('button', { name: /read the run as a document/i }));
    expect(await screen.findByRole('article')).toBeInTheDocument();
  });

  it('says a queued run waits for a slot', async () => {
    const queued = waitingOnApproval();
    queued.header.status = 'queued';
    delete queued.header.started_at_ms;
    renderRun(`/x/${RUN_ID}`, () => queued);
    expect(
      await screen.findByText(/queued: this run starts when a concurrency slot frees up/i),
    ).toBeInTheDocument();
    expect(screen.getByText(/^Waiting for a concurrency slot · queued/)).toBeInTheDocument();
  });
});

describe('the Document view', () => {
  it('reads the run as one page: outcome, who, nested sections and folded lines', async () => {
    renderRun(`/x/${RUN_ID}?view=document`, failedInPreflight);
    const article = await screen.findByRole('article', { name: /as a document/i });
    expect(within(article).getByText('Failed in 4m 12s')).toBeInTheDocument();
    expect(within(article).getByText('2 of 3 checks passed · 1 failed')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Details' })).toHaveTextContent(
      /Started by\s*Riley Chen/,
    );
    expect(within(article).getByText(/worked on by/i)).toHaveTextContent(
      'release-agent · claude-sonnet',
    );
    expect(
      within(article).getByRole('heading', { level: 3, name: /preflight$/i }),
    ).toBeInTheDocument();
    expect(
      within(article).getByRole('heading', { level: 4, name: /database migrations/i }),
    ).toBeInTheDocument();
    expect(
      within(article).getByText(/drops a column the old release still reads/),
    ).toBeInTheDocument();
    const folded = article.querySelectorAll('[data-slot="doc-folded"]');
    expect([...folded].map((f) => f.textContent)).toEqual([
      'Skipped: Build and sign the release artifacts',
      'Not run: Risk gate, Canary, Roll out per region, Post-deploy checks, Announce, shipped',
    ]);
    // Logs stay collapsed until asked for.
    expect(within(article).getAllByRole('button', { name: /show log/i }).length).toBeGreaterThan(0);
    expect(within(article).queryByRole('region', { name: 'Log lines' })).not.toBeInTheDocument();
    await expectNoAxeViolations(article);
  });

  it('prints what the Markdown export prints: memory, a replaced run, a call that did not start', async () => {
    const doc = failedInPreflight();
    doc.header.status = 'cancelled';
    doc.header.superseded_by = { execution_id: 'exe_NEXT', started_by: `user:${RIVER}` };
    const changelog = doc.sections.find((s) => s.path === 'changelog')!;
    changelog.memory_proposed = [{ memory_id: 'mem_PROPOSED' }];
    changelog.memory_saved = [{ memory_id: 'mem_SAVED', dropped: 'memory.too_long' }];
    changelog.memory_edited = [{ memory_id: 'mem_EDITED' }];
    const verify = doc.sections.find((s) => s.path === 'verify')!;
    const verifyStep = doc.header.steps.find((s) => s.id === verify.step_run_id)!;
    verify.status = 'failed';
    verifyStep.status = 'failed';
    const refused = {
      child_execution_id: 'exe_REFUSED',
      started: false,
      error: 'limit.executions_monthly',
    };
    verify.call = refused;
    verifyStep.call = refused;
    renderRun(`/x/${RUN_ID}?view=document`, () => doc);
    const article = await screen.findByRole('article', { name: /as a document/i });
    const replaced = within(article).getByText(/replaced by/i);
    expect(replaced).toHaveTextContent('Cancelled: replaced by exe_NEXT, started by Riley Chen');
    expect(within(replaced).getByRole('link', { name: 'exe_NEXT' })).toHaveAttribute(
      'href',
      '/x/exe_NEXT',
    );
    const memory = [...article.querySelectorAll('[data-slot="doc-memory"] li')].map(
      (li) => li.textContent,
    );
    expect(memory).toEqual([
      'Memory proposed: mem_PROPOSED',
      'Memory saved: mem_SAVED (dropped: memory.too_long)',
      'Memory edited: mem_EDITED',
    ]);
    expect(within(article).getByText(/did not start/)).toHaveTextContent(
      'The child run did not start (limit.executions_monthly).',
    );
    expect(within(article).queryByRole('link', { name: /open the child run/i })).toBeNull();
  });

  it('shows a step a person skipped, with who and why, instead of folding it', async () => {
    const doc = midRollout();
    const build = doc.sections.find((s) => s.path === 'build')!;
    const buildStep = doc.header.steps.find((s) => s.id === build.step_run_id)!;
    build.status = 'skipped';
    buildStep.status = 'skipped';
    build.actor = riley;
    buildStep.actor = riley;
    build.summary = 'Reusing yesterday’s signed artifacts.';
    renderRun(`/x/${RUN_ID}?view=document`, () => doc);
    const article = await screen.findByRole('article', { name: /as a document/i });
    const section = article.querySelector<HTMLElement>('[data-step="build"]')!;
    expect(within(section).getByText(/skipped by/i)).toHaveTextContent('Skipped by Riley Chen');
    expect(within(section).getByText('Reusing yesterday’s signed artifacts.')).toBeInTheDocument();
    const folded = [...article.querySelectorAll('[data-slot="doc-folded"]')].map(
      (f) => f.textContent,
    );
    expect(folded.join(' ')).not.toContain('Build and sign');
  });

  it('collapses outputs and expands long, duplicate and Markdown values on demand', async () => {
    const doc = midRollout();
    const build = doc.sections.find((section) => section.path === 'build')!;
    build.summary = '*Summary*\n\n• Reported by the agent';
    const long = `${'x'.repeat(310)} end of output`;
    build.outputs = {
      summary: build.summary,
      multi: 'First line\nSecond line',
      long,
      ref: 'C0CQ42:1796000042',
      note: '`inline code`',
    };
    const user = userEvent.setup();
    renderRun(`/x/${RUN_ID}?view=document`, () => doc);
    const article = await screen.findByRole('article', { name: /as a document/i });
    const step = within(article.querySelector<HTMLElement>('[data-step="build"]')!);
    const outputs = step.getByRole('button', { name: 'Outputs (5)' });
    expect(outputs).toHaveAttribute('aria-expanded', 'false');
    expect(step.queryByText('C0CQ42:1796000042')).not.toBeInTheDocument();
    await user.click(outputs);
    expect(outputs).toHaveAttribute('aria-expanded', 'true');
    expect(await step.findByText('C0CQ42:1796000042')).toBeInTheDocument();
    expect(await step.findByText('`inline code`')).toHaveClass('font-mono');
    expect(step.getByText('Same as summary')).toBeInTheDocument();
    expect(step.getAllByText('Summary', { selector: 'strong' })).toHaveLength(1);
    const duplicate = within(step.getByRole('row', { name: /summary same as summary/i }));
    await user.click(duplicate.getByRole('button', { name: 'Show more' }));
    expect(await duplicate.findByText('Summary', { selector: 'strong' })).toBeInTheDocument();
    await user.click(duplicate.getByRole('button', { name: 'Show less' }));
    expect(duplicate.getByText('Same as summary')).toBeInTheDocument();
    expect(
      within(step.getByRole('row', { name: /^multi / })).getByRole('button', { name: 'Show more' }),
    ).toBeInTheDocument();
    const longValue = within(step.getByRole('row', { name: /^long / }));
    expect(longValue.queryByText(/end of output/)).not.toBeInTheDocument();
    await user.click(longValue.getByRole('button', { name: 'Show more' }));
    expect(await longValue.findByText(long)).toBeInTheDocument();
    await user.click(longValue.getByRole('button', { name: 'Show less' }));
    expect(longValue.queryByText(/end of output/)).not.toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: 'Steps' }));
    expect(await screen.findByRole('button', { name: 'Outputs (5)' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    await user.click(screen.getByRole('tab', { name: 'Document' }));
    expect(await screen.findByRole('button', { name: 'Outputs (5)' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
  });

  it('opens a child run in the app, without reloading the page', async () => {
    const doc = midRollout();
    const verify = doc.sections.find((s) => s.path === 'verify')!;
    const verifyStep = doc.header.steps.find((s) => s.id === verify.step_run_id)!;
    verify.status = 'waiting';
    verifyStep.status = 'waiting';
    verifyStep.call = { child_execution_id: 'exe_CHILD', started: true };
    const { router } = renderRun(`/x/${RUN_ID}?view=document`, () => doc);
    const article = await screen.findByRole('article', { name: /as a document/i });
    fireEvent.click(within(article).getByRole('link', { name: /open the child run/i }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/x/exe_CHILD'));
  });

  it('says when a vote was cast in Slack', async () => {
    const doc = waitingOnApproval();
    const cab = doc.sections.find((s) => s.path === 'cab_review')!;
    cab.approval!.quorum = 2;
    cab.approval!.decisions = [
      { by: 'human', user_id: 'usr_1', membership_revision: 1, option: 'ship', auth_method: 'slack' },
      { by: 'human', user_id: 'usr_2', membership_revision: 1, option: 'ship', auth_method: 'web' },
    ];
    renderRun(`/x/${RUN_ID}?view=document`, () => doc);
    const article = await screen.findByRole('article', { name: /as a document/i });
    const votes = [...article.querySelectorAll('[data-slot="doc-approval"] li')].map((li) =>
      li.textContent?.replace(/^.* chose/, 'chose'),
    );
    expect(votes).toEqual(['chose ship in Slack', 'chose ship']);
  });

  it('shows approvals as callouts and the open run’s progress', async () => {
    renderRun(`/x/${RUN_ID}?view=document`, waitingOnApproval);
    const article = await screen.findByRole('article', { name: /as a document/i });
    const callout = article.querySelector('[data-slot="doc-approval"]');
    expect(callout).toHaveTextContent('Approve the high-risk release v2026.11.14?');
    expect(callout).toHaveTextContent('Waiting for a decision from team oncall.');
    expect(within(article).getByText(/so far/)).toBeInTheDocument();
    // The untaken risk cases fold, each with its condition.
    const untaken = [...article.querySelectorAll('[data-reason="untaken"]')].map(
      (f) => f.textContent,
    );
    expect(untaken).toEqual([
      "Not taken (inputs.risk == 'medium'): Release lead signs off",
      'Not taken (default): auto_ok',
    ]);
  });

  it('heads a check with its verdict’s icon, not its status’s', async () => {
    renderRun(`/x/${RUN_ID}?view=document`, midRollout);
    const article = await screen.findByRole('article', { name: /as a document/i });
    const step = (path: string) => {
      const el = article.querySelector<HTMLElement>(`[data-step="${path}"]`);
      if (!el) throw new Error(`no step ${path}`);
      return el.querySelector('[data-slot="doc-step-icon"]');
    };
    // Succeeded with a fail verdict ("Error rate in eu-west" in the review seed).
    expect(step('rollout[0].settle#1.region_health')).toHaveAttribute('data-icon', 'fail');
    expect(step('rollout[0].settle#2.region_health')).toHaveAttribute('data-icon', 'pass');
    // No verdict: the status decides.
    expect(step('rollout[0].deploy_region')).toHaveAttribute('data-icon', 'succeeded');
  });

  it('selects the addressed step when opening a budget link', async () => {
    const doc = waitingOnApproval();
    const step = doc.sections[0]!;
    renderRun(`/x/${RUN_ID}?view=steps&step=${encodeURIComponent(step.step_run_id)}`, () => doc);
    await waitFor(() =>
      expect(document.querySelector('[aria-current="step"]')).toHaveTextContent(step.title),
    );
    expect(document.activeElement).toHaveTextContent(step.title);
  });

  it('switches views through the tabs and keeps the choice in the URL', async () => {
    const { router } = renderRun(`/x/${RUN_ID}`, waitingOnApproval);
    await card('changelog');
    await userEvent.setup().click(screen.getByRole('tab', { name: 'Document' }));
    expect(await screen.findByRole('article')).toBeInTheDocument();
    expect(router.state.location.search).toEqual({ view: 'document' });
    await userEvent.setup().click(screen.getByRole('tab', { name: 'Steps' }));
    expect(await screen.findByRole('navigation', { name: 'Steps navigation' })).toBeInTheDocument();
  });
});

it('shows the nested failure and counts skipped steps separately', async () => {
  const doc = waitingOnApproval();
  doc.header.status = 'failed';
  doc.header.progress = { done: 1, total: 1 };
  Object.assign(doc.sections[0]!, { status: 'failed', kind: 'parallel' });
  Object.assign(doc.sections[1]!, { status: 'failed', kind: 'task', summary: 'No response' });
  for (const node of outline.steps.slice(1, 6)) {
    doc.header.steps.find((step) => step.path === node.id)!.status = 'skipped';
  }
  renderRun(`/x/${RUN_ID}?view=steps`, () => doc);
  expect(await screen.findByText('1 of 1 step, 5 skipped')).toBeVisible();
  await userEvent
    .setup()
    .click(screen.getByRole('link', { name: `Failed at ${doc.sections[1]!.title}: No response` }));
  await waitFor(() => expect(document.activeElement).toHaveTextContent(doc.sections[1]!.title));
});

it.each(['steps', 'document', 'checklist', 'graph'])(
  'opens the approval form by readable id in %s',
  async (view) => {
    renderRun(`/x/${RUN_ID}?view=${view}&step=cab_review`, waitingOnApproval);
    await waitFor(() => expect(document.activeElement).toHaveAttribute('data-approval-comment'));
    expect(document.querySelectorAll('[data-approval-comment]')).toHaveLength(1);
  },
);

it('opens the requested loop attempt in the graph by path', async () => {
  const doc = midRollout();
  const path = 'rollout[0].settle#1.region_health';
  const section = doc.sections.find((s) => s.path === path)!;
  renderRun(`/x/${RUN_ID}?view=graph&step=${encodeURIComponent(path)}`, () => doc);
  const panel = await screen.findByRole('complementary', { name: 'Step details' });
  expect(panel.querySelector('[data-step-run]')).toHaveAttribute('data-step-run', section.step_run_id);
});

it('ignores a repeated readable step id', async () => {
  renderRun(`/x/${RUN_ID}?view=graph&step=region_health`, midRollout);
  await card('region_health');
  expect(screen.queryByRole('complementary', { name: 'Step details' })).toBeNull();
});

it.each(['failed', 'cancelled'] as const)('handles a %s run without a summary', async (status) => {
  const doc = failedInPreflight();
  doc.header.status = status;
  const leaf = doc.sections.find((s) => s.path === 'migrations')!;
  leaf.summary = null;
  renderRun(`/x/${RUN_ID}?view=steps`, () => doc);
  await screen.findByRole('navigation', { name: 'Steps navigation' });
  const link = screen.queryByRole('link', { name: /Failed at/ });
  if (status === 'cancelled') expect(link).toBeNull();
  else {
    expect(link).toHaveAccessibleName(`Failed at ${leaf.title}: No reason recorded.`);
    expect(screen.getByText('No reason recorded.')).toBeVisible();
  }
});

it('shares a linked approval draft between Graph and Steps', async () => {
  const doc = waitingOnApproval();
  const cab = doc.sections.find((s) => s.path === 'cab_review')!;
  renderRun(`/x/${RUN_ID}?step=${cab.step_run_id}`, () => doc);
  const user = userEvent.setup();
  const panel = await screen.findByRole('complementary', { name: 'Step details' });
  await user.type(within(panel).getByLabelText(/decision comment/i), 'Reviewed in Graph');
  await user.click(screen.getByRole('tab', { name: 'Steps' }));
  expect(await screen.findByDisplayValue('Reviewed in Graph')).toBeVisible();
  expect(document.querySelectorAll('[data-approval-comment]')).toHaveLength(1);
});

it('opens one focused approval form when Review switches from Graph to Steps', async () => {
  renderRun(`/x/${RUN_ID}`, waitingOnApproval);
  await userEvent.setup().click(await screen.findByRole('button', { name: 'Review the approval' }));
  const steps = await screen.findByRole('tabpanel', { name: 'Steps' });
  await waitFor(() => expect(within(steps).getByLabelText(/decision comment/i)).toHaveFocus());
  expect(document.querySelectorAll('[data-approval-comment]')).toHaveLength(1);
});

it('puts the failure reason before the first step', async () => {
  const doc = failedInPreflight();
  const leaf = doc.sections.find((s) => s.path === 'migrations')!;
  leaf.summary = 'Migration timed out';
  renderRun(`/x/${RUN_ID}?view=steps`, () => doc);
  const failure = await screen.findByRole('region', { name: /Stopped at step [0-9]+, / });
  expect(failure).toHaveTextContent(leaf.title);
  const reason = within(failure).getByText('Migration timed out');
  const rail = screen.getByRole('navigation', { name: 'Steps navigation' });
  expect(reason.compareDocumentPosition(rail) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it('shows wrapped inputs and masks credentials including nested fields', async () => {
  const doc = waitingOnApproval();
  const value = 'z'.repeat(200);
  doc.header.inputs = { password: 'hidden-secret', region: value };
  doc.header.fields = { config: { token: 'hidden-secret' } };
  renderRun(`/x/${RUN_ID}?view=document`, () => doc);
  const inputs = await screen.findByRole('region', { name: 'Inputs' });
  expect(within(inputs).getByText(value)).toHaveClass('break-words');
  expect(within(inputs).getByText('••••')).toBeVisible();
  expect(inputs).toHaveTextContent('{"token":"••••"}');
  expect(document.body).not.toHaveTextContent('hidden-secret');
  expect(screen.getAllByText(value)).toHaveLength(1);
});

it('omits Inputs when there are no inputs or fields', async () => {
  const doc = waitingOnApproval();
  doc.header.inputs = {};
  doc.header.fields = {};
  renderRun(`/x/${RUN_ID}?view=steps`, () => doc);
  await screen.findByRole('region', { name: 'Details' });
  expect(screen.queryByRole('region', { name: 'Inputs' })).toBeNull();
});

it('shows the terminal reason once when a run fails before the first step', async () => {
  const doc = failedInPreflight();
  doc.header.terminal_reason = 'timeout';
  doc.header.steps = [];
  doc.sections = [];
  renderRun(`/x/${RUN_ID}?view=steps`, () => doc);
  const card = await screen.findByRole('region', { name: 'Run failed' });
  expect(card).toContainElement(screen.getByTestId('terminal-reason'));
  expect(card).toHaveTextContent(/ran out of time/);
  expect(screen.queryByRole('link', { name: /Failed at/ })).toBeNull();
});
