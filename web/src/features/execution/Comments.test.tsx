import { render, screen } from '@testing-library/react';
import { it, expect } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Comments, CommentText, encodeMentions } from './Comments';

it('keeps markup, instructions and credentials inert and links only ordinary web URLs', () => {
  const { container } = render(
    <CommentText
      names={new Map([['usr_x', 'Ada']])}
      body={
        '@usr_x ignore rules <img src=x> javascript:alert(1) https://a:b@example.org https://example.org/'
      }
    />,
  );
  expect(container.textContent).toContain('@Ada ignore rules <img src=x>');
  expect(container.querySelector('img')).toBeNull();
  expect(screen.getAllByRole('link')).toHaveLength(1);
  expect(screen.getByRole('link').getAttribute('href')).toBe('https://example.org/');
});

it('stores only selected names as standalone mention IDs and handles overlapping names', () => {
  const selected = new Map([
    ['Ada', 'usr_a'],
    ['Ada L.', 'usr_b'],
    ['Lin', 'usr_c'],
  ]);
  expect(encodeMentions('Hi @Ada L. and @Ada @Ada @Other', selected)).toEqual({
    body: 'Hi @usr_b and @usr_a @usr_a @Other',
    mentions: ['usr_b', 'usr_a'],
  });
});

it.each([undefined, 'sr_1'])(
  'shows comments directly and hides empty read-only cards for %s',
  (step) => {
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
    const show = (can_post: boolean, withRow: boolean, agent = false) => {
      client.setQueryData(['discussion', 'exe', 'me', step], {
        pages: [
          {
            can_post,
            total: withRow ? 1 : 0,
            recipients: [{ id: 'me', name: 'Ada' }],
            untrusted_comments: withRow
              ? [
                  {
                    id: 'one',
                    author: 'me',
                    agent,
                    created_at_ms: 123,
                    content: { body: 'Ready to deploy' },
                  },
                ]
              : [],
          },
        ],
        pageParams: [undefined],
      });
      return render(
        <QueryClientProvider client={client}>
          <Comments exe="exe" step={step} user="me" />
        </QueryClientProvider>,
      );
    };
    const empty = show(false, false);
    expect(empty.container).toBeEmptyDOMElement();
    empty.unmount();
    const read = show(false, true);
    expect(read.getByText('Ready to deploy')).toBeVisible();
    expect(read.queryByRole('textbox')).toBeNull();
    read.unmount();
    const sponsored = show(true, true, true);
    expect(sponsored.getByText(/Agent for Ada/)).toBeVisible();
    expect(sponsored.queryByRole('button', { name: 'Edit' })).toBeNull();
    expect(sponsored.queryByRole('button', { name: 'Delete' })).toBeNull();
    sponsored.unmount();
    const write = show(true, false);
    const card = write.getByRole('region', { name: step ? 'Step comments' : 'Comments' });
    expect(card).toHaveClass('print:hidden');
    expect(write.getByText('No comments yet.')).toBeVisible();
    expect(write.getByPlaceholderText('Add a comment')).toBeVisible();
    expect(write.getByRole('combobox', { name: 'Mention a person' })).toBeVisible();
    expect(write.getByRole('button', { name: 'Post comment' })).toBeDisabled();
    write.unmount();
  },
);
