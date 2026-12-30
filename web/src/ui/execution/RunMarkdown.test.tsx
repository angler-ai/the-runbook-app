import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { AppNavigation } from '../AppLink';
import { RunMarkdown } from './RunMarkdown';

async function renderMarkdown(text: string) {
  render(<RunMarkdown text={text} slot="test-markdown" />);
  const content = await screen.findByText('Result');
  const root = content.closest('[data-slot="test-markdown"]') as HTMLElement;
  return { root, ...within(root) };
}

describe('RunMarkdown', () => {
  it('opens links to this app in place and other links in a new tab', async () => {
    const follow = vi.fn();
    const app = location.origin + '/x/exe_1';
    const text = `Result: [this run](${app}), [a file](${location.origin}/api/file) and [docs](https://docs.test/a)`;
    render(
      <AppNavigation value={follow}>
        <RunMarkdown text={text} />
      </AppNavigation>,
    );
    const link = await screen.findByRole('link', { name: 'this run' });
    expect(link).toHaveAttribute('href', app);
    expect(link).not.toHaveAttribute('target');
    expect(fireEvent.click(link)).toBe(false);
    expect(follow).toHaveBeenCalledExactlyOnceWith('/x/exe_1');
    // A new tab or window stays with the browser.
    link.addEventListener('click', (event) => event.preventDefault());
    fireEvent.click(link, { metaKey: true });
    fireEvent.click(link, { ctrlKey: true });
    expect(follow).toHaveBeenCalledOnce();
    for (const name of ['a file', 'docs'])
      expect(screen.getByRole('link', { name })).toHaveAttribute('target', '_blank');
  });

  it('renders deep blockquotes literally without parsing them', async () => {
    // This used to wait (with the default one-second timeout) for the lazily
    // loaded parser to overflow the stack, which flaked on a busy machine.
    const onCaughtError = vi.fn();
    const text = '>'.repeat(4000) + ' Result';
    const { container } = render(<RunMarkdown text={text} />, { onCaughtError });
    // Let the parser chunk load and any pending render settle.
    await act(async () => {
      await import('./RunMarkdownContent');
    });
    expect(container.querySelector('.whitespace-pre-wrap')?.textContent).toBe(text);
    expect(onCaughtError).not.toHaveBeenCalled();
  });

  it('still renders ordinary nested blockquotes as markdown', async () => {
    const text = '> > > Result\n\n' + '> '.repeat(32) + 'Deepest allowed';
    const { root } = await renderMarkdown(text);
    expect(root.querySelectorAll('blockquote')).toHaveLength(35);
    expect(root.querySelector('.whitespace-pre-wrap')).toBeNull();
  });

  it('renders oversized markdown literally even with the parser loaded', async () => {
    const text = '# Heading\n' + 'x'.repeat(8192);
    const { container } = render(
      <>
        <RunMarkdown text={text} />
        <RunMarkdown text="# Result" />
      </>,
    );
    await screen.findByRole('heading', { name: 'Result' });
    expect(container.querySelector('.whitespace-pre-wrap')?.textContent).toBe(text);
    expect(screen.queryByRole('heading', { name: 'Heading' })).toBeNull();
  });

  it('escapes raw HTML, renders image alt text, and only links approved protocols', async () => {
    const markdown = await renderMarkdown(
      '# Result\n\n<script>alert(1)</script>\n\n<img src="https://bad.test/raw.png">\n\n' +
        '![Chart](https://bad.test/chart.png)\n\n' +
        '[Bad](javascript:alert%281%29) [Data](data:text/html,bad) [Relative](/help) ' +
        '[External](https://example.test) [Http](http://example.test) [Mail](mailto:ops@example.test)',
    );
    expect(markdown.root).toHaveTextContent('<script>alert(1)</script>');
    expect(markdown.root.querySelector('script')).toBeNull();
    expect(markdown.root).toHaveTextContent('<img src="https://bad.test/raw.png">');
    expect(markdown.getByText('Chart')).toBeInTheDocument();
    expect(markdown.queryByRole('img')).not.toBeInTheDocument();
    expect(markdown.getAllByRole('link')).toHaveLength(3);
    const external = markdown.getByRole('link', { name: 'External' });
    expect(external).toHaveAttribute('href', 'https://example.test');
    expect(external).toHaveAttribute('target', '_blank');
    expect(external).toHaveAttribute('rel', 'noopener noreferrer nofollow');
    expect(markdown.getByRole('link', { name: 'Http' })).toHaveAttribute(
      'href',
      'http://example.test',
    );
    expect(markdown.getByRole('link', { name: 'Mail' })).toHaveAttribute(
      'href',
      'mailto:ops@example.test',
    );
  });

  it('renders CommonMark and GFM, preserving ordinary emphasis and code', async () => {
    const markdown = await renderMarkdown(
      '# Result\n\nIn *italics*, with **bold** and `ref`.\n\n- check\n\n' +
        '| Status |\n| --- |\n| Pass |\n\n```text\n• leave this alone\n```',
    );
    expect(markdown.getByText('italics').tagName).toBe('EM');
    expect(markdown.getByText('bold').tagName).toBe('STRONG');
    expect(markdown.getByText('ref').tagName).toBe('CODE');
    expect(markdown.getByRole('listitem')).toHaveTextContent('check');
    expect(within(markdown.getByRole('table')).getByRole('cell')).toHaveTextContent('Pass');
    expect(markdown.getByText('• leave this alone').closest('pre')).toBeInTheDocument();
  });

  it('normalizes Slack headings, label prefixes, bullets and labeled links outside code', async () => {
    const markdown = await renderMarkdown(
      '*Result*\n\n*Cause* — Timeout\n*Status*: Open\n\n' +
        '• Investigate <https://example.test/a_(b)|A [report]>\n' +
        '• Preserve `<https://example.test|literal>`\n\n' +
        '~~~\n*Literal*\n• <https://example.test|code>\n~~~\n\n' +
        '```inline code```\n\n*Next heading*',
    );
    for (const heading of ['Result', 'Cause', 'Status', 'Next heading']) {
      expect(markdown.getByText(heading).tagName).toBe('STRONG');
    }
    expect(markdown.getAllByRole('listitem')).toHaveLength(2);
    expect(markdown.getByRole('link', { name: 'A [report]' })).toHaveAttribute(
      'href',
      'https://example.test/a_(b)',
    );
    expect(markdown.getByText('<https://example.test|literal>').tagName).toBe('CODE');
    expect(markdown.getByText(/\*Literal\*/).closest('pre')).toHaveTextContent(
      '• <https://example.test|code>',
    );
  });

  it('preserves plain text paragraphs and single line breaks', async () => {
    render(<RunMarkdown text={'First line\nSecond line\n\nSecond paragraph'} />);
    const second = await screen.findByText('Second paragraph', { selector: 'p' });
    const first = second.previousElementSibling;
    expect(first?.tagName).toBe('P');
    expect(first).toHaveTextContent('First line Second line');
    expect(first?.querySelector('br')).toBeInTheDocument();
  });
});
