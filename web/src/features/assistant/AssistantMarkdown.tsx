import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

// Check the literal path before URL normalization. A model may suggest a
// page, but cannot supply OAuth redirects, device codes or other parameters.
const pages = [
  /^\/(?:home|tasks|search)?$/,
  /^\/x\/[\w.-]+$/,
  /^\/settings(?:\/security|\/organization(?:\/runner)?)?$/,
  /^\/p\/[\w.-]+(?:\/(?:executions|schedules|skills|settings|webhooks|memory|receipts))?$/,
  /^\/p\/[\w.-]+\/runbooks(?:\/[\w.-]+(?:\/(?:editor|runs|versions))?)?$/,
  /^\/p\/[\w.-]+\/(?:functions|publish-proposals)(?:\/[\w.-]+)?$/,
  /^\/p\/[\w.-]+\/(?:git\/reviews|functions\/create)\/[\w.-]+$/,
  /^\/p\/[\w.-]+\/agents(?:\/[\w.-]+|\/transcripts\/[\w.-]+)?$/,
  /^\/runner(?:\/[\w.-]+)?$/,
  /^\/runner(?:\/[\w.-]+)?\/(?:overview|models|budgets|policy|credentials|audit|proposals|vaults|costs)$/,
  /^\/runner(?:\/[\w.-]+)?\/(?:connections|environments)(?:\/[\w.-]+)?$/,
  /^\/runner(?:\/[\w.-]+)?\/agents(?:\/[\w.-]+(?:\/[\w.-]+|\/transcripts\/[\w.-]+)?)?$/,
];

export function safeUrl(value?: string) {
  if (!value) return;
  const raw = value.startsWith(location.origin + '/') ? value.slice(location.origin.length) : value;
  const path = raw.split(/[?#]/, 1)[0]!;
  if (
    path.split('/').some((part) => part === '.' || part === '..') ||
    /[\\\r\n\t]/.test(raw) ||
    raw.length > 2048 ||
    !pages.some((pattern) => pattern.test(path))
  )
    return;
  return location.origin + path;
}

export function AssistantMarkdown({ text }: { text: string }) {
  return (
    <div className="grid min-w-0 gap-2 wrap-anywhere leading-relaxed [&>*]:min-w-0 [&_pre]:overflow-auto [&_pre]:rounded-md [&_pre]:bg-surface-raised [&_pre]:p-3 [&_code]:font-mono [&_code]:text-xs [&_ul]:list-disc [&_ol]:list-decimal [&_ul]:pl-5 [&_ol]:pl-5 [&_table]:block [&_table]:overflow-auto [&_td]:p-1 [&_th]:p-1 [&_blockquote]:border-l-2 [&_blockquote]:pl-3 [&_:is(h1,h2,h3,h4,h5,h6)]:font-semibold">
      <Markdown
        skipHtml
        remarkPlugins={[remarkGfm]}
        urlTransform={(url) => url}
        components={{
          img: ({ alt }) => <>{alt}</>,
          a: ({ href, children }) => {
            const url = safeUrl(href);
            return url ? (
              <a href={url} className="text-accent underline underline-offset-2">
                {children}
              </a>
            ) : (
              <>
                {children}
                {href && String(children) !== href ? ' (' + href + ')' : ''}
              </>
            );
          },
        }}
      >
        {text}
      </Markdown>
    </div>
  );
}
