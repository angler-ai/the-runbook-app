// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, expect, test, vi } from 'vitest';
import { ApiError } from '../../api/client';
import { functionError } from './api';
import { App } from '../../App';
import { endSession } from '../../api/session-end';
import { registerStepUpHandler } from '../../api/step-up';
import { sessionStore } from '../../api/token-store';
import { createAppRouter } from '../../routes/router';
import { server } from '../../test/msw/server';
import * as fixture from '../../../e2e/runner/fixtures';
import { RunFunctionDetails } from './RunFunctionDetails';
import { stepRun } from '../execution/fixtures/runs';
import { functionAvailability } from './availability';
import { starterContract, template } from './contract';
import { PublishReview } from './PublishReview';
import { TestResultDetails, TestRunDrawer } from './TestRunDrawer';
import type { RunnerStatus } from '../runner/api';

const root = '/p/operations/functions';
const source = template('python');
const functionVersion = {
  entry: {
    name: 'greet',
    reference: 'functions/greet.py',
    family: 'python',
    version: { function_id: 'fn_greet', version: 2, digest: 'abc' },
    profiles: ['python@3.12'],
  },
  author: { kind: 'human', user_id: fixture.fixtureUser.id },
  created_at_ms: 1,
  used_by_count: 1,
};
const libraryUrl = `*/v1/projects/${fixture.project.id}/functions`;

vi.mock('./MonacoFunction', () => ({
  default: ({
    source,
    original,
    language,
    readOnly,
    onChange,
    onSave,
    diagnostics,
  }: {
    source: string;
    original?: string;
    language: string;
    readOnly?: boolean;
    onChange?: (value: string) => void;
    onSave?: () => void;
    diagnostics?: { message: string }[];
  }) => (
    <>
      <textarea
        aria-label={`${language} code`}
        value={source}
        readOnly={readOnly || original !== undefined}
        onChange={(event) => onChange?.(event.target.value)}
        onKeyDown={(event) => {
          if (event.ctrlKey && event.key === 's') onSave?.();
        }}
      />
      {original !== undefined && <pre aria-label="Original function code">{original}</pre>}
      {diagnostics?.map(({ message }) => (
        <span key={message} data-testid="marker">
          {message}
        </span>
      ))}
    </>
  ),
}));

afterEach(() => {
  endSession();
  vi.restoreAllMocks();
});

function open(path: string, { available = true, writer = true, items = [functionVersion] } = {}) {
  sessionStore.setCookieSession();
  server.use(
    http.get('*/v1/meta', () =>
      HttpResponse.json({ capabilities: available ? { functions: true } : {} }),
    ),
    http.get('*/v1/me', () =>
      HttpResponse.json({
        ...fixture.fixtureMe,
        credential: {
          ...fixture.fixtureMe.credential,
          scopes: writer ? ['runbooks:read', 'runbooks:write'] : ['runbooks:read'],
        },
      }),
    ),
    http.get('*/v1/orgs', () => HttpResponse.json({ items: [fixture.fixtureMe.org] })),
    http.get(`*/v1/orgs/${fixture.org}/projects`, () =>
      HttpResponse.json({ items: [fixture.fixtureProject] }),
    ),
    http.get(`*/v1/orgs/${fixture.org}/runner`, () =>
      HttpResponse.json({ groups: [], runners: [], status: 'none' }),
    ),
    http.get(`*/v1/orgs/${fixture.org}/users`, () =>
      HttpResponse.json({ items: [fixture.fixtureUser] }),
    ),
    http.get(`*/v1/orgs/${fixture.org}/teams`, () => HttpResponse.json({ items: [] })),
    http.get(`*/v1/projects/${fixture.project.id}/runbooks`, () =>
      HttpResponse.json({ items: [] }),
    ),
    http.get(`*/v1/projects/${fixture.project.id}/executions`, () =>
      HttpResponse.json({ items: [] }),
    ),
    http.get(libraryUrl, () => HttpResponse.json({ items })),
    http.get(libraryUrl + '/greet', () =>
      HttpResponse.json({ ...functionVersion, source }, { headers: { etag: '"fn_greet-2-abc"' } }),
    ),
    http.get(libraryUrl + '/greet/versions', () =>
      HttpResponse.json({
        items: [
          functionVersion,
          {
            ...functionVersion,
            entry: {
              ...functionVersion.entry,
              version: { ...functionVersion.entry.version, version: 1 },
            },
          },
        ],
      }),
    ),
    http.get(libraryUrl + '/greet/versions/1', () =>
      HttpResponse.json({ ...functionVersion, source: source + '# first version' }),
    ),
    http.get(libraryUrl + '/greet/usage', () => HttpResponse.json({ items: [] })),
    http.get(libraryUrl + '/greet/runs', () =>
      HttpResponse.json({ items: [], metrics: [], truncated: false }),
    ),
  );
  const router = createAppRouter(createMemoryHistory({ initialEntries: [path] }));
  render(<App router={router} />);
  return router;
}

test('shows the Functions list and latest use count to readers', async () => {
  open(root, { writer: false });
  const list = await screen.findByRole('table', { name: 'Functions' });
  expect(within(list).getByText('Used by 1 published runbook')).toBeVisible();
  expect(screen.queryByRole('button', { name: 'From template' })).toBeNull();
});

