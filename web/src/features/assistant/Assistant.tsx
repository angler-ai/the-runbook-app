import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { ConversationHistory } from './ConversationHistory';
import { History, MessageSquarePlus, Send, Sparkles, Square, ArrowLeft } from 'lucide-react';
import { sessionStore } from '../../api/token-store';
import { Button } from '../../ui/primitives/button';
import {
  Sheet,
  SheetTrigger,
  SheetContent,
  SheetTitle,
  SheetDescription,
} from '../../ui/primitives/sheet';
import { useSettings } from './api';
import { useConversation } from './useConversation';
import { useHomeQuestion } from './AssistantHost';
import { SubjectPicker, type Catalog } from './SubjectPicker';
import type { NamedSubject, PageContext } from './types';

const Messages = lazy(() => import('./Messages'));
interface Props {
  org: string;
  context: PageContext;
  catalog?: Catalog;
  runbookTitle?: string;
  functionName?: string;
  agent?: { id: string; name: string };
  navigate?: (href: string) => void;
}
export function Assistant(props: Props) {
  // Browser sessions can ask questions even with viewer-only project
  // access. Core checks the person's permissions on each tool call.
  if (!sessionStore.isCookieSession()) return null;
  return <Available {...props} />;
}
function Available(props: Props) {
  const settings = useSettings(props.org);
  const view = settings.data?.settings;
  if (!view?.enabled) return null;
  return <Panel {...props} />;
}

function suggestions(context: PageContext, subject?: NamedSubject | null) {
  if (subject?.kind === 'function')
    return [
      'Explain this function.',
      'Help me edit this function.',
      'Find failed runs that use this function.',
    ];
  if (subject?.kind === 'skill')
    return [
      'Explain this skill.',
      'Which runbooks use this skill?',
      'Suggest edits to this skill.',
    ];
  if (subject?.kind === 'agent')
    return [
      'What can this agent do?',
      'Review this agent’s settings.',
      'Find recent failures for this agent.',
    ];
  if (context.execution_id && subject?.id === context.runbook_id)
    return ['What needs attention in this run?', 'Summarize the results so far.'];
  if (subject?.kind === 'runbook')
    return [
      'Walk me through this runbook.',
      'Which steps need a person?',
      'Suggest improvements to this runbook.',
    ];
  if (context.path.startsWith('/runner'))
    return ['Which agents need attention?', 'Explain the current runner settings.'];
  if (context.path.startsWith('/settings'))
    return ['Who can change these settings?', 'How do I manage access?'];
  if (context.path === '/tasks')
    return ['What needs my approval?', 'Which tasks should I start with?'];
  return ['Which runs need attention?', 'Help me draft a runbook.', 'List the agents I can use.'];
}

function wireSubject({ name: _name, ...subject }: NamedSubject) {
  return subject;
}

function pageItem(
  { catalog, context, runbookTitle, functionName, agent }: Props,
  skill?: NamedSubject,
): NamedSubject | undefined {
  const { project_id, runbook_id } = context;
  if (runbook_id)
    return { kind: 'runbook', project_id, id: runbook_id, name: runbookTitle || runbook_id };
  if (!project_id) return;
  if (functionName) return { kind: 'function', project_id, id: functionName, name: functionName };
  if (agent && catalog?.runner?.install_id)
    return { kind: 'agent', project_id, ...agent, runner_id: catalog.runner.install_id };
  return context.path.endsWith('/skills') && skill?.project_id === project_id ? skill : undefined;
}

