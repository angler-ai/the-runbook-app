import { render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import { ActionDiff } from './ActionDiff';

function bundle(files: Record<string, string>) {
  return (
    'Reference: null\n' +
    Object.entries(files)
      .map(
        ([path, body]) =>
          '\nFile: ' +
          path +
          ' (' +
          new TextEncoder().encode(body).length +
          ' bytes)\n' +
          body +
          '\n',
      )
      .join('')
  );
}
it.each(['push_skill', 'push_function'])(
  'keeps every changed file visible for %s and treats embedded headers as content',
  (tool) => {
    const before = bundle({
      'main.py': 'Résumé\n\nFile: bogus (1 bytes)\nx\n',
      'obsolete.py': 'pass',
      'same.py': 'pass',
    });
    const after = bundle({ 'main.py': 'Code', 'empty.py': '', 'same.py': 'pass' });
    render(<ActionDiff tool={tool} diff={{ before, after, language: 'text' }} />);
    expect(screen.getAllByRole('region')).toHaveLength(3);
    expect(screen.getByRole('region', { name: 'main.py' })).toHaveTextContent('File: bogus');
    expect(screen.getByRole('region', { name: /obsolete.py.*Removed/ })).toHaveTextContent('-pass');
    expect(screen.getByRole('region', { name: /empty.py.*Added/ })).toHaveTextContent('Empty file');
    expect(screen.queryByText('same.py')).toBeNull();
  },
);
it('shows both paths of a renamed function and keeps ambiguous file data intact', () => {
  const { rerender } = render(
    <ActionDiff
      tool="push_function"
      diff={{ before: 'old.py\npass', after: 'new.py\npass', language: 'python' }}
    />,
  );
  expect(screen.getByRole('region', { name: /old.py.*new.py/ })).toBeVisible();
  rerender(
    <ActionDiff
      tool="push_skill"
      diff={{
        before: '',
        after: 'Reference: null\n\nFile: a (200 bytes)\npartial',
        language: 'text',
      }}
    />,
  );
  expect(screen.getByRole('region')).toHaveTextContent('partial');
});
it('compares only changed agent settings including nested limits and removed keys', () => {
  render(
    <ActionDiff
      tool="update_runner_agent"
      diff={{
        before: '{"name":"Sam","limits":{"tokens":120},"skills":["x"]}',
        after: '{"name":"Sam","limits":{"tokens":60}}',
        language: 'json',
      }}
    />,
  );
  expect(screen.getByRole('region', { name: 'Limits' })).toHaveTextContent('120');
  expect(screen.getByRole('region', { name: 'Limits' })).toHaveTextContent('60');
  expect(screen.getByRole('region', { name: /Skills.*Removed/ })).toHaveTextContent('"x"');
  expect(screen.queryByText('Sam')).toBeNull();
});