test('lists each runbook step once per function version and links to its newest version', async () => {
  open(root + '/greet');
  const pin = functionVersion.entry.version;
  const use = (version_id: string, node_id: string) => ({
    runbook_id: 'rb_greet',
    version_id,
    node_id,
    pin,
  });
  server.use(
    http.get(libraryUrl + '/greet/usage', () =>
      HttpResponse.json({
        items: [
          use('rbv_1', 'greet'),
          use('rbv_3', 'greet'),
          use('rbv_2', 'greet'),
          use('rbv_1', 'close'),
        ],
      }),
    ),
  );
  const used = await screen.findByRole('list', { name: 'Used by version 2' });
  const [greet, close, ...rest] = within(used).getAllByRole('listitem');
  expect(rest).toEqual([]);
  expect(greet).toHaveTextContent('rb_greet · greet · 3 runbook versions');
  expect(within(greet!).getByRole('link').getAttribute('href')).toContain('version=rbv_3');
  expect(close).toHaveTextContent(/^rb_greet · close$/);
});

test('shows the empty state and offers both templates to writers', async () => {
  open(root, { items: [] });
  expect(await screen.findByText('No functions yet')).toBeVisible();
  expect(screen.getByRole('link', { name: 'New Python' })).toBeVisible();
  expect(screen.getByRole('link', { name: 'New TypeScript' })).toBeVisible();
});

test('gates the direct route and navigation when the server omits the capability', async () => {
  open(root, { available: false });
  expect(await screen.findByText('This server does not advertise Functions.')).toBeVisible();
  expect(screen.queryByRole('link', { name: 'Functions' })).toBeNull();
});

