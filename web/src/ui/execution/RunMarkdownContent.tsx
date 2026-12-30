import Markdown, { type Components } from 'react-markdown';
import remarkBreaks from 'remark-breaks';
import remarkGfm from 'remark-gfm';
import { safeUrl } from '../../lib/appUrl';
import { AppLink } from '../AppLink';

// Match Slack's distinctive forms only. Ordinary inline *emphasis* keeps its meaning.
function normalizeSlack(text: string): string {
  let fence: string | undefined;
  return text
    .split(/\r\n?|\n/)
    .map((line) => {
      const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
      if (fence) {
        if (marker?.[1]?.startsWith(fence) && !marker[2]?.trim()) fence = undefined;
        return line;
      }
      if (marker?.[1] && (!marker[1].startsWith('`') || !marker[2]?.includes('`'))) {
        fence = marker[1];
        return line;
      }
      if (/^(?: {4}|\t)/.test(line)) return line;
      return line
        .replace(/^( {0,3})•[ \t]+/, '$1- ')
        .replace(/^( {0,3})\*([^*\s][^*]*?)\*(?=\s*$| — |:)/, '$1**$2**')
        .replace(
          /\\.|(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)|<(https?:\/\/[^\s<>|]+)\|([^<>]+)>/gi,
          (
            match,
            _ticks: string | undefined,
            url: string | undefined,
            label: string | undefined,
          ) => {
            if (!url || !label) return match;
            const escaped = label.replace(/[&\\[\]*_`~]/g, (char) => `&#${char.charCodeAt(0)};`);
            return `[${escaped}](<${url}>)`;
          },
        );
    })
    .join('\n');
}

function safeLink(url: string): string {
  if (!/^(?:https?:|mailto:)/i.test(url)) return '';
  try {
    new URL(url);
    return url;
  } catch {
    return '';
  }
}

const components: Components = {
  a: ({ children, href }) =>
    // A link to a page of this app opens in place, without a page load.
    href && safeUrl(href) === href ? (
      <AppLink href={href}>{children}</AppLink>
    ) : href ? (
      <a href={href} target="_blank" rel="noopener noreferrer nofollow">
        {children}
      </a>
    ) : (
      <>{children}</>
    ),
  img: ({ alt }) => <>{alt}</>,
  table: ({ children }) => (
    <div className="max-w-full overflow-x-auto">
      <table>{children}</table>
    </div>
  ),
};

const previewComponents: Components = {
  ...components,
  a: ({ children }) => <>{children}</>,
  input: ({ checked }) => <>{checked ? '☑' : '☐'}</>,
};
const plugins = [remarkGfm, remarkBreaks];

export default function RunMarkdownContent({
  text,
  insideLink,
}: {
  text: string;
  insideLink: boolean;
}) {
  return (
    <Markdown
      remarkPlugins={plugins}
      urlTransform={safeLink}
      components={insideLink ? previewComponents : components}
    >
      {normalizeSlack(text)}
    </Markdown>
  );
}
