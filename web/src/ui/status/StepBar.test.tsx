import { render, screen } from '@testing-library/react';
import { expect, test } from 'vitest';
import { StepBar } from './StepBar';

test('omits a run with no steps', () => {
  expect(render(<StepBar steps={[]} label="No steps" />).container).toBeEmptyDOMElement();
});
test('shows each step in order through twelve', () => {
  const steps = ['done', 'done', 'waiting', 'pending', 'pending', 'skipped'] as const;
  render(<StepBar steps={steps} label="Two done" />);
  const bar = screen.getByRole('img', { name: 'Two done' });
  expect([...bar.children].map((segment) => segment.getAttribute('data-state'))).toEqual(steps);
});
test('groups forty steps by state, in proportion to their counts', () => {
  const states = ['done', 'running', 'failed', 'pending', 'waiting', 'skipped'] as const;
  render(<StepBar steps={Array.from({ length: 40 }, (_, i) => states[i % 6]!)} label="40 steps" />);
  const bar = screen.getByRole('img', { name: '40 steps' });
  expect(bar.children).toHaveLength(6);
  expect(bar.querySelector('[data-state="done"]')).toHaveStyle({ flexGrow: '7' });
  expect(bar.querySelector('[data-state="skipped"]')).toHaveStyle({ flexGrow: '6' });
});