test('keeps a dirty draft and opens immutable versions for comparison', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  open(root + '/greet');
  expect(await screen.findByRole('region', { name: 'Code' })).toBeVisible();
  expect(await screen.findByRole('region', { name: 'Function details' })).toBeVisible();
  expect(await screen.findByRole('table', { name: 'Version history' })).toBeVisible();
  const editor = await screen.findByRole('textbox', { name: 'python code' });
  fireEvent.change(editor, { target: { value: source + '# draft' } });
  fireEvent.click(await screen.findByRole('button', { name: 'Version 1' }));
  expect(confirm).toHaveBeenCalledOnce();
  expect(editor).toHaveValue(source + '# draft');
  fireEvent.click(screen.getAllByRole('link', { name: 'Functions' }).at(-1)!);
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(editor).toBeVisible();
  confirm.mockReturnValue(true);
  fireEvent.click(screen.getByRole('button', { name: 'Version 1' }));
  await waitFor(() =>
    expect(screen.getByRole('textbox', { name: 'python code' })).toHaveValue(
      source + '# first version',
    ),
  );
  expect(screen.getByRole('textbox', { name: 'python code' })).toHaveAttribute('readonly');
  expect(screen.queryByRole('button', { name: 'Save version' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Current draft' }));
  fireEvent.change(screen.getByLabelText('Compare with'), { target: { value: '1' } });
  expect(await screen.findByLabelText('Original function code')).toHaveTextContent(
    '# first version',
  );
  expect(screen.getByRole('button', { name: 'Test run' })).toBeDisabled();
  expect(screen.getByText('Attach a compatible native runner in project settings.')).toBeVisible();
});

test.each(['python', 'typescript'] as const)(
  'passes %s validation issues to Monaco and preserves the draft',
  async (language) => {
    open(root + '/create/' + language);
    server.use(
      http.post(libraryUrl, () =>
        HttpResponse.json(
          {
            code: 'spec.validation_failed',
            errors: [{ code: 'spec.function_syntax', message: 'Syntax issue', line: 5, column: 2 }],
          },
          { status: 422 },
        ),
      ),
    );
    fireEvent.change(await screen.findByRole('textbox', { name: /Function name/ }), {
      target: { value: 'greet' },
    });
    const editor = await screen.findByRole('textbox', { name: language + ' code' });
    fireEvent.change(editor, { target: { value: template(language) + '# edited' } });
    fireEvent.keyDown(editor, { ctrlKey: true, key: 's' });
    expect(await screen.findByTestId('marker')).toHaveTextContent('Syntax issue');
    expect(editor).toHaveValue(template(language) + '# edited');
  },
);

test('remembers samples per draft and clears them at sign-out', () => {
  const client = new QueryClient();
  const form = (sampleKey: string) => (
    <QueryClientProvider client={client}>
      <TestRunDrawer
        project="p"
        sampleKey={sampleKey}
        schema={starterContract.inputs}
        draft={{ source, runtime: 'python@3.12', connections: {} }}
        onDiagnostics={() => undefined}
      />
    </QueryClientProvider>
  );
  const first = render(form('draft01'));
  fireEvent.click(screen.getByRole('button', { name: 'Test run' }));
  fireEvent.change(screen.getByLabelText('name (string, required)'), { target: { value: 'Ada' } });
  first.unmount();
  const resumed = render(form('draft01'));
  fireEvent.click(screen.getByRole('button', { name: 'Test run' }));
  expect(screen.getByLabelText('name (string, required)')).toHaveValue('Ada');
  fireEvent.click(screen.getByRole('button', { name: 'Edit JSON' }));
  expect(screen.getByLabelText('Sample inputs JSON')).toHaveValue(
    JSON.stringify({ name: 'Ada' }, null, 2),
  );
  resumed.unmount();
  endSession();
  render(form('draft01'));
  fireEvent.click(screen.getByRole('button', { name: 'Test run' }));
  expect(screen.getByLabelText('name (string, required)')).toHaveValue('');
});

test('renders validated outputs or an unavailable outcome for a blocked write', () => {
  const { rerender } = render(
    <TestResultDetails
      result={{
        status: 'succeeded',
        outputs: { count: 2 },
        logs: ['[redacted]'],
        exit_code: 0,
        duration_ms: 12,
      }}
    />,
  );
  expect(screen.getByText('No receipt required')).toBeVisible();
  expect(screen.getByText('[redacted]')).toBeVisible();
  expect(screen.getByText('succeeded · 12 ms · Exit code 0')).toBeVisible();
  rerender(
    <TestResultDetails
      result={{
        status: 'failed',
        failure: 'blocked',
        excluded_connections: ['writer'],
        outputs: { count: 2 },
      }}
    />,
  );
  expect(screen.getByText(/Outcome unavailable/)).toBeVisible();
  expect(screen.queryByText('Outputs')).toBeNull();
});

test('distinguishes a vault refusal from a sandbox failure', () => {
  const { rerender } = render(
    <TestResultDetails result={{ status: 'failed', failure: 'connection_unavailable' }} />,
  );
  expect(screen.getByText(/Connection unavailable.*vault/)).toBeVisible();
  rerender(<TestResultDetails result={{ status: 'failed', failure: 'sandbox_unavailable' }} />);
  expect(screen.getByText(/Sandbox unavailable.*controller/)).toBeVisible();
  rerender(<TestResultDetails result={{ status: 'failed', failure: 'vault_unavailable' }} />);
  expect(screen.getByText(/Vault unavailable/)).toBeVisible();
  rerender(<TestResultDetails result={{ status: 'failed', failure: 'artifact_unavailable' }} />);
  expect(screen.getByText(/Function source unavailable/)).toBeVisible();
  rerender(<TestResultDetails result={{ status: 'failed', failure: 'sandbox_lost' }} />);
  expect(screen.getByText(/Sandbox lost/)).toBeVisible();
  rerender(<TestResultDetails result={{ status: 'failed', failure: 'output_redacted' }} />);
  expect(screen.getByText(/credential value/)).toBeVisible();
});

test('distinguishes a missing native group, offline worker and incompatible runner', () => {
  const status = fixture.fixtureStatus as unknown as RunnerStatus;
  expect(functionAvailability({ ...status, groups: [] }, fixture.project.id).reason).toMatch(
    /Attach/,
  );
  expect(functionAvailability({ ...status, status: 'offline' }, fixture.project.id).reason).toMatch(
    /Reconnect/,
  );
  const runners = status.runners.map((runner) => ({ ...runner, last_heartbeat_at: Date.now() }));
  expect(functionAvailability({ ...status, runners }, fixture.project.id).reason).toMatch(
    /Upgrade/,
  );
});

test('names the step and connection that block publication', async () => {
  server.use(
    http.post('*/v1/runbooks/rb_greet/publish-review', () =>
      HttpResponse.json({
        diagnostics: [],
        functions: [],
        blockers: [
          {
            code: 'function.binding_unavailable',
            step_id: 'greet',
            connection: 'catalog',
            message: 'Step greet needs connection catalog.',
          },
        ],
      }),
    ),
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <PublishReview
        runbook="rb_greet"
        etag='"r4"'
        revision={4}
        canConfirm
        onClose={vi.fn()}
        onReload={vi.fn()}
        onPublished={vi.fn()}
      />
    </QueryClientProvider>,
  );
  expect(await screen.findByText('Step greet needs connection catalog.')).toBeVisible();
  expect(screen.getByRole('button', { name: 'Publish reviewed version' })).toBeDisabled();
});

test('refreshes a stale publish review and confirms the new token', async () => {
  let prepared = 0;
  const submitted: string[] = [];
  const onPublished = vi.fn();
  const client = new QueryClient();
  server.use(
    http.post('*/v1/runbooks/rb_greet/publish-review', () =>
      HttpResponse.json({
        review_token: `token-${++prepared}`,
        diagnostics: [],
        blockers: [],
        functions: [
          {
            before: null,
            after: {
              node: 'greet',
              version: { version: 2, digest: 'abc' },
              connections: { catalog: { rules: { label: 'read' } } },
              environment: {
                status: 'deprecated',
                replacement: 'python@3.13',
                removal_at: '2027-01-01',
              },
            },
          },
        ],
        artifacts: { abc: source },
      }),
    ),
    http.post('*/v1/runbooks/rb_greet/publish-review/confirm', async ({ request }) => {
      const body = (await request.json()) as { review_token: string };
      submitted.push(body.review_token);
      return body.review_token === 'token-1'
        ? HttpResponse.json({ code: 'function.review_stale' }, { status: 409 })
        : HttpResponse.json({ runbook_version: 3 });
    }),
  );
  render(
    <QueryClientProvider client={client}>
      <PublishReview
        runbook="rb_greet"
        etag='"r4"'
        revision={4}
        canConfirm
        onClose={() => undefined}
        onReload={() => undefined}
        onPublished={onPublished}
      />
    </QueryClientProvider>,
  );
  expect(await screen.findByText(/Deprecated.*python@3.13/)).toBeVisible();
  expect(screen.getByText('catalog · Added')).toBeVisible();
  const confirm = screen.getByRole('button', { name: 'Publish reviewed version' });
  fireEvent.click(confirm);
  expect(await screen.findByRole('alert')).toHaveTextContent(/dependencies changed/);
  expect(confirm).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Refresh review' }));
  await waitFor(() => expect(confirm).toBeEnabled());
  fireEvent.click(confirm);
  await waitFor(() => expect(onPublished).toHaveBeenCalled());
  expect(submitted).toEqual(['token-1', 'token-2']);
});

test('opens the published library pin and previews its update before review', async () => {
  const runbook = 'rb_greet';
  const prior = { ...functionVersion.entry.version, version: 1, digest: 'older' };
  const draft = [
    'apiVersion: therunbook.app/v1',
    'kind: Runbook',
    'metadata: { id: greet, title: Greet }',
    'spec:',
    '  functions: { greet: ./functions/greet.py }',
    '  steps:',
    '    - id: greet',
    '      title: Greet a visitor',
    '      with: { name: Ada }',
    '      run: { function: greet }',
  ].join('\n');
  open('/p/operations/runbooks/' + runbook + '/editor');
  server.use(
    http.get('*/v1/runbooks/' + runbook, () =>
      HttpResponse.json({
        runbook_id: runbook,
        slug: 'greet',
        title: 'Greet',
        latest_version: 1,
        origin: 'direct',
      }),
    ),
    http.get('*/v1/runbooks/' + runbook + '/draft', () =>
      HttpResponse.json(
        { source: draft, revision: 1, diagnostics: [] },
        { headers: { etag: '"r1"' } },
      ),
    ),
    http.get('*/v1/runbooks/' + runbook + '/versions/1', () =>
      HttpResponse.json({
        source: draft,
        runbook_version: 1,
        runbook_version_id: 'rbv_old',
      }),
    ),
    http.get(libraryUrl + '/greet/versions/2', () =>
      HttpResponse.json({ ...functionVersion, source }),
    ),
    http.get(libraryUrl + '/greet/usage', () =>
      HttpResponse.json({
        items: [{ runbook_id: runbook, version_id: 'rbv_old', node_id: 'greet', pin: prior }],
      }),
    ),
  );
  fireEvent.click(await screen.findByRole('button', { name: /^Greet a visitor, Function step/ }));
  expect(await screen.findByText('greet · Version 1 (published pin)')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Open function' }));
  expect(await screen.findByRole('textbox', { name: 'python code' })).toHaveValue(
    source + '# first version',
  );
  fireEvent.click(screen.getByRole('button', { name: /Update available/ }));
  expect(await screen.findByLabelText('Original function code')).toHaveTextContent(
    '# first version',
  );
  expect(screen.getByRole('textbox', { name: 'python code' })).toHaveValue(source);
  expect(screen.getByText('greet · Version 1 (published pin)')).toBeVisible();
});

test('links the builder step to the published pin and the draft step to the head', async () => {
  const runbook = 'rb_greet';
  const prior = { ...functionVersion.entry.version, version: 1, digest: 'older' };
  const draft = [
    'apiVersion: therunbook.app/v1',
    'kind: Runbook',
    'metadata: { id: greet, title: Greet }',
    'spec:',
    '  functions: { greet: ./functions/greet.py }',
    '  steps:',
    '    - id: greet',
    '      title: Greet a visitor',
    '      with: { name: Ada }',
    '      run: { function: greet }',
  ].join('\n');
  open('/p/operations/runbooks/' + runbook + '/editor');
  server.use(
    http.get('*/v1/runbooks/' + runbook, () =>
      HttpResponse.json({
        runbook_id: runbook,
        slug: 'greet',
        title: 'Greet',
        latest_version: 1,
        origin: 'direct',
      }),
    ),
    http.get('*/v1/runbooks/' + runbook + '/draft', () =>
      HttpResponse.json(
        { source: draft, revision: 1, diagnostics: [] },
        { headers: { etag: '"r1"' } },
      ),
    ),
    http.get('*/v1/runbooks/' + runbook + '/versions/1', () =>
      HttpResponse.json({ source: draft, runbook_version: 1, runbook_version_id: 'rbv_old' }),
    ),
    http.get(libraryUrl + '/greet/usage', () =>
      HttpResponse.json({
        items: [{ runbook_id: runbook, version_id: 'rbv_old', node_id: 'greet', pin: prior }],
      }),
    ),
  );
  fireEvent.click(await screen.findByRole('button', { name: /^Greet a visitor, Function step/ }));
  const pinLink = await screen.findByRole('link', {
    name: 'greet · Version 1 (published pin)',
  });
  expect(pinLink).toHaveAttribute('href', `/p/${fixture.project.id}/functions/greet?version=1`);
});

test('links a draft builder step to the function head without a version', async () => {
  const runbook = 'rb_greet';
  const draft = [
    'apiVersion: therunbook.app/v1',
    'kind: Runbook',
    'metadata: { id: greet, title: Greet }',
    'spec:',
    '  functions: { greet: ./functions/greet.py }',
    '  steps:',
    '    - id: greet',
    '      title: Greet a visitor',
    '      with: { name: Ada }',
    '      run: { function: greet }',
  ].join('\n');
  open('/p/operations/runbooks/' + runbook + '/editor');
  server.use(
    http.get('*/v1/runbooks/' + runbook, () =>
      HttpResponse.json({ runbook_id: runbook, slug: 'greet', title: 'Greet', origin: 'direct' }),
    ),
    http.get('*/v1/runbooks/' + runbook + '/draft', () =>
      HttpResponse.json(
        { source: draft, revision: 1, diagnostics: [] },
        { headers: { etag: '"r1"' } },
      ),
    ),
  );
  fireEvent.click(await screen.findByRole('button', { name: /^Greet a visitor, Function step/ }));
  const headLink = await screen.findByRole('link', { name: 'greet · Version 2' });
  expect(headLink).toHaveAttribute('href', `/p/${fixture.project.id}/functions/greet`);
});

test('shows no function link for an inline builder step', async () => {
  const runbook = 'rb_greet';
  const draft = [
    'apiVersion: therunbook.app/v1',
    'kind: Runbook',
    'metadata: { id: greet, title: Greet }',
    'spec:',
    '  steps:',
    '    - id: greet',
    '      title: Greet a visitor',
    '      run: { runtime: python@3.12, script: "print(\'hi\')" }',
  ].join('\n');
  open('/p/operations/runbooks/' + runbook + '/editor');
  server.use(
    http.get('*/v1/runbooks/' + runbook, () =>
      HttpResponse.json({ runbook_id: runbook, slug: 'greet', title: 'Greet', origin: 'direct' }),
    ),
    http.get('*/v1/runbooks/' + runbook + '/draft', () =>
      HttpResponse.json(
        { source: draft, revision: 1, diagnostics: [] },
        { headers: { etag: '"r1"' } },
      ),
    ),
  );
  fireEvent.click(await screen.findByRole('button', { name: /^Greet a visitor, Function step/ }));
  expect(await screen.findByLabelText(/Language/)).toBeVisible();
  expect(document.querySelector('a[href*="/functions/greet"]')).toBeNull();
});

test('run details display exact snapshot pins even when the configured selector differs', async () => {
  server.use(http.get('*/v1/meta', () => HttpResponse.json({ capabilities: { functions: true } })));
  const digest = 'sha256:' + 'b'.repeat(64);
  const { step, section } = stepRun('reply', {
    status: 'succeeded',
    step: {
      function: {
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
      },
    },
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RunFunctionDetails
        executionId="exe_test"
        target={{ runtime: 'node', alias: 'reply', environment: 'tools' }}
        step={step}
        section={section}
      />
    </QueryClientProvider>,
  );
  expect(await screen.findByText('node@26 · 26.8.1')).toBeVisible();
  expect(screen.getByText('Incident tools · Version 4')).toBeVisible();
  expect(screen.getByText('reply · Version 3')).toBeVisible();
  expect(screen.getByText(digest)).toBeVisible();
});

function renderRunFunctionDetails({ listStatus = 200, policyEnabled = true, inline = false } = {}) {
  sessionStore.setCookieSession();
  const digest = 'sha256:' + 'b'.repeat(64);
  const { step, section } = stepRun('reply', {
    status: 'succeeded',
    step: {
      function: {
        environment: {
          environment_id: 'tools-node',
          environment_version: 4,
          profile: 'node@26',
          release: '26.8.1',
          image_digest: digest,
        },
        environment_name: 'Incident tools',
        version: inline ? null : { function_id: 'fn_reply', version: 3, digest: 'a'.repeat(64) },
        source_digest: 'a'.repeat(64),
      },
    },
  });
  server.use(
    http.get('*/v1/meta', () => HttpResponse.json({ capabilities: { functions: true } })),
    http.get('*/v1/me', () =>
      HttpResponse.json({
        ...fixture.fixtureMe,
        credential: {
          ...fixture.fixtureMe.credential,
          scopes: ['runbooks:read', 'project:admin'],
        },
      }),
    ),
    http.get(`*/v1/projects/${fixture.project.id}/functions`, () =>
      listStatus === 200
        ? HttpResponse.json({
            items: [
              {
                entry: {
                  name: 'reply',
                  reference: 'functions/reply.py',
                  family: 'python',
                  version: { function_id: 'fn_reply', version: 3, digest: 'a'.repeat(64) },
                },
                author: { kind: 'human', user_id: fixture.fixtureUser.id },
                created_at_ms: 1,
              },
            ],
          })
        : HttpResponse.json({ code: 'auth.forbidden' }, { status: listStatus }),
    ),
    http.get(`*/v1/projects/${fixture.project.id}/function-policy`, () =>
      HttpResponse.json({
        enabled: policyEnabled,
        editors_can_publish: false,
        group_id: null,
        revision: 1,
        writes_blocked: false,
      }),
    ),
    http.get(`*/v1/projects/${fixture.project.id}/function-receipts`, () =>
      HttpResponse.json({ items: [] }),
    ),
  );
  const rootRoute = createRootRoute({
    component: () => (
      <RunFunctionDetails
        executionId="exe_test"
        target={{ runtime: 'node', alias: inline ? undefined : 'reply', environment: 'tools' }}
        projectId={fixture.project.id}
        projectSlug="operations"
        step={step}
        section={section}
      />
    ),
  });
  const router = createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({ initialEntries: ['/'] }),
  });
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

test('resolves a verified write from its run with the same key on retry', async () => {
  renderRunFunctionDetails();
  const keys: string[] = [];
  server.use(
    http.get('*/v1/me', () =>
      HttpResponse.json({
        ...fixture.fixtureMe,
        org: { ...fixture.fixtureMe.org, role: 'owner' },
        credential: {
          ...fixture.fixtureMe.credential,
          scopes: ['executions:read', 'runbooks:publish'],
        },
      }),
    ),
    http.get('*/v1/projects/:p/function-receipts', ({ request }) => {
      const q = new URL(request.url).searchParams;
      expect(q.get('execution_id')).toBe('exe_test');
      return HttpResponse.json({
        items: [
          {
            id: 'receipt1',
            execution_id: 'exe_test',
            step_run_id: q.get('step_run_id'),
            state: 'outcome_unknown',
            node_id: 'reply',
            etag: '"receipt-1"',
          },
        ],
      });
    }),
    http.post('*/v1/projects/:p/function-receipts/:id/resolve', async ({ request }) => {
      expect(request.headers.get('if-match')).toBe('"receipt-1"');
      expect(await request.json()).toEqual({
        action: 'applied',
        provider_ref: 'P1',
        reason: 'Verified',
      });
      keys.push(request.headers.get('idempotency-key')!);
      return keys.length === 1
        ? HttpResponse.json({ code: 'storage.unavailable' }, { status: 503 })
        : HttpResponse.json({ state: 'confirmed' });
    }),
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Resolve receipt' }));
  fireEvent.change(screen.getByLabelText(/Provider reference/), { target: { value: 'P1' } });
  fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'Verified' } });
  fireEvent.click(screen.getByText('Record resolution'));
  await screen.findByRole('alert');
  fireEvent.click(screen.getByText('Record resolution'));
  await waitFor(() => expect(keys).toHaveLength(2));
  expect(keys[0]).toBeTruthy();
  expect(keys[0]).toBe(keys[1]);
});

test('run details link to the exact pinned function version that ran', async () => {
  renderRunFunctionDetails();
  const link = await screen.findByRole('link', { name: 'reply v3' });
  expect(link).toHaveAttribute('href', '/p/operations/functions/reply?version=3');
});

test('run details show the function name without a link when the library cannot be read', async () => {
  renderRunFunctionDetails({ listStatus: 403 });
  expect(await screen.findByText('reply · Version 3')).toBeVisible();
  expect(screen.queryByRole('link', { name: 'reply v3' })).toBeNull();
});

test('run details show the function name without a link when the beta is off', async () => {
  renderRunFunctionDetails({ policyEnabled: false });
  expect(await screen.findByText('reply · Version 3')).toBeVisible();
  expect(screen.queryByRole('link', { name: 'reply v3' })).toBeNull();
});

test('run details show inline code without a function link', async () => {
  renderRunFunctionDetails({ inline: true });
  expect(await screen.findByText('Inline code')).toBeVisible();
  expect(screen.queryByRole('link', { name: /reply/ })).toBeNull();
});

test('opens the pinned version read only from the version search param', async () => {
  open(root + '/greet?version=1');
  const editor = await screen.findByRole('textbox', { name: 'python code' });
  await waitFor(() => expect(editor).toHaveValue(source + '# first version'));
  expect(editor).toHaveAttribute('readonly');
  expect(screen.getByText('Version 1 (read only)')).toBeVisible();
});

test('ignores an invalid version search param and opens the head draft', async () => {
  open(root + '/greet?version=nope');
  const editor = await screen.findByRole('textbox', { name: 'python code' });
  await waitFor(() => expect(editor).toHaveValue(source));
  expect(editor).not.toHaveAttribute('readonly');
  expect(screen.getByText('Latest version 2')).toBeVisible();
});

test('receipt status distinguishes confirmed operations from completed receipts', async () => {
  const states = [
    ['reserved', 'Reserved', 'queued'],
    ['sending', 'Sending', 'running'],
    ['confirmed', 'Operation recorded, outputs pending', 'running'],
    ['completed', 'Operation recorded', 'succeeded'],
    ['outcome_unknown', 'Outcome unknown', 'waiting'],
    ['resolved_no_effect', 'No effect verified', 'skipped'],
    ['future_state', 'future_state', 'skipped'],
    ['constructor', 'constructor', 'skipped'],
  ] as const;
  open('/p/operations/receipts');
  server.use(
    http.get(`*/v1/projects/${fixture.project.id}/function-receipts`, () =>
      HttpResponse.json({
        items: states.map(([state]) => ({ id: state, node_id: 'notify', updated_at_ms: 1, state })),
      }),
    ),
  );
  const status = within(await screen.findByRole('combobox', { name: 'Status' }));
  expect(status.getByRole('option', { name: 'Operation recorded, outputs pending' })).toHaveValue(
    'confirmed',
  );
  expect(status.getByRole('option', { name: /^Operation recorded$/ })).toHaveValue('completed');
  const table = within(await screen.findByRole('table', { name: 'Operation receipts' }));
  for (const [, label, tone] of states)
    expect(table.getByText(label).closest('[data-slot=status-pill]')).toHaveAttribute(
      'data-status',
      tone,
    );
});

test('looks up a linked receipt on the server and uses the latest revision after conflict', async () => {
  const path = '/p/operations/receipts?receipt=linked-receipt';
  const receipt = {
    id: 'linked-receipt',
    node_id: 'notify',
    state: 'outcome_unknown',
    etag: '"receipt-3"',
    updated_at_ms: 1,
  };
  const resolveEtags: (string | null)[] = [];
  open(path);
  server.use(
    http.get('*/v1/me', () =>
      HttpResponse.json({
        ...fixture.fixtureMe,
        org: { ...fixture.fixtureMe.org, role: 'owner' },
        credential: {
          ...fixture.fixtureMe.credential,
          scopes: ['executions:read', 'runbooks:publish'],
        },
      }),
    ),
    http.get(`*/v1/projects/${fixture.project.id}/function-receipts`, ({ request }) => {
      expect(new URL(request.url).searchParams.get('receipt')).toBe(receipt.id);
      return HttpResponse.json({ items: [receipt] });
    }),
    http.post(
      `*/v1/projects/${fixture.project.id}/function-receipts/${receipt.id}/resolve`,
      ({ request }) => {
        resolveEtags.push(request.headers.get('if-match'));
        return resolveEtags.length === 1
          ? HttpResponse.json(
              { code: 'receipt.revision_changed', current: { ...receipt, etag: '"receipt-4"' } },
              { status: 412, headers: { 'content-type': 'application/problem+json' } },
            )
          : HttpResponse.json({ ...receipt, state: 'resolved_no_effect' });
      },
    ),
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Resolve' }));
  fireEvent.change(screen.getByLabelText('Verified outcome'), {
    target: { value: 'no_effect_verified' },
  });
  fireEvent.change(screen.getByLabelText('Reason'), {
    target: { value: 'Checked provider history' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Record resolution' }));
  expect(await screen.findByText(/Review before submitting again/)).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Record resolution' }));
  await waitFor(() => expect(resolveEtags).toEqual(['"receipt-3"', '"receipt-4"']));
});

test('marks a partial publication proposal count until the last page', async () => {
  server.use(
    http.get(`*/v1/projects/${fixture.project.id}/publish-proposals`, ({ request }) => {
      const next = new URL(request.url).searchParams.get('cursor');
      return HttpResponse.json({
        items: [
          {
            proposal_id: next ?? 'first',
            runbook_slug: 'deploy',
            draft_revision: next ? 2 : 1,
            created_at: 1_700_000_000_000,
            proposer: {},
            classification: 'widening',
            status: 'open',
          },
        ],
        next_cursor: next ? null : 'second',
      });
    }),
  );
  open('/p/operations/publish-proposals');
  const list = within(await screen.findByRole('region', { name: 'Proposals' }));
  expect(list.getByText('1+')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
  expect(await list.findByText('2')).toBeVisible();
  expect(list.queryByText('1+')).toBeNull();
});

test('lists the publication inbox and resumes approval on the same proposal after step-up', async () => {
  const id = 'pp_example';
  const inbox = `*/v1/projects/${fixture.project.id}/publish-proposals`;
  const inboxPath = '/p/operations/publish-proposals';
  const seen: { key: string | null; body: unknown }[] = [];
  const proposal = {
    proposal_id: id,
    runbook_slug: 'alert-investigator',
    draft_revision: 4,
    created_at: 1_700_000_000_000,
    expires_at: 1_700_086_400_000,
    proposer: { User: { user_id: fixture.fixtureUser.id, actor: 'agent' } },
    classification: 'widening',
    review_digest: 'reviewed-digest',
    review: {
      classification: 'widening',
      reasons: [{ code: 'function.binding_changed', path: '/spec/steps/0/connections/bigquery' }],
      functions: [],
      before_source: 'old',
      after_source: 'new',
    },
  };
  let approved = false;
  server.use(
    http.get(inbox, () =>
      HttpResponse.json({ items: [{ ...proposal, status: 'open' }], next_cursor: null }),
    ),
    http.get(`${inbox}/${id}`, () =>
      HttpResponse.json({ ...proposal, status: approved ? 'approved' : 'open' }),
    ),
    http.post(`${inbox}/${id}/approve`, async ({ request }) => {
      seen.push({ key: request.headers.get('idempotency-key'), body: await request.json() });
      if (seen.length === 1) {
        return HttpResponse.json(
          { code: 'auth.mfa_step_up', status: 403, fresh_minutes: 15 },
          {
            status: 403,
            headers: { 'content-type': 'application/problem+json' },
          },
        );
      }
      approved = true;
      return HttpResponse.json({ status: 'approved', version: { runbook_version: 2 } });
    }),
  );
  const router = open(inboxPath);
  fireEvent.click(
    await screen.findByRole('link', { name: 'alert-investigator · Draft revision 4' }),
  );
  expect(await screen.findByText('Function reach · Widening')).toBeVisible();
  expect(screen.getByText(/Connection policy or effects changed/)).toBeVisible();
  const completeStepUp = vi.fn(async () => true);
  const unregister = registerStepUpHandler(completeStepUp);
  try {
    fireEvent.click(screen.getByRole('button', { name: 'Approve and publish' }));
    await waitFor(() => expect(seen).toHaveLength(2));
    expect(completeStepUp).toHaveBeenCalledOnce();
    expect(seen[0]).toEqual(seen[1]);
    expect(seen[1]!.body).toEqual({ review_digest: 'reviewed-digest' });
    expect(router.state.location.pathname).toContain(`/publish-proposals/${id}`);
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Approve and publish' })).toBeNull(),
    );
  } finally {
    unregister();
  }
});

test('separates source, code, privilege and policy changes and says why a review went stale', async () => {
  const id = 'pp_stale';
  const inbox = `*/v1/projects/${fixture.project.id}/publish-proposals`;
  const binding = (privilege: string, rules: unknown) => ({
    pin: { connection_id: 'cred_bq', fingerprint: 'f', privilege, permits_mutation: false },
    rules,
  });
  const step = (connections: Record<string, unknown>) => ({
    node: 'dedup',
    source_digest: 'd1',
    version: { function_id: 'fn_dedup', version: 1, digest: 'd1' },
    connections,
  });
  const proposal = {
    proposal_id: id,
    runbook_slug: 'alert-investigator',
    draft_revision: 5,
    created_at: 1_700_000_000_000,
    expires_at: 1_700_086_400_000,
    proposer: { User: { user_id: fixture.fixtureUser.id, actor: 'agent' } },
    classification: 'widening',
    review_digest: 'reviewed-digest',
    status: 'open',
    review: {
      classification: 'widening',
      reasons: [
        { code: 'function.environment_updated', path: '/spec/steps/0/run' },
        { code: 'function.binding_added', path: '/spec/steps/0/connections/gcs' },
        { code: 'function.binding_changed', path: '/spec/steps/0/connections/bigquery' },
      ],
      functions: [
        {
          before: step({ bigquery: binding('read', { routes: [] }), slack: binding('read', {}) }),
          after: step({
            bigquery: binding('read', { routes: [{ id: 'q' }] }),
            slack: binding('write', {}),
            gcs: binding('read', {}),
          }),
        },
      ],
      before_source: 'old',
      after_source: 'new',
    },
  };
  server.use(
    http.get(`${inbox}/${id}`, () => HttpResponse.json(proposal)),
    http.post(`${inbox}/${id}/approve`, () =>
      HttpResponse.json(
        { code: 'publish.proposal_stale', status: 409, reason_code: 'function.head_changed' },
        { status: 409, headers: { 'content-type': 'application/problem+json' } },
      ),
    ),
  );
  open(`/p/operations/publish-proposals/${id}`);
  expect(await screen.findByRole('heading', { name: 'Source changes' })).toBeVisible();
  expect(screen.getByRole('heading', { name: 'Function changes' })).toBeVisible();
  for (const [group, reason] of [
    ['Code and runtime', /Built-in runtime image updated/],
    ['Connection privileges', /Connection added/],
    ['Connection policy', /Connection policy or effects changed/],
  ] as const) {
    const heading = screen.getByRole('heading', { name: group });
    expect(within(heading.parentElement!).getByText(reason)).toBeVisible();
  }
  expect(screen.getByText('slack · Privilege read → write')).toBeVisible();
  expect(screen.getByText('bigquery · Policy changed')).toBeVisible();
  expect(screen.getByText('gcs · Added · read')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Approve and publish' }));
  expect(
    await screen.findByText(/A referenced function has a newer library version\./),
  ).toBeVisible();
});

test('the legacy disabled error points to the current functions setting', () => {
  expect(functionError(new ApiError({ code: 'function.beta_disabled', status: 403 }))).toBe(
    'Enable functions in project settings.',
  );
});

test.each([
  ['pagerduty_trigger', /Trigger a PagerDuty incident/],
  ['pagerduty_resolve', /Resolve a PagerDuty incident/],
  ['run_failed_page', /Page on failed runs/],
] as const)('starts a reviewable %s library draft with a valid contract', async (name, label) => {
  open(root, { items: [] });
  fireEvent.keyDown(await screen.findByRole('button', { name: 'From template' }), { key: 'Enter' });
  fireEvent.click(await screen.findByRole('menuitem', { name: label }));
  expect(await screen.findByRole('textbox', { name: /Function name/ })).toHaveValue(name);
  const editor = await screen.findByRole('textbox', { name: 'python code' });
  const { readContract } = await import('./contract');
  expect(
    readContract((editor as HTMLTextAreaElement).value, 'python')?.contract.connections,
  ).toEqual(['pagerduty-events']);
  expect(screen.getByRole('button', { name: 'Save version' })).toBeEnabled();
});

test('shows recorded attempts and opens the right logs without turning missing measurements into zeros', async () => {
  const router = open(root + '/greet?runRange=24h&runVersion=2&runStatus=failed&runbook=ops');
  const row = {
    id: 'sr_one-4',
    source: 'runbook',
    at_ms: 1234,
    version: 2,
    status: 'failed',
    attempt: 1,
    runbook: 'ops',
    runbook_id: 'rb_ops',
    step: 'notify',
    step_run_id: 'sr_one',
    execution_id: 'exe_one',
    duration_ms: null,
    exit_code: null,
  };
  const requests: URLSearchParams[] = [];
  server.use(
    http.get(libraryUrl + '/greet/runs', ({ request }) => {
      requests.push(new URL(request.url).searchParams);
      return HttpResponse.json({
        items: [row],
        metrics: [
          {
            version: 2,
            runs: 1,
            failure_rate: 1,
            median_ms: null,
            slowest_ms: null,
            exit_codes: { unknown: 1 },
          },
        ],
        next_cursor: null,
        truncated: false,
      });
    }),
    http.get(libraryUrl + '/greet/runs/sr_one-4', () =>
      HttpResponse.json({
        run: row,
        inputs: { sample: 123 },
        outputs: {},
        logs: ['Request failed'],
      }),
    ),
  );
  const table = await screen.findByRole('table', { name: 'Recent runs' });
  expect(within(table).getAllByText('Not recorded')).toHaveLength(2);
  expect(within(table).getByRole('link', { name: 'notify' })).toHaveAttribute(
    'href',
    '/x/exe_one?step=sr_one',
  );
  expect(Object.fromEntries(requests[0]!)).toMatchObject({
    range: '24h',
    version: '2',
    status: 'failed',
    runbook: 'ops',
  });
  fireEvent.change(screen.getByRole('combobox', { name: 'Time range' }), {
    target: { value: '30d' },
  });
  await waitFor(() => expect(router.state.location.searchStr).toContain('runRange=30d'));
  fireEvent.click(
    within(await screen.findByRole('table', { name: 'Recent runs' })).getByRole('button', {
      name: /Open run/,
    }),
  );
  expect(await screen.findByText('Request failed')).toBeVisible();
  expect(screen.getByText(/"sample": 123/)).toBeVisible();
});
