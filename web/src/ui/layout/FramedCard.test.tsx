import { render, screen, within } from '@testing-library/react';
import { expect, test } from 'vitest';
import { FramedCard } from './FramedCard';

test.each([2, 3] as const)('labels the region with its level %i heading', (level) => {
  render(
    <FramedCard
      title="Needs you"
      count={2}
      action={<a href="/tasks">Open inbox</a>}
      headingLevel={level}
    >
      Review
    </FramedCard>,
  );
  const card = screen.getByRole('region', { name: 'Needs you' });
  expect(within(card).getByRole('heading', { name: 'Needs you', level }).id).toBe(
    card.getAttribute('aria-labelledby'),
  );
  expect(within(card).getByRole('link')).toHaveTextContent('Open inbox');
  expect(card).toHaveTextContent('Review');
});
