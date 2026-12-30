import { useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { api, ApiError, type Schemas } from '../../api/client';
import { Button } from '../../ui/primitives/button';
import { cn } from '../../ui/primitives/cn';
import { fieldClasses, Input } from '../../ui/primitives/input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../ui/primitives/dialog';
import { EmptyState } from '../../ui/layout/EmptyState';
import { FramedCard } from '../../ui/layout/FramedCard';
import { Rows } from '../runner/presentation';
import { useSlackApps } from './hooks';

const lastError: Record<Schemas['SlackAppError'], string> = {
  token_revoked: 'Slack revoked the bot token.',
  channel_not_found: 'Slack could not find the channel.',
  not_in_channel: 'The bot is not in the channel.',
  missing_scope: 'Missing Slack permissions. Test the connection to see which ones.',
  delivery_failed: 'Slack delivery failed.',
  invalid_auth: 'Slack rejected the credentials.',
};

const base = '/v1/orgs/{org}/slack-apps';
const item = '/v1/orgs/{org}/slack-apps/{id}';
type App = Schemas['SlackAppRecord'];
type Props = { org: string; projects: { id: string; title: string }[] };
type Action = { kind: 'add'; app?: undefined } | { kind: 'edit' | 'delete' | 'manifest'; app: App };

function message(error: unknown) {
  if (error instanceof ApiError) {
    switch (error.code) {
      case 'slack_app.in_use': {
        const names = error.body.runbooks;
        return Array.isArray(names) && names.length
          ? `Remove published triggers from ${names.join(', ')} first.`
          : 'A published runbook still uses this app.';
      }
      case 'slack_app.exists':
        return 'This slug or Slack app ID is already in use.';
      case 'slack_app.identity_mismatch':
        return 'The bot token does not match this Slack app. Check the workspace and app ID.';
      case 'slack_app.sealing_unavailable':
        return 'Ask the server operator to configure webhook secret encryption.';
      case 'slack_app.invalid_token':
        return 'Could not verify the bot token. Check that the app is installed and has users:read.';
      case 'slack_app.invalid':
        return 'Check the slug, app ID and selected projects.';
    }
  }
  return 'Could not complete the request. Try again.';
}
function ExistingApp({ value }: { value: unknown }) {
  const m = value as {
    oauth_config: { scopes: { bot: string[] } };
    features: { agent_view: { agent_description: string } };
    settings: {
      event_subscriptions: { bot_events: string[]; request_url: string };
      interactivity: { request_url: string };
    };
  };
  const events = m.settings.event_subscriptions;
  return (
    <div className="grid gap-2 break-words">
      <p>
        Add these settings in Slack. Replacing the manifest removes any existing features,
        permissions and subscriptions missing from it.
      </p>
      <dl className="grid gap-1 [overflow-wrap:anywhere]">
        <dt className="font-medium">Bot token scopes</dt>
        <dd>{m.oauth_config.scopes.bot.join(', ')}</dd>
        <dt className="font-medium">Bot events</dt>
        <dd>{events.bot_events.join(', ')}</dd>
        <dt className="font-medium">
          Enable agent view (features.agent_view) with this description
        </dt>
        <dd>{m.features.agent_view.agent_description}</dd>
        <dt className="font-medium">Event subscriptions request URL</dt>
        <dd>{events.request_url}</dd>
        <dt className="font-medium">Interactivity request URL</dt>
        <dd>{m.settings.interactivity.request_url}</dd>
      </dl>
      <p>
        Slack supports one URL for each. Changing them stops delivery to the previous URLs.
        Reinstall the app if prompted.
      </p>
    </div>
  );
}
function Manifest({ value }: { value: unknown }) {
  const [status, setStatus] = useState('');
  const text = JSON.stringify(value, null, 2);
  return (
    <div className="grid min-w-0 gap-2">
      <label>
        Slack manifest
        <textarea
          readOnly
          rows={6}
          className={cn(fieldClasses, 'mt-1 bg-surface-raised py-2 font-mono text-xs')}
          value={text}
          onFocus={(e) => e.currentTarget.select()}
        />
      </label>
      <Button
        type="button"
        variant="secondary"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(text);
            setStatus('Copied.');
          } catch {
            setStatus('Select the manifest and copy it manually.');
          }
        }}
      >
        Copy manifest
      </Button>
      {status && <p role="status">{status}</p>}
    </div>
  );
}

