import { useEffect, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ApiError } from '../../api/client';
import * as api from './api';
import type { Conversation, Message, NamedSubject, Turn } from './types';
import { replyError, replyStatus } from './replyStatus';
import { applyEvent, streamTurn } from './turn';

export function useConversation(org: string) {
  const client = useQueryClient();
  const current = useRef<AbortController | null>(null);
  const [conversation, setConversation] = useState<Conversation>();
  const [busy, setBusy] = useState<'loading' | 'sending' | 'responding'>();
  const [announcements, setAnnouncements] = useState<{ id: string; text: string }[]>([]);
  function announce(text: string) {
    const id = crypto.randomUUID();
    setAnnouncements((previous) => [...previous, { id, text }]);
  }
  const [notice, setNotice] = useState<string>();
  const [interrupted, setInterrupted] = useState(false);
  const [draft, setDraft] = useState('');
  useEffect(() => () => current.current?.abort(), []);
  // Tabs exchange only invalidations. Never copy message text or credentials,
  // and never replace a local draft or an in-flight response.
  const channel = useRef<BroadcastChannel | null>(null);
  const refresh = useRef<AbortController | null>(null);
  const id = conversation?.id;
  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return;
    const tabs = new BroadcastChannel('runbook.assistant.' + org);
    channel.current = tabs;
    tabs.onmessage = async (event) => {
      void client.invalidateQueries({ queryKey: api.listKey(org) });
      if (!id || event.data !== id || current.current) return;
      refresh.current?.abort();
      const request = new AbortController();
      refresh.current = request;
      try {
        const saved = await api.load(org, id, request.signal);
        if (!request.signal.aborted) {
          setConversation(saved);
          setInterrupted(false);
          setNotice(undefined);
        }
      } catch (error) {
        if (request.signal.aborted) return;
        if (error instanceof ApiError && error.status === 404) {
          setConversation(undefined);
          setNotice('This conversation is no longer available.');
        } else setInterrupted(true);
      }
    };
    return () => {
      refresh.current?.abort();
      channel.current = null;
      tabs.close();
    };
  }, [client, org, id]);
  const stop = useMutation({
    mutationFn: (id: string) => api.stop(org, id),
    onError: () => setNotice('Could not stop the reply. Try again.'),
  });
  const deletion = useMutation({
    mutationFn: (id: string) => api.remove(org, id),
    onSuccess: (_, id) => {
      channel.current?.postMessage(id);
      if (conversation?.id === id) void select();
      return client.invalidateQueries({ queryKey: api.listKey(org) });
    },
  });

  function begin() {
    refresh.current?.abort();
    const controller = new AbortController();
    current.current = controller;
    setNotice(undefined);
    setAnnouncements([]);
    setInterrupted(false);
    stop.reset();
    return controller.signal;
  }
  async function select(id?: string) {
    if (current.current) return;
    if (!id || id !== conversation?.id) setDraft('');
    setConversation(undefined);
    const signal = begin();
    if (id) {
      setBusy('loading');
      try {
        const data = await api.load(org, id, signal);
        if (!signal.aborted) setConversation(data);
      } catch {
        setNotice('Could not load this conversation. Try again from history.');
      }
    }
    current.current = null;
    setBusy(undefined);
  }

  async function submit(turn: Turn, subject?: NamedSubject, fresh = false) {
    if (current.current || (!fresh && interrupted) || deletion.isPending) return;
    const signal = begin();
    setBusy('sending');
    let active = fresh ? undefined : conversation;
    if (fresh) {
      setConversation(undefined);
      if ('text' in turn) setDraft(turn.text);
    }
    const sending = 'text' in turn;
    let accepted = false;
    try {
      active ??= await api.create(org, signal);
      if (signal.aborted) return;
      setConversation(active);
      const stream = await api.start(org, active.id, turn, signal);
      if (signal.aborted) return;
      accepted = true;
      let messages: Message[] = [...active.messages];
      if (sending) {
        messages.push({
          id: crypto.randomUUID(),
          role: 'user',
          subject,
          blocks: [{ type: 'text', text: turn.text }],
        });
        setDraft('');
      }
      messages.push({ id: crypto.randomUUID(), role: 'assistant', blocks: [] });
      setConversation({ ...active, messages });
      setBusy('responding');
      announce('Reply started.');
      const saved = active;
      const reason = await streamTurn(stream, signal, (event) => {
        // Parse in the request's try block, outside React's state updater.
        const count = messages.at(-1)!.blocks.length;
        messages = applyEvent(messages, event);
        const added = messages.at(-1)!.blocks[count];
        if (added?.type === 'action') announce('Action to review. ' + added.action.title);
        if (added?.type === 'card') announce('New ' + added.card.kind + ' card.');
        setConversation({ ...saved, messages });
      });
      if (reason === 'complete' || reason === 'waiting') {
        const reply = messages
          .at(-1)!
          .blocks.flatMap((block) => (block.type === 'text' ? [block.text] : []))
          .join(' ');
        announce('Reply finished. ' + reply);
      }
      if (reason === 'stopped') setNotice(replyStatus.stopped);
      if (reason === 'error') setNotice(replyStatus.failed);
      if (reason === 'limit')
        setNotice('This turn reached its limit. Start a new conversation to continue.');
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof ApiError) {
        if (error.code === 'assistant.busy') {
          setNotice(
            'Another reply is in progress. Wait for it to finish before sending your message.',
          );
        } else if (error.code === 'assistant.subject_not_found') {
          setNotice(
            'You no longer have access to this item or it was removed. Choose another item and try again.',
          );
        } else setNotice(replyError(error.code, error.message));
      } else if (accepted && error instanceof Error && !(error instanceof SyntaxError)) {
        setNotice(error.message);
      } else setNotice('Could not send the request. Check your connection.');
    } finally {
      // Never replay a POST on disconnect. Reload durable messages, including
      // expired actions and outcomes that may have arrived after disconnect.
      if (!signal.aborted && active) {
        try {
          const saved = await api.load(org, active.id, signal);
          if (!signal.aborted) setConversation(saved);
        } catch {
          setInterrupted(true);
        }
        if (!signal.aborted) {
          if (accepted) channel.current?.postMessage(active.id);
          void client.invalidateQueries({ queryKey: api.listKey(org) });
          void client.invalidateQueries({ queryKey: ['analytics', org] });
          void client.invalidateQueries({ queryKey: ['assistant', org, 'usage'] });
          if (!sending && turn.decision === 'confirm') {
            void client.invalidateQueries({
              predicate: ({ queryKey: [resource] }) =>
                [
                  'orgs',
                  'directory',
                  'tokens',
                  'slack-apps',
                  'projects',
                  'runbooks',
                  'executions',
                  'runner-proxy',
                  'runner-status',
                  'me',
                  'git',
                  'waiting-reviews',
                ].includes(String(resource)),
            });
          }
        }
      }
      current.current = null;
      setBusy(undefined);
    }
  }
  return {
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
  };
}
