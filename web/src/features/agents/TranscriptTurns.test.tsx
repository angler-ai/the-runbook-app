import { render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import { TranscriptTurns } from './TranscriptTurns';
it('folds tools under model turns and treats results as text', () => {
  const { container } = render(
    <TranscriptTurns
      entries={[
        { seq: 1, entry: { role: 'model', value: 'Hello' } },
        {
          seq: 2,
          entry: {
            role: 'tool',
            value: { tool: 'read', duration_ms: 42, result: '<img src=x onerror=alert()>' },
          },
        },
      ]}
    />,
  );
  expect(screen.getByText('Turn 1')).toBeVisible();
  expect(screen.getByText(/read · 42 ms/)).toBeVisible();
  expect(container.querySelector('img')).toBeNull();
  expect(container.querySelector('details')).not.toHaveAttribute('open');
});
it('identifies a failed call and previews the result as a single text line', () => {
  const { container } = render(
    <TranscriptTurns
      entries={[
        {
          seq: 1,
          entry: { role: 'tool', value: { tool: 'lookup', result: { error: 'missing\nfile' } } },
        },
      ]}
    />,
  );
  expect(container.querySelector('summary')).toHaveTextContent('lookup · Failed · missing file');
  expect(container.querySelector('details')).not.toHaveAttribute('open');
});
