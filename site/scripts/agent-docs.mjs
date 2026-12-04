// Shared by the Astro build and runbook-core's Cargo build script.
// This converter handles the conventions used by the docs collection.
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';

const docs = fileURLToPath(new URL('../src/content/docs/', import.meta.url));
const sentences = new Intl.Segmenter('en', { granularity: 'sentence' });

function* sources(dir, prefix = '') {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) yield* sources(join(dir, entry.name), `${prefix}${entry.name}/`);
    else if (/\.mdx?$/.test(entry.name)) yield `${prefix}${entry.name}`;
  }
}

function field(frontmatter, key) {
  const value = frontmatter.match(new RegExp(`^${key}:[ \\t]+(.+)$`, 'm'))?.[1].trim();
  if (value?.startsWith('"')) return JSON.parse(value);
  if (value?.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replaceAll("''", "'");
  if (!value || /^[|>]/.test(value)) throw new Error(`Expected a one-line ${key} in frontmatter`);
  return value;
}

function attr(line, key) {
  return line.match(new RegExp(`\\b${key}="([^"]*)"`))?.[1];
}

export function markdown(body) {
  const out = [];
  const asides = [];
  let fence;
  let component;
  const emit = (line = '') => out.push(('> '.repeat(asides.length) + line).trimEnd());

  for (const line of body.split('\n')) {
    const text = line.trim();
    const marker = text.match(/^(`{3,}|~{3,})(.*)$/);
    if (fence) {
      // Preserve the contents verbatim, including whitespace in code.
      out.push('> '.repeat(asides.length) + line);
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) {
        fence = undefined;
      }
    } else if (component) {
      if (component.test(text)) component = undefined;
    } else if (marker) {
      fence = marker[1];
      emit(line);
    } else if (/^(import .* from |\{\/\*.*\*\/\}|<!--.*-->$)/.test(text)) {
      continue;
    } else if (/^<(Flow|Sequence|RunRecord)\b/.test(text)) {
      // Diagrams supplement the surrounding text.
      if (!text.endsWith('/>')) component = /\/>$/;
    } else if (/^<Aside\b/.test(text) || /^:::\w/.test(text)) {
      const directive = text.match(/^:::(\w+)(?:\[(.*)\])?$/);
      const title = attr(text, 'title') ?? directive?.[2] ?? attr(text, 'type') ?? directive?.[1] ?? 'Note';
      emit();
      asides.push(directive ? ':::' : '</Aside>');
      emit(`**${title}**`);
      emit();
    } else if (text === asides.at(-1)) {
      asides.pop();
      emit();
    } else if (/^<(TabItem|Card)\b/.test(text)) {
      emit();
      emit(`**${attr(text, 'label') ?? attr(text, 'title')}**`);
      emit();
    } else if (text.startsWith('<LinkCard ')) {
      emit(`- [${attr(text, 'title')}](${attr(text, 'href')})${attr(text, 'description') ? ` — ${attr(text, 'description')}` : ''}`);
    } else if (/^<\/?(?:Tabs|TabItem|CardGrid|Card|Steps|FileTree|div)\b[^>]*>$/.test(text)) {
      continue;
    } else if (text.startsWith('<p class="rb-keymeta">')) {
      emit(text.replace(/<\/?(?:p|span)\b[^>]*>/g, '').replace(/<\/?code>/g, '`'));
    } else {
      out.push('> '.repeat(asides.length) + line);
    }
  }
  return out.join('\n').trim();
}

export function loadPages() {
  const seen = new Set();
  return [...sources(docs)].sort().map((source) => {
    const [, frontmatter, body] = readFileSync(join(docs, source), 'utf8').replaceAll('\r\n', '\n')
      .match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/) ?? [];
    if (!frontmatter) throw new Error(`Missing frontmatter in ${source}`);
    const path = source.replace(/\.mdx?$/, '').replace(/\/index$/, '');
    if (seen.has(path)) throw new Error(`Duplicate doc path ${path}`);
    seen.add(path);
    const title = field(frontmatter, 'title');
    const description = field(frontmatter, 'description');
    return { path, title, description, markdown: `# ${title}\n\n${markdown(body)}\n` };
  });
}

export function publishPages(pages, dir, site) {
  const index = ['# The Runbook', '', '> Documentation for the server, CLI, MCP server and API.', '', '## Documentation', ''];
  for (const page of pages) {
    const file = join(dir, `${page.path}.md`);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, page.markdown);
    const description = [...sentences.segment(page.description)][0].segment.trim();
    index.push(`- [${page.title}](${new URL(`${page.path}.md`, site)}): ${description}`);
  }
  writeFileSync(join(dir, 'llms.txt'), index.join('\n') + '\n');
  writeFileSync(join(dir, 'llms-full.txt'), pages.map((page) => page.markdown).join('\n---\n\n'));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const output = process.argv[2];
  if (!output) throw new Error('Usage: node agent-docs.mjs <bundle output>');
  writeFileSync(output, deflateRawSync(JSON.stringify(loadPages()), { level: 9 }));
}
