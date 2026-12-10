import { render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { RunMarkdown } from './RunMarkdown';

const { loadError } = vi.hoisted(() => ({ loadError: new Error('Markdown chunk unavailable') }));

vi.mock('./RunMarkdownContent', () => {
  throw loadError;
});

it('falls back to literal text when the markdown chunk fails to load', async () => {
  const onCaughtError = vi.fn();
  render(<RunMarkdown text="**Result**" />, { onCaughtError });
  await waitFor(() =>
    expect(onCaughtError).toHaveBeenCalledWith(
      expect.objectContaining({ cause: loadError }),
      expect.anything(),
    ),
  );
  expect(screen.getByText('**Result**')).toHaveClass('whitespace-pre-wrap');
});
