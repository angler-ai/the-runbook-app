import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { queryKeys } from '../../api/query-keys';
import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import Messages from './Messages';
import type { Action } from './types';

function review(props: Partial<Action>, withTool = false, client = new QueryClient()) {
  const decide = vi.fn();
  const action: Action = {
    id: 'a',
    title: 'Review change',
    summary: 'Proposed values',
    tool: 'publish_runbook',
    fields: [],
    destructive: false,
    status: 'pending',
    ...props,
  };
  const tool = {
    type: 'tool' as const,
    name: action.tool,
    title: 'Save draft',
    id: 'tool',
    status: 'done' as const,
  };
  const conversation = {
    id: 'c',
    created_at: '',
    updated_at: '',
    title: 'Review',
    messages: [
      {
        id: 'reply',
        role: 'assistant' as const,
        blocks: [{ type: 'action' as const, action }, ...(withTool ? [tool] : [])],
      },
    ],
  };
  render(
    <QueryClientProvider client={client}>
      <Messages conversation={conversation} disabled={false} decide={decide} />
    </QueryClientProvider>,
  );
  return decide;
}
it('shows the publication review after the full diff and requires review of warnings before Confirm', async () => {
  const user = userEvent.setup();
  const decide = review({
    fields: [
      {
        label: 'Publication review',
        value: JSON.stringify({
          classification: 'Changed',
          function_changes: ['send_notification v2 → v3'],
          warnings: ['Production access required.'],
          diagnostics: [{ line: 27, message: 'Review timeout.' }],
        }),
      },
    ],
    diff: { language: 'yaml', before: '', after: 'step\n'.repeat(100) + 'last line' },
  });
  const warning = screen.getByText('Production access required.');
  expect(
    screen.getByText(/last line/).compareDocumentPosition(warning) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  expect(screen.getByText('send_notification v2 → v3')).toBeVisible();
  expect(screen.getByText(/Review timeout/)).toBeVisible();
  const confirm = screen.getByRole('button', { name: 'Confirm' });
  expect(confirm).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Dismiss' })).toBeEnabled();
  await user.click(screen.getByRole('checkbox', { name: /reviewed the warnings/i }));
  await user.click(confirm);
  expect(decide).toHaveBeenCalledWith('a', 'confirm');
});
it('keeps malformed review data visible and never treats it as a clean review', () => {
  review({ fields: [{ label: 'Publication review', value: '{"warnings":[' }] });
  expect(screen.getByText('{"warnings":[')).toBeVisible();
  expect(screen.getByRole('button', { name: 'Confirm' })).toBeDisabled();
});
it('shows step outputs, checklist entries and verdict, preserving false and zero values', () => {
  review({
    tool: 'complete_step',
    fields: [
      { label: 'outputs', value: '{"checks_passed":0,"region":"us-west"}' },
      { label: 'checklist', value: '{"Smoke tests passed":true,"Health checks confirmed":false}' },
      { label: 'verdict', value: 'fail' },
    ],
  });
  expect(screen.getByText('checks_passed')).toBeVisible();
  expect(screen.getByText('0')).toBeVisible();
  expect(screen.getByText('Health checks confirmed')).toBeVisible();
  expect(screen.getByText('false')).toBeVisible();
  expect(screen.getByText('fail')).toBeVisible();
  expect(screen.getByRole('button', { name: 'Confirm' })).toBeEnabled();
});
it('keeps exact output keys and JSON types on a step report and shows each completed item', () => {
  review({
    tool: 'complete_step',
    fields: [
      { label: 'Check verdict', value: 'warn' },
      { label: 'Output · latency_ms', value: '22' },
      { label: 'Output · label', value: '"22"' },
      { label: 'Output · nested', value: '{"region":"us-west","ok":false}' },
      { label: 'Completed', value: 'Review build' },
      { label: 'Completed', value: 'Read logs' },
    ],
  });
  expect(screen.getByText('Output · latency_ms')).toBeVisible();
  expect(screen.getByText('22')).toBeVisible();
  expect(screen.getByText('"22"')).toBeVisible();
  expect(screen.getByText(/"region":\s*"us-west"/)).toHaveTextContent(/"ok":\s*false/);
  expect(screen.getByText('Review build')).toBeVisible();
  expect(screen.getByText('Read logs')).toBeVisible();
});

it.each([
  ['failed', '{"error":{"code":"auth.scope_missing"}}', /Ask a project administrator/],
  ['succeeded', '{"revision":2,"diagnostics":[]}', /Saved draft revision 2/],
] as const)('summarizes %s draft results and retains tool details', (status, json, message) => {
  const text = json + '\nnext_action: request_human';
  review({ tool: 'save_runbook_draft', status, result: { text } });
  expect(screen.getByText(message)).toBeVisible();
  expect(screen.queryByText(/^Saves a draft/)).toBeNull();
  expect(screen.getByText(/next_action/)).not.toBeVisible();
  fireEvent.click(screen.getByText('Response details'));
  expect(screen.getByText(/next_action/)).toBeVisible();
});

it('does not describe a proposed change as done when the tool only prepared it', () => {
  review({ tool: 'save_runbook_draft' }, true);
  expect(screen.getByText('Waiting for confirmation')).toBeVisible();
  expect(screen.queryByText('Save draft · done')).toBeNull();
});

function catalog() {
  const client = new QueryClient();
  client.setQueryData(queryKeys.me, { org: { id: 'org' } });
  client.setQueryData(queryKeys.projects('org'), [
    { id: 'prj_1', slug: 'ops', title: 'Operations' },
  ]);
  client.setQueryData(queryKeys.runbooks('prj_1'), [
    { runbook_id: 'rb_1', slug: 'daily', title: 'Daily' },
  ]);
  client.setQueryData(['projects', 'prj_1', 'functions'], {
    items: [{ entry: { name: 'summarize', version: { function_id: 'fn_1' } } }],
  });
  client.setQueryData(['projects', 'prj_1', 'skills'], {
    items: [{ name: 'Triage', hash: 'hash_1' }],
  });
  client.setQueryData(['runner-status', 'org'], { install_id: 'install_1' });
  client.setQueryData(['runner-proxy', 'install_1', '/projects/prj_1/agents'], {
    items: [{ name: 'On call', id: 'agent_1' }],
  });
  client.setQueryData(queryKeys.execution('exe_1'), {
    id: 'exe_1',
    project_id: 'prj_1',
    title: 'Morning checks',
  });
  return client;
}

it('shows trusted names and keeps the exact IDs available without fetching anything', async () => {
  const client = catalog();
  review(
    {
      tool: 'save_runbook_draft',
      project_id: 'prj_1',
      fields: [
        { label: 'expected_revision', value: '1' },
        { label: 'project', value: 'prj_1' },
        { label: 'runbook', value: 'rb_1' },
      ],
    },
    false,
    client,
  );
  expect(screen.getByText('Based on revision')).toBeVisible();
  expect(
    screen.getByText("Saves revision 2 of the draft. The live version doesn't change."),
  ).toBeVisible();
  for (const [name, id] of [
    ['Daily', 'rb_1'],
    ['Operations', 'prj_1'],
  ] as const) {
    expect(screen.getByText(id)).not.toBeVisible();
    await userEvent.click(screen.getByText(name));
    expect(screen.getByText(id)).toBeVisible();
  }
  expect(client.isFetching()).toBe(0);
});

it.each([
  ['function_id', 'fn_1', 'summarize'],
  ['skill_hash', 'hash_1', 'Triage'],
  ['agent_id', 'agent_1', 'On call'],
  ['Run', 'exe_1', 'Morning checks'],
])('uses the cached %s name only in the right project', (label, value, name) => {
  review(
    {
      project_id: 'prj_1',
      fields: [
        { label, value },
        { label: 'install_id', value: 'install_1' },
      ],
    },
    false,
    catalog(),
  );
  expect(screen.getByText(name)).toBeVisible();
  expect(screen.getByText(value)).not.toBeVisible();
});

it('keeps raw IDs when the project or runner does not match, ignoring claims in text', () => {
  review(
    {
      tool: 'unrecognized',
      summary: 'Daily',
      project_id: 'prj_other',
      fields: [
        { label: 'runbook', value: 'rb_1' },
        { label: 'agent_id', value: 'agent_1' },
        { label: 'install_id', value: 'install_other' },
      ],
    },
    false,
    catalog(),
  );
  expect(screen.getByText('rb_1')).toBeVisible();
  expect(screen.getByText('agent_1')).toBeVisible();
  expect(screen.queryByText('Daily')).toBeNull();
  expect(screen.getByText('Check the values, then confirm.')).toBeVisible();
});

it('describes publication using the specified revision', () => {
  review({ fields: [{ label: 'revision', value: '2' }] });
  expect(screen.getByText('Makes revision 2 live. New runs use it.')).toBeVisible();
});

it('updates when catalog data arrives and drops the name when the catalog disappears', () => {
  const client = catalog();
  const key = queryKeys.runbooks('prj_1');
  client.removeQueries({ queryKey: key });
  review({ project_id: 'prj_1', fields: [{ label: 'runbook', value: 'rb_1' }] }, false, client);
  expect(screen.getByText('rb_1')).toBeVisible();
  act(() => {
    client.setQueryData(key, [{ runbook_id: 'rb_1', title: 'Daily' }]);
  });
  expect(screen.getByText('Daily')).toBeVisible();
  act(() => client.removeQueries({ queryKey: key }));
  expect(screen.queryByText('Daily')).toBeNull();
  expect(screen.getByText('rb_1')).toBeVisible();
});

it('does not reuse a matching agent ID across installations', () => {
  review(
    {
      tool: 'update_runner_agent',
      project_id: 'prj_1',
      fields: [
        { label: 'install_id', value: 'install_2' },
        { label: 'agent_id', value: 'agent_1' },
      ],
    },
    false,
    catalog(),
  );
  expect(screen.getByText('agent_1')).toBeVisible();
  expect(screen.queryByText('On call')).toBeNull();
});

it('treats revision zero as a new runbook', () => {
  review({ tool: 'save_runbook_draft', fields: [{ label: 'expected_revision', value: '0' }] });
  expect(screen.getByText('Creates a new runbook as an unpublished draft.')).toBeVisible();
});
