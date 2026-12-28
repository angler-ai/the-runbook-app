import { useState } from 'react';
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { api, ApiError, type Schemas } from '../../api/client';
import { FramedCard } from '../../ui/layout/FramedCard';
import { Textarea } from '../../ui/primitives/textarea';
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
} from '../../ui/primitives/select';
import { Button } from '../../ui/primitives/button';
import { actionId, runAction } from './actions';

type Row = Schemas['RunComment'];
const collection = '/v1/executions/{exe}/comments';
const item = '/v1/executions/{exe}/comments/{comment}';

// Only tokens selected in the picker or loaded from a saved comment can notify someone.
export function encodeMentions(text: string, selected: Map<string, string>) {
  const mentions = new Set<string>();
  if (!selected.size) return { body: text, mentions: [] };
  const labels = [...selected.keys()]
    .sort((a, b) => b.length - a.length)
    .map((label) => label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const token = new RegExp('(?<!\\S)@(' + labels.join('|') + ')(?!\\S)', 'g');
  const stored = text.replace(token, (_, label: string) => {
    const id = selected.get(label)!;
    mentions.add(id);
    return '@' + id;
  });
  return { body: stored, mentions: [...mentions] };
}

export function CommentText({ body, names }: { body: string; names: Map<string, string> }) {
  return (
    <p className="whitespace-pre-wrap break-words">
      {body.split(/(\s+)/).map((word, i) => {
        if (/^https?:\/\//i.test(word) && URL.canParse(word)) {
          const url = new URL(word);
          if (!url.username && !url.password)
            return (
              <a
                className="underline"
                key={i}
                href={url.href}
                target="_blank"
                rel="noreferrer noopener"
              >
                {word}
              </a>
            );
        }
        return word.startsWith('@') && names.has(word.slice(1))
          ? '@' + names.get(word.slice(1))
          : /^@usr_\w+$/.test(word)
            ? '@Former member'
            : word;
      })}
    </p>
  );
}

export function Comments({
  exe,
  step,
  user,
  agent = false,
}: {
  exe: string;
  step?: string;
  user?: string;
  agent?: boolean;
}) {
  const client = useQueryClient();
  const [text, setText] = useState('');
  const [editing, setEditing] = useState<Row>();
  const queryKey = ['discussion', exe, user, ...(agent ? ['agent'] : [])];
  const mine = (row: Row) => row.author === user && Boolean(row.agent) === agent;
  const query = useInfiniteQuery({
    queryKey: [...queryKey, step],
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) => {
      const { data } = await api.GET(collection, {
        params: { path: { exe }, query: { step_run_id: step, cursor: pageParam } },
      });
      return data as Schemas['CommentPage'];
    },
    getNextPageParam: (last) => last?.next_cursor ?? undefined,
    refetchInterval: 30000,
  });
  const page = query.data?.pages[0];
  const names = new Map(page?.recipients.map((r) => [r.id, r.name]));
  const [selected, setSelected] = useState(new Map<string, string>());
  function labelFor(id: string) {
    const name = names.get(id) || 'Former member';
    return [...names.values()].filter((n) => n === name).length > 1
      ? name + ' (' + id.slice(-6) + ')'
      : name;
  }
  const save = useMutation({
    mutationFn: async (remove?: Row) => {
      const row = remove ?? editing;
      const body = { ...encodeMentions(text, selected), step_run_id: step ?? null };
      if (!row) {
        await runAction(actionId('comment', { exe, user, body }), (key) =>
          api.POST(collection, {
            params: { path: { exe }, header: { 'Idempotency-Key': key } },
            body,
          }),
        );
      } else {
        const params = {
          path: { exe, comment: row.id },
          header: { 'If-Match': '"' + row.revision + '"' },
        };
        if (remove) await api.DELETE(item, { params });
        else await api.PATCH(item, { params, body });
      }
    },
    onSuccess: (_, removed) => {
      if (!removed || removed.id === editing?.id) {
        setEditing(undefined);
        setText('');
        setSelected(new Map());
      }
    },
    onSettled: () => client.invalidateQueries({ queryKey }),
  });
  if (!page || (!page.can_post && !page.total)) return null;
  return (
    <FramedCard
      title={step ? 'Step comments' : 'Comments'}
      count={page.total}
      className={step ? 'my-4 print:hidden' : 'print:hidden'}
      bodyClassName="grid gap-3 px-4 py-3.5 text-sm wrap-anywhere"
    >
      {!page.total && <p className="text-fg-muted">No comments yet.</p>}
      {query.data?.pages
        .flatMap((p) => p.untrusted_comments)
        .map((row) => (
          <article
            key={row.id}
            className="grid min-w-0 gap-1 border-b border-border pb-3 last:border-0 last:pb-0"
          >
            <div className="text-fg-muted">
              {row.agent
                ? `Agent for ${names.has(row.author) ? labelFor(row.author) : row.author}`
                : labelFor(row.author)}{' '}
              · {new Date(row.created_at_ms).toLocaleString()}{' '}
              {row.edited_at_ms ? ' · Edited ' + new Date(row.edited_at_ms).toLocaleString() : ''}
            </div>
            <CommentText body={row.content.body} names={names} />
            {page.can_post && (
              <div className="flex gap-3">
                {mine(row) && (
                  <button
                    type="button"
                    disabled={save.isPending}
                    onClick={() => {
                      setEditing(row);
                      const tokens = new Map<string, string>();
                      setText(
                        row.content.body.replace(/(?<!\S)@(\S+)/g, (word, id: string) => {
                          if (!names.has(id))
                            return id.startsWith('usr_') ? '@Former member' : word;
                          tokens.set(labelFor(id), id);
                          return '@' + labelFor(id);
                        }),
                      );
                      setSelected(tokens);
                      save.reset();
                    }}
                  >
                    Edit
                  </button>
                )}
                {(mine(row) || page.can_moderate) && (
                  <button
                    type="button"
                    disabled={save.isPending}
                    onClick={() => {
                      if (window.confirm('Delete this comment?')) save.mutate(row);
                    }}
                  >
                    Delete
                  </button>
                )}
              </div>
            )}
          </article>
        ))}
      {query.hasNextPage && (
        <button type="button" onClick={() => void query.fetchNextPage()}>
          More comments
        </button>
      )}
      {page.can_post && (
        <form
          className="grid min-w-0 gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate(undefined);
          }}
        >
          <Textarea
            placeholder={editing ? 'Edit comment' : 'Add a comment'}
            aria-label={editing ? 'Edit comment' : 'Add a comment'}
            className="resize-y"
            value={text}
            onChange={(e) => setText(e.target.value)}
            disabled={save.isPending}
          />
          <div className="flex flex-wrap gap-2">
            {page.recipients.length > 0 && (
              <Select
                value=""
                disabled={save.isPending}
                onValueChange={(id) => {
                  const label = labelFor(id);
                  setSelected(new Map(selected).set(label, id));
                  setText((text + ' @' + label + ' ').trimStart());
                }}
              >
                <SelectTrigger aria-label="Mention a person">
                  <SelectValue placeholder="Mention someone" />
                </SelectTrigger>
                <SelectContent>
                  {page.recipients.map((r) => (
                    <SelectItem key={r.id} value={r.id}>
                      {labelFor(r.id)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
            <Button
              type="submit"
              disabled={save.isPending || !text.trim() || [...text].length > 4000}
            >
              {editing ? 'Save changes' : 'Post comment'}
            </Button>
            {editing && (
              <button
                type="button"
                onClick={() => {
                  setEditing(undefined);
                  setText('');
                  setSelected(new Map());
                  save.reset();
                }}
              >
                Cancel
              </button>
            )}
          </div>
          {save.isError && (
            <p role="alert">
              {save.error instanceof ApiError && save.error.status === 412
                ? 'This comment changed. Reopen it before editing.'
                : 'Could not save the comment. Check mentions and try again.'}
            </p>
          )}
        </form>
      )}
    </FramedCard>
  );
}