function AppDialog({
  org,
  projects,
  action,
  close,
  saved,
}: Props & { action: Action; close: () => void; saved: (created?: App) => void }) {
  const { kind, app } = action;
  const [existing, setExisting] = useState(false);
  const [preview, setPreview] = useState<Schemas['SlackManifestPreview']>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [restricted, setRestricted] = useState(app?.projects != null);
  const [follow, setFollow] = useState(app?.follow_ups ?? false);
  const manifest = useQuery({
    queryKey: ['slack-manifest', org, app?.id, app?.follow_ups, app?.name],
    enabled: kind === 'manifest',
    queryFn: async () =>
      (
        await api.GET('/v1/orgs/{org}/slack-apps/{id}/manifest', {
          params: { path: { org, id: app!.id } },
        })
      ).data,
  });
  const pending = app?.bot_user_id === '';
  const setup = kind === 'add' && !preview;
  const editing = kind === 'edit' || kind === 'add';
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusy(true);
    setError('');
    const form = new FormData(e.currentTarget);
    const field = (name: string) => String(form.get(name) ?? '').trim();
    try {
      if (kind === 'delete') {
        await api.DELETE(item, { params: { path: { org, id: app.id } } });
      } else if (setup) {
        const { data } = await api.POST('/v1/orgs/{org}/slack-apps/manifest', {
          params: { path: { org } },
          body: { name: field('name'), follow_ups: follow },
        });
        setPreview(data);
        return;
      } else {
        // Secrets stay in the form and this request, outside the query cache.
        const body: Schemas['SlackAppRequest'] = {
          id: app?.id ?? preview?.id,
          name: field('name'),
          slug: field('slug'),
          api_app_id: field('app_id'),
          follow_ups: follow,
          disabled: form.has('disabled'),
          redact_contacts: form.has('redact'),
          projects: restricted ? form.getAll('project').map(String) : null,
          ...(field('token') ? { bot_token: field('token') } : {}),
          ...(field('secret') ? { signing_secret: field('secret') } : {}),
        };
        if (app) await api.PUT(item, { params: { path: { org, id: app.id } }, body });
        else {
          const { data } = await api.POST(base, { params: { path: { org } }, body });
          saved(data);
          return;
        }
      }
      saved();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  const title = {
    add: 'Add Slack app',
    edit: 'Edit Slack app',
    delete: 'Delete Slack app',
    manifest: 'Slack app settings',
  }[kind];
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogContent showClose={!busy}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            {kind === 'delete'
              ? `Delete ${app.name} and its saved credentials? This cannot be undone.`
              : kind === 'manifest'
                ? pending
                  ? 'Setup not finished. Set the URLs and events below in Slack. Install the app, then choose Edit here and save the bot token to enable triggers.'
                  : 'Copy the URLs and events below into Slack. Reinstall if prompted.'
                : kind === 'edit'
                  ? pending
                    ? 'Setup not finished. Install the app in Slack, then save the Bot User OAuth Token from OAuth & Permissions. Leave the signing secret blank to keep it.'
                    : 'Leave credentials blank to keep them. Save changes before copying an updated manifest.'
                  : existing
                    ? 'Save the app ID and signing secret from Basic Information first. Then copy the URLs into Slack.'
                    : 'In Slack, choose Create New App, then From a manifest. Use the starter manifest below. Save the app ID and signing secret from Basic Information here before adding URLs in Slack.'}
          </DialogDescription>
        </DialogHeader>
        {kind === 'manifest' ? (
          manifest.isError ? (
            <p role="alert">Could not load the manifest.</p>
          ) : manifest.data ? (
            <div className="grid gap-4 text-sm">
              <ExistingApp value={manifest.data} />
              <details>
                <summary className="cursor-pointer">Full manifest</summary>
                <Manifest value={manifest.data} />
              </details>
              <Button onClick={close}>Done</Button>
            </div>
          ) : (
            <p>Loading…</p>
          )
        ) : (
          <form onSubmit={submit} className="grid min-w-0 gap-4 text-sm">
            {editing && (
              <>
                {setup && (
                  <label className="flex gap-2">
                    <input
                      type="checkbox"
                      checked={existing}
                      onChange={(e) => setExisting(e.target.checked)}
                    />
                    I already have a Slack app
                  </label>
                )}
                <label htmlFor="slack-name">
                  Name
                  <Input
                    id="slack-name"
                    required
                    name="name"
                    maxLength={35}
                    defaultValue={app?.name}
                    readOnly={!!preview}
                  />
                </label>
                <label htmlFor="slack-slug">
                  App slug
                  <Input
                    id="slack-slug"
                    required
                    name="slug"
                    pattern="[a-z0-9]+(-[a-z0-9]+)*"
                    maxLength={63}
                    placeholder="support-helper"
                    defaultValue={app?.slug}
                    readOnly={!!app}
                  />
                </label>
                <div>
                  <label className="flex gap-2">
                    <input
                      type="checkbox"
                      checked={follow}
                      disabled={!!preview}
                      onChange={(e) => setFollow(e.target.checked)}
                    />
                    Allow follow-ups
                  </label>
                  <p className="mt-1 text-fg-muted">
                    With follow-ups, Slack sends every message in channels this app joins. Only
                    direct messages, mentions and replies in followed threads are kept. Update the
                    Slack manifest when you change this option.
                  </p>
                </div>
                {preview && (
                  <>
                    {!existing && <Manifest value={preview.manifest} />}
                    <p>
                      Save first to get the event and interactivity URLs. You can leave the bot
                      token blank until installation. The app cannot receive messages or start runs
                      without it.
                    </p>
                    <Button variant="link" type="button" onClick={() => setPreview(undefined)}>
                      Change manifest settings
                    </Button>
                  </>
                )}
                {!setup && (
                  <>
                    <label htmlFor="slack-app_id">
                      Slack app ID
                      <Input
                        id="slack-app_id"
                        required
                        name="app_id"
                        pattern="A[A-Z0-9]+"
                        defaultValue={app?.api_app_id}
                        readOnly={!!app}
                      />
                    </label>
                    <label htmlFor="slack-token">
                      Bot token
                      <Input
                        id="slack-token"
                        type="password"
                        name="token"
                        autoComplete="new-password"
                      />
                    </label>
                    <label htmlFor="slack-secret">
                      Signing secret
                      <Input
                        id="slack-secret"
                        type="password"
                        name="secret"
                        autoComplete="new-password"
                        required={!app}
                      />
                    </label>
                    <fieldset className="grid gap-2">
                      <legend className="mb-2 font-medium">Project access</legend>
                      <label className="flex gap-2">
                        <input
                          type="checkbox"
                          checked={!restricted}
                          onChange={(e) => setRestricted(!e.target.checked)}
                        />
                        All projects, including future projects
                      </label>
                      {restricted && (
                        <>
                          <p className="text-fg-muted">Only checked projects can use the app.</p>
                          {projects.map((p) => (
                            <label className="flex gap-2" key={p.id}>
                              <input
                                type="checkbox"
                                name="project"
                                value={p.id}
                                defaultChecked={app?.projects?.includes(p.id)}
                              />
                              {p.title}
                            </label>
                          ))}
                        </>
                      )}
                    </fieldset>
                    <label className="flex gap-2">
                      <input
                        type="checkbox"
                        name="redact"
                        defaultChecked={app?.redact_contacts ?? true}
                      />
                      Remove emails and phone numbers from replies
                    </label>
                    {app && !pending && (
                      <label className="flex gap-2">
                        <input type="checkbox" name="disabled" defaultChecked={app?.disabled} />
                        Disable this app
                      </label>
                    )}
                  </>
                )}
              </>
            )}
            {error && (
              <p role="alert" className="text-danger-text">
                {error}
              </p>
            )}
            <DialogFooter>
              <Button type="button" variant="secondary" onClick={close} disabled={busy}>
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={busy}
                variant={kind === 'delete' ? 'destructive' : 'primary'}
              >
                {busy
                  ? 'Working…'
                  : kind === 'delete'
                    ? 'Delete app'
                    : setup
                      ? existing
                        ? 'Show settings'
                        : 'Show manifest'
                      : 'Save app'}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

export function OrgSlackApps(props: Props) {
  const { org } = props;
  const [action, setAction] = useState<Action>();
  const [result, setResult] = useState('');
  const [testing, setTesting] = useState(false);
  const apps = useSlackApps(org);
  async function test(app: App) {
    setTesting(true);
    setResult('');
    try {
      const { data } = await api.POST('/v1/orgs/{org}/slack-apps/{id}/test', {
        params: { path: { org, id: app.id } },
      });
      const scopes = data!.missing_scopes;
      setResult(
        `${app.name} · Token verified. ${scopes.length ? 'Missing permissions — ' + scopes.join(', ') : 'Permissions verified.'} ${data!.events_received ? 'Events received.' : 'No events received yet.'}`,
      );
    } catch (e) {
      setResult(`${app.name} · ${message(e)}`);
    } finally {
      setTesting(false);
    }
  }
  return (
    <FramedCard
      title="Slack apps"
      action={<Button onClick={() => setAction({ kind: 'add' })}>Add app</Button>}
    >
      {apps.data?.length ? (
        <p className="p-4 text-sm text-fg-muted">
          Each app connects one Slack workspace. Use its slug in runbook triggers. Open Manifest to
          find the event and interaction URLs.
        </p>
      ) : null}
      {result && (
        <p role="status" className="px-4 pb-3 text-sm">
          {result}
        </p>
      )}
      {apps.isError ? (
        <p role="alert" className="p-4">
          Could not load Slack apps.
        </p>
      ) : apps.isPending ? (
        <p className="p-4">Loading…</p>
      ) : apps.data.length === 0 ? (
        <EmptyState
          className="shadow-none ring-0"
          title="Connect a Slack workspace"
          description="A Slack app lets people mention an agent and get a reply from a runbook in the same thread. Choose Add app to connect an existing app or create one from a manifest."
          action={
            <a
              className="text-sm font-medium text-accent hover:underline"
              href="https://docs.therunbook.app/agents/slack/"
            >
              Set up a Slack agent
            </a>
          }
        />
      ) : (
        <Rows
          framed
          label="Slack apps"
          columns={['App', 'Workspace', 'Last event', 'Actions']}
          rows={apps.data.map((app) => ({
            id: app.id,
            cells: [
              <div key="app">
                <strong>{app.name}</strong>
                {!app.bot_user_id ? ' (setup not finished)' : app.disabled ? ' (disabled)' : ''}
                <div className="font-mono text-xs">{app.slug}</div>
                {app.last_error && (
                  <div className="mt-1 max-w-sm text-sm text-danger-text">
                    Last error · {lastError[app.last_error]}
                  </div>
                )}
              </div>,
              <div key="workspace">
                {app.team_id}
                <div className="text-xs text-fg-muted">{app.api_app_id}</div>
              </div>,
              app.last_event_at_ms ? new Date(app.last_event_at_ms).toLocaleString() : 'None yet',
              <div key="actions" className="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={testing || !app.bot_user_id}
                  onClick={() => void test(app)}
                >
                  Test connection
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => setAction({ kind: 'manifest', app })}
                >
                  Manifest
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => setAction({ kind: 'edit', app })}
                >
                  Edit
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => setAction({ kind: 'delete', app })}
                >
                  Delete
                </Button>
              </div>,
            ],
          }))}
        />
      )}
      {action && (
        <AppDialog
          {...props}
          action={action}
          close={() => setAction(undefined)}
          saved={(created) => {
            setResult('');
            setAction(created ? { kind: 'manifest', app: created } : undefined);
            void apps.refetch();
          }}
        />
      )}
    </FramedCard>
  );
}
