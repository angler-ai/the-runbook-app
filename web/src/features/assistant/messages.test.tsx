import links from '../../../../api/examples/assistant-links.json';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { safeUrl } from '../../lib/appUrl';
import { AssistantMarkdown } from './AssistantMarkdown';
import { applyEvent, streamTurn } from './turn';
import type { Message } from './types';

describe('Assistant content', () => {
  it('never loads images or makes off-site links interactive', () => {
    const { container } = render(
      <AssistantMarkdown
        text={`**Review** [run](/x/123) [local](${location.origin}/p/a)
![leak](https://example.com/private) ![relative](/track)
<img src="https://example.com" onerror="alert(1)"> <iframe src="//example.com"></iframe>
[steal](//example.com/path) [script](javascript:alert%281%29) [mail](mailto:user@example.com)
<https://example.com> [fake](${location.origin}@example.com) [encoded](javascript&#58;alert)
[ref][tracker]

[tracker]: https://example.com/log`}
      />,
    );
    expect(container.querySelector('img,iframe,script,object,video,svg,[src]')).toBeNull();
    expect(screen.getAllByRole('link').map((a) => a.getAttribute('href'))).toEqual([
      location.origin + '/x/123',
      location.origin + '/p/a',
    ]);
    expect(container).toHaveTextContent('//example.com/path');
    expect(container.querySelector('strong')).toHaveTextContent('Review');
  });
  it.each([
    '//evil.test',
    '/\\evil.test',
    'javascript:alert(1)',
    'data:text/html,x',
    'blob:' + location.origin + '/id',
    'https://[bad',
    'https://example.com',
    '',
  ])('rejects %s on cards too', (href) => expect(safeUrl(href)).toBeUndefined());
  it('updates in place and keeps text separated by tools', () => {
    let history: Message[] = [{ id: 'reply', role: 'assistant', blocks: [] }];
    const tool = { id: 't', name: 'read', title: 'Read run' };
    for (const [event, data] of [
      ['text', { delta: 'Hi' }],
      ['text', { delta: '!' }],
      ['tool', { ...tool, status: 'running' }],
      ['text', { delta: 'OK' }],
      ['tool', { ...tool, status: 'done' }],
      ['cost', { turn_usd: 0.05 }],
    ] as const) {
      history = applyEvent(history, { event, data: JSON.stringify(data) });
    }
    expect(history[0]).toMatchObject({
      cost_usd: 0.05,
      blocks: [
        { type: 'text', text: 'Hi!' },
        { type: 'tool', status: 'done' },
        { type: 'text', text: 'OK' },
      ],
    });
  });
  it('treats an unfinished stream as interrupted', async () => {
    await expect(
      streamTurn(
        new Response('event: text\ndata: {"delta":"hi"}\n\n').body!,
        new AbortController().signal,
        () => {},
      ),
    ).rejects.toThrow(/connection/i);
  });
});

it('replaces the original proposal with the recorded result', () => {
  const history: Message[] = [
    {
      id: 'proposal',
      role: 'assistant',
      blocks: [
        {
          type: 'action',
          action: {
            id: 'a',
            tool: 'save',
            title: 'Save',
            summary: 'Draft',
            destructive: false,
            fields: [],
            status: 'pending',
          },
        },
      ],
    },
    { id: 'next', role: 'assistant', blocks: [] },
  ];
  const updated = applyEvent(history, {
    event: 'action',
    data: JSON.stringify({ id: 'a', status: 'failed', result: { text: 'Ask an editor.' } }),
  });
  expect(updated[0]?.blocks[0]).toMatchObject({
    action: { status: 'failed', result: { text: 'Ask an editor.' } },
  });
  expect(updated[1]?.blocks).toEqual([]);
});

it('allows only the application paths in the shared core and web fixture', () => {
  for (const { input, expected } of links) {
    expect(safeUrl(input), input).toBe(expected === null ? undefined : location.origin + expected);
  }
});

it('leaves consent links, URL tricks and same-origin API requests as visible text', () => {
  const { container } = render(
    <AssistantMarkdown
      text={`[Approve](/device?user_code=ABCD) [Continue](${location.origin}/oauth/consent) [Authorize](/v1/me) [Run](/x/id#next) [Task](/tasks?next=evil) [Login](/sign-in) [Root](/p/a/../../tasks)`}
    />,
  );
  expect(Array.from(container.querySelectorAll('a'), (a) => a.href)).toEqual([
    location.origin + '/x/id',
    location.origin + '/tasks',
  ]);
  expect(container).toHaveTextContent('/device?user_code=ABCD');
});
