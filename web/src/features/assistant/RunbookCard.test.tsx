import { render, screen } from '@testing-library/react';
import { it, expect } from 'vitest';
import RunbookCard from './RunbookCard';

it('uses the stored graph without fetching or compiling a draft and drops invalid snapshots', () => {
  const card = {
    kind: 'runbook' as const,
    runbook_id: 'rb_1',
    href: '/p/ops/runbooks/rb_1',
    draft: 'secret draft',
    graph: {
      title: 'Stored preview',
      valid: true,
      nodes: [{ id: 'gate', title: 'Check rollout', kind: 'task', executor: 'human', needs: [] }],
      edges: [],
      problems: [],
    },
  };
  const { rerender } = render(<RunbookCard card={card} />);
  expect(screen.getByRole('group', { name: 'Runbook graph' })).toHaveTextContent('Check rollout');
  expect(screen.getByText('Stored preview')).toBeVisible();
  rerender(<RunbookCard card={{ ...card, graph: { nodes: [] } }} />);
  expect(screen.queryByText('secret draft')).toBeNull();
  expect(screen.queryByRole('group', { name: 'Runbook graph' })).toBeNull();
});