function Panel(props: Props) {
  const { org, context, catalog, navigate } = props;
  // undefined follows the page. null explicitly asks a general question.
  const [manual, setManual] = useState<NamedSubject | null>();
  const [open, setOpen] = useState(false);
  const [history, setHistory] = useState(false);
  const [mobile, setMobile] = useState(() => matchMedia('(max-width: 639px)').matches);
  const input = useRef<HTMLTextAreaElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const {
    conversation,
    announcements,
    select,
    busy,
    submit,
    notice,
    interrupted,
    draft,
    setDraft,
    stop,
    deletion,
  } = useConversation(org);
  const skill = useHomeQuestion(!!busy || deletion.isPending, (text) => {
    if (busy || deletion.isPending) return false;
    follow.current = true;
    setManual(undefined);
    setHistory(false);
    setOpen(true);
    void submit({ text, context }, undefined, true);
    requestAnimationFrame(() => input.current?.focus());
    return true;
  });
  const page = pageItem(props, skill);
  const subject = manual === undefined ? page : manual;
  useEffect(() => {
    const media = matchMedia('(max-width: 639px)');
    const resize = () => setMobile(media.matches);
    function shortcut(e: KeyboardEvent) {
      if (
        e.defaultPrevented ||
        e.repeat ||
        e.isComposing ||
        e.altKey ||
        e.shiftKey ||
        !(e.metaKey || e.ctrlKey) ||
        e.key.toLowerCase() !== 'j'
      )
        return;
      if (document.querySelector('[role="alertdialog"], [role="dialog"]:not([data-assistant])'))
        return;
      e.preventDefault();
      setOpen((value) => !value);
    }
    window.addEventListener('keydown', shortcut);
    media.addEventListener('change', resize);
    return () => {
      window.removeEventListener('keydown', shortcut);
      media.removeEventListener('change', resize);
    };
  }, []);
  useEffect(() => {
    const el = log.current;
    if (el && follow.current) el.scrollTop = el.scrollHeight;
  }, [conversation, open, history, busy]);
  function choose(id?: string) {
    follow.current = true;
    setHistory(false);
    if (!id) setManual(undefined);
    void select(id);
    requestAnimationFrame(() => input.current?.focus());
  }
  function send() {
    if (busy || !draft.trim() || interrupted) return;
    follow.current = true;
    const selected = subject ? wireSubject(subject) : undefined;
    void submit(
      { text: draft.trim(), context: { ...context, subject: selected } },
      subject ?? undefined,
    );
    input.current?.focus();
  }
  return (
    <Sheet open={open} onOpenChange={setOpen} modal={mobile}>
      <SheetTrigger asChild>
        <Button
          variant="ghost"
          className="px-2"
          aria-label="Assistant"
          aria-keyshortcuts="Meta+J Control+J"
          title="Assistant (⌘J or Ctrl+J)"
          data-assistant-trigger=""
        >
          <Sparkles aria-hidden />
          <span className="max-md:hidden">Assistant</span>
        </Button>
      </SheetTrigger>
      <SheetContent
        data-assistant=""
        className="h-dvh w-full max-w-none gap-0 overflow-hidden p-0 text-sm sm:w-[420px] sm:shadow-card max-sm:[&>button:last-child]:top-1.5"
        onClick={(e) => {
          if (
            !navigate ||
            e.defaultPrevented ||
            e.button !== 0 ||
            e.ctrlKey ||
            e.metaKey ||
            e.shiftKey ||
            e.altKey ||
            !(e.target instanceof Element)
          )
            return;
          const link = e.target.closest('a');
          if (
            !link ||
            link.target ||
            link.origin !== location.origin ||
            !/^\/(p|x|settings|runner|tasks)(\/|$)/.test(link.pathname)
          )
            return;
          e.preventDefault();
          navigate(link.pathname + link.search + link.hash);
          if (mobile) setOpen(false);
        }}
        onInteractOutside={(e) => {
          if (!mobile) e.preventDefault();
        }}
        onOpenAutoFocus={(e) => {
          if (input.current) {
            e.preventDefault();
            input.current.focus();
          }
        }}
      >
        <div className="flex h-14 shrink-0 items-center gap-1 border-b border-border pr-14 pl-4">
          <SheetTitle className="mr-auto flex min-w-0 items-center gap-2">
            <Sparkles className="size-4 shrink-0 text-accent" aria-hidden />
            {history ? 'History' : 'Assistant'}
          </SheetTitle>
          <SheetDescription className="sr-only">
            Ask questions and review proposed changes. Press Escape to close.
          </SheetDescription>
          <Button
            size="icon"
            variant="ghost"
            aria-label={history ? 'Back to conversation' : 'Conversation history'}
            title={history ? 'Back' : 'History'}
            disabled={!!busy}
            onClick={() => {
              setHistory(!history);
              deletion.reset();
            }}
          >
            {history ? <ArrowLeft /> : <History />}
          </Button>
          <Button
            size="icon"
            variant="ghost"
            aria-label="New conversation"
            title="New conversation"
            disabled={!!busy}
            onClick={() => choose()}
          >
            <MessageSquarePlus />
          </Button>
        </div>
        {history ? (
          <ConversationHistory org={org} choose={choose} deletion={deletion} canDelete />
        ) : (
          <>
            <div
              ref={log}
              onScroll={(e) => {
                const el = e.currentTarget;
                follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
              }}
              className="min-h-0 flex-1 scroll-py-5 overflow-y-auto overscroll-contain px-4 py-5"
            >
              {!conversation && !busy && !notice && (
                <div className="grid gap-4 pt-1.5">
                  <div>
                    <h3 className="text-lg font-semibold">How can I help?</h3>
                    <p className="mt-1 text-fg-muted">
                      I use your permissions. You confirm any changes.
                    </p>
                  </div>
                  <div className="grid gap-2">
                    {suggestions(context, subject).map((text) => (
                      <Button
                        key={text}
                        variant="secondary"
                        className="h-auto min-h-11 justify-start py-2.5 text-left text-sm whitespace-normal sm:min-h-9"
                        onClick={() => {
                          setDraft(text);
                          input.current?.focus();
                        }}
                      >
                        {text}
                      </Button>
                    ))}
                  </div>
                </div>
              )}
              <div
                className="sr-only"
                role="log"
                aria-label="Assistant updates"
                aria-live="polite"
                aria-relevant="additions"
                aria-atomic="false"
              >
                {announcements.map(({ id, text }) => (
                  <p key={id}>{text}</p>
                ))}
              </div>
              {conversation && (
                <Suspense fallback={<p role="status">Loading messages…</p>}>
                  <Messages
                    key={conversation.id}
                    conversation={conversation}
                    liveNotice={notice}
                    disabled={!!busy || interrupted}
                    decide={(actionId, decision) => void submit({ actionId, decision })}
                  />
                </Suspense>
              )}
              <div className="mt-3 text-fg-muted">
                {busy === 'loading' ? (
                  <p role="status">Loading conversation…</p>
                ) : busy && !notice ? (
                  'Working…'
                ) : null}
                {notice && <p role="status">{notice}</p>}
              </div>
              {!busy && conversation && (interrupted || notice) && (
                <div>
                  {interrupted && <p>Reload to check the latest changes.</p>}
                  <Button size="sm" variant="secondary" onClick={() => choose(conversation.id)}>
                    Reload conversation
                  </Button>
                </div>
              )}
              {!busy && (conversation?.context_fraction ?? 0) >= 0.7 && (
                <p className="mt-3">
                  This conversation is getting long.{' '}
                  <Button variant="link" size="inline" onClick={() => choose()}>
                    Start a new conversation
                  </Button>
                </p>
              )}
            </div>
            <form
              className="shrink-0 p-4 pt-2"
              onSubmit={(e) => {
                e.preventDefault();
                send();
              }}
            >
              <div className="rounded-xl border border-edge bg-surface p-2 shadow-card focus-within:ring-2 focus-within:ring-accent">
                <textarea
                  ref={input}
                  aria-label="Message"
                  placeholder="Ask the assistant"
                  rows={2}
                  className="block max-h-[30dvh] min-h-14 w-full resize-none bg-transparent p-1 text-base placeholder:text-fg-muted focus:outline-none [field-sizing:content]"
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      send();
                    }
                  }}
                />
                <div className="flex items-center justify-between gap-2">
                  <SubjectPicker
                    current={subject}
                    catalog={catalog}
                    page={page}
                    manual={manual !== undefined}
                    onChange={(item) => {
                      setManual(item === null && !page ? undefined : item);
                    }}
                  />
                  {busy === 'responding' && conversation ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={stop.isPending || stop.isSuccess}
                      onClick={() => stop.mutate(conversation.id)}
                    >
                      <Square /> {stop.isPending || stop.isSuccess ? 'Stopping…' : 'Stop'}
                    </Button>
                  ) : (
                    <Button
                      size="icon"
                      type="submit"
                      aria-label="Send message"
                      disabled={!draft.trim() || !!busy || interrupted}
                    >
                      <Send />
                    </Button>
                  )}
                </div>
              </div>
              <p className="mt-2 text-center text-xs text-fg-muted">
                Check replies for mistakes. Keep secrets out of chat.
              </p>
            </form>
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}
