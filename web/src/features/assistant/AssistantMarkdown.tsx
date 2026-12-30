import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { safeUrl } from '../../lib/appUrl';
import { AppLink } from '../../ui/AppLink';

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
              <AppLink href={url} className="text-accent underline underline-offset-2">
                {children}
              </AppLink>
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
