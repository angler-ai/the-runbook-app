import { fireEvent, render, screen, within } from '@testing-library/react';
import { expect, it } from 'vitest';
import { StepOutputs } from './StepOutputs';

it('keeps short single-line output values literal and renders multiline strings as markdown', async () => {
  const literals = ['__init__', '# 42', '> 5 errors', '1. done', '---', '[x](y)'];
  const outputs = {
    ...Object.fromEntries(literals.map((value, index) => [`literal_${index}`, value])),
    details: '**Result**\n\nMore details.',
  };
  render(<StepOutputs stepId="step" outputs={outputs} nameOf={(id) => id} />);
  fireEvent.click(screen.getByRole('button', { name: 'Outputs (7)' }));
  expect(await screen.findByText('Result', { selector: 'strong' })).toBeInTheDocument();
  for (const [index, value] of literals.entries()) {
    const row = screen.getByRole('row', { name: new RegExp(`^literal_${index}`) });
    const cell = within(row).getByRole('cell');
    expect(cell.textContent).toBe(value);
    expect(within(cell).getByText(value)).toHaveClass('font-mono');
  }
});
