import { Component, lazy, Suspense, type ReactNode } from 'react';
import { cn } from '../primitives/cn';

const MarkdownContent = lazy(() => import('./RunMarkdownContent'));

// Bound synchronous parsing work even for valid markdown.
const MAX_MARKDOWN_BYTES = 8 * 1024;
// The parser and renderer recurse once per nested blockquote. Deep nesting
// either overflows the stack or takes long enough to stall the page, so it
// is shown literally before any parsing starts.
const MAX_BLOCKQUOTE_DEPTH = 32;
const encoder = new TextEncoder();

function tooDeep(text: string) {
  return text
    .split(/\r\n?|\n/)
    .some(
      (line) =>
        (line.match(/^(?:[ \t]*>)+/)?.[0].split('>').length ?? 1) - 1 > MAX_BLOCKQUOTE_DEPTH,
    );
}

class MarkdownBoundary extends Component<{ fallback: ReactNode; children: ReactNode }> {
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

export function RunMarkdown({
  text,
  className,
  slot,
  insideLink = false,
}: {
  text: string;
  className?: string;
  slot?: string;
  insideLink?: boolean;
}) {
  const plainText = <div className="whitespace-pre-wrap">{text}</div>;
  const oversized =
    text.length > MAX_MARKDOWN_BYTES ||
    encoder.encode(text).length > MAX_MARKDOWN_BYTES ||
    tooDeep(text);
  return (
    <div data-slot={slot} className={cn('run-markdown', className)}>
      {oversized ? (
        plainText
      ) : (
        <MarkdownBoundary key={text} fallback={plainText}>
          <Suspense fallback={plainText}>
            <MarkdownContent text={text} insideLink={insideLink} />
          </Suspense>
        </MarkdownBoundary>
      )}
    </div>
  );
}
