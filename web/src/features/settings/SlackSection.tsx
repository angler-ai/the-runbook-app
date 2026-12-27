import { ConfirmDialog } from '../../ui/actions/ConfirmDialog';
import { FramedCard } from '../../ui/layout/FramedCard';
// SLACK1: where this project's Slack messages go. With the server's Slack
// app (stage 2) a channel ID, whose approval requests carry one button per
// option; without it, an incoming-webhook URL (stage 1), which is
// write-only: the API never returns it, so the field starts empty.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, ApiError, type Schemas } from '../../api/client';
import { Button } from '../../ui/primitives/button';
import { Input } from '../../ui/primitives/input';
import { Label } from '../../ui/primitives/label';

const events = {
  'approval.requested': 'Approval requests',
  'publish.requested': 'Publication reviews',
  'step.blocked': 'Handoffs',
  'step.reminder': 'Reminders',
  'step.overdue': 'Overdue steps',
  'step.needs_attention': 'Steps needing attention',
  'step.escalated': 'Escalations',
  'execution.completed': 'Failed runs',
  'trigger.failed': 'Failed trigger starts',
};
export function SlackSection({ projectRef }: { projectRef: string }) {
  const queryClient = useQueryClient();
  const key = ['projects', projectRef, 'slack'] as const;
  const query = useQuery({
    queryKey: key,
    queryFn: async () => {
      const { data, error } = await api.GET('/v1/projects/{p}/slack', {
        params: { path: { p: projectRef } },
      });
      if (!data) throw error;
      return data;
    },
  });
  const app = query.data?.app === true;
  const [value, setValue] = useState('');
  const [notifyRunStarted, setNotifyRunStarted] = useState<boolean | null>(null);
  const [muted, setMuted] = useState<string[] | null>(null);
  const disabledEvents = muted ?? query.data?.muted_events ?? [];
  const [confirm, setConfirm] = useState(false);
  const test = useMutation({
    mutationFn: async () => {
      await api.POST('/v1/projects/{p}/slack/test', {
        params: { path: { p: projectRef }, header: { 'Idempotency-Key': crypto.randomUUID() } },
      });
    },
  });
  const preferenceChanged =
    muted !== null ||
    (notifyRunStarted !== null && notifyRunStarted !== (query.data?.notify_run_started ?? false));
  const canSave = value.trim().length > 0 || (query.data?.configured === true && preferenceChanged);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const save = useMutation({
    mutationFn: async () => {
      const target = value.trim();
      const body: Schemas['ProjectSlackRequest'] = target
        ? app
          ? { channel: target }
          : { url: target }
        : {};
      if (muted) body.muted_events = muted;
      if (notifyRunStarted !== null) body.notify_run_started = notifyRunStarted;
      const { data, error } = await api.PUT('/v1/projects/{p}/slack', {
        params: { path: { p: projectRef } },
        body,
      });
      if (!data) throw error;
      return data;
    },
    onSuccess: (data) => {
      queryClient.setQueryData(key, data);
      setValue('');
      setMuted(null);
      test.reset();
      setNotifyRunStarted(null);
      setSaved(true);
    },
    onError: () =>
      setError(
        value.trim().length === 0
          ? 'Could not save event choices. Try again.'
          : app
            ? 'That channel ID was not accepted. Copy it from the channel’s details in Slack (it starts with C or G).'
            : 'That URL was not accepted. Paste a full https://hooks.slack.com/ URL.',
      ),
  });
  const remove = useMutation({
    mutationFn: async () => {
      const { error } = await api.DELETE('/v1/projects/{p}/slack', {
        params: { path: { p: projectRef } },
      });
      if (error) throw error;
    },
    onSuccess: () => {
      setNotifyRunStarted(null);
      setConfirm(false);
      setMuted(null);
      test.reset();
      setSaved(false);
      queryClient.setQueryData(key, { configured: false, app, notify_run_started: false });
    },
    onError: () => setError('The Slack setting could not be removed. Try again.'),
  });

  const current = query.data?.channel
    ? `Messages go to channel ${query.data.channel}.`
    : query.data?.configured
      ? 'A Slack webhook is configured.'
      : null;

  return (
    <FramedCard
      title="Slack notifications"
      bodyClassName="grid gap-4 p-4 text-sm wrap-anywhere [&_select]:max-w-md [&_input]:max-w-md"
    >
      <div className="grid gap-1">
        <p className="text-xs text-fg-muted">
          {app
            ? 'Posts approvals needed, handoffs, reminders and failed runs to one channel. Approval requests have a button per option: a click votes as the person whose Slack email matches their account here. Invite the app to the channel first (/invite in the channel).'
            : 'Posts approvals needed, handoffs, reminders and failed runs to one channel, each linking back to the run. The URL is a credential: it is stored, never shown again. For approve and reject buttons in Slack, the server operator sets up the Slack app.'}
        </p>
      </div>
      {query.isLoading ? <p role="status">Loading Slack settings…</p> : null}
      {current ? (
        <div className="flex flex-wrap items-center gap-2">
          {current}{' '}
          <Button
            type="button"
            variant="secondary"
            disabled={test.isPending}
            onClick={() => test.mutate()}
          >
            Send a test message
          </Button>
          {test.isSuccess && <span role="status">Test message sent.</span>}
          {test.isError && (
            <span role="alert">
              {test.error instanceof ApiError && test.error.status === 429
                ? 'Wait a minute before sending another test.'
                : 'The test message could not be sent. Check the saved destination.'}
            </span>
          )}
          <ConfirmDialog
            open={confirm}
            onOpenChange={setConfirm}
            title="Remove Slack notifications?"
            description="This removes the saved destination and event choices."
            destructive
            confirmLabel="Remove"
            pending={remove.isPending}
            error={remove.isError ? 'Could not remove Slack notifications. Try again.' : undefined}
            onConfirm={() => remove.mutate()}
          />{' '}
          <Button
            type="button"
            variant="secondary"

            disabled={remove.isPending}
            onClick={() => {
              setError(null);
              remove.reset();
              setConfirm(true);
            }}
          >
            Remove it
          </Button>
        </div>
      ) : null}
      <form
        className="grid gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          setError(null);
          setSaved(false);
          if (canSave) save.mutate();
        }}
      >
        <Label htmlFor="slack-target">
          {app
            ? query.data?.configured
              ? 'Change the channel ID'
              : 'Channel ID'
            : query.data?.configured
              ? 'Replace the webhook URL'
              : 'Incoming webhook URL'}
        </Label>
        <Input
          id="slack-target"
          type={app ? 'text' : 'password'}
          autoComplete="off"
          placeholder={app ? 'C0123ABCDEF' : 'https://hooks.slack.com/services/…'}
          value={value}
          onChange={(event) => setValue(event.target.value)}
        />
        <fieldset className="grid gap-2 sm:grid-cols-2">
          <legend className="py-2 font-medium">Events to post</legend>
          {Object.entries(events).map(([kind, label]) => (
            <Label key={kind} className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={!disabledEvents.includes(kind)}
                onChange={(e) => {
                  setSaved(false);
                  setMuted(
                    e.target.checked
                      ? disabledEvents.filter((k) => k !== kind)
                      : [...disabledEvents, kind],
                  );
                }}
              />
              {label}
            </Label>
          ))}
          <Label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={notifyRunStarted ?? query.data?.notify_run_started ?? false}
              onChange={(event) => setNotifyRunStarted(event.target.checked)}
            />
            Notify when a run starts
          </Label>
        </fieldset>
        <div>
          <Button type="submit" disabled={save.isPending || !canSave}>
            {save.isPending ? 'Saving…' : 'Save Slack settings'}
          </Button>
        </div>
      </form>
      {saved ? <p role="status">Slack setting saved.</p> : null}
      {error ? <p role="alert">{error}</p> : null}
    </FramedCard>
  );
}
