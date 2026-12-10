import { Component, lazy, Suspense, type ReactNode } from 'react';
import { cn } from '../primitives/cn';

const MarkdownContent = lazy(() => import('./RunMarkdownContent'));

// Bound synchronous parsing work even for valid markdown.
const MAX_MARKDOWN_BYTES = 8 * 1024;
const encoder = new TextEncoder();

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
    text.length > MAX_MARKDOWN_BYTES || encoder.encode(text).length > MAX_MARKDOWN_BYTES;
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
