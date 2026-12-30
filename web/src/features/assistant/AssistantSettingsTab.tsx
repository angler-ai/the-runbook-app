import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { ApiError } from '../../api/client';
import { Button } from '../../ui/primitives/button';
import { Checkbox } from '../../ui/primitives/checkbox';
import { fieldClasses, Input, nativeSelectClasses } from '../../ui/primitives/input';
import { FramedCard } from '../../ui/layout/FramedCard';
import { useRunnerQuery, useRunnerStatus, type Items } from '../runner/api';
import type { Credential } from '../runner/Credentials';
import type { Named, Share } from '../runner/resources';
import { money } from '../analytics/format';
import { saveSettings, settingsKey, usage, useSettings } from './api';
import {
  assistantProvider,
  effortLabel,
  profilePresets,
  recommendedModel,
  type ProfilePreset,
} from './profile';
import type { AssistantSettings } from './types';

type Profile = Named & {
  options?: { effort?: string };
  model: string;
  sharing: Share;
  provider_id: string;
};
type Provider = {
  auth?: string;
  credential_id?: string | null;
  models?: { id: string }[];
  id: string;
  type: string;
  sharing: Share;
};
const limits = [
  ['org_day_usd', 'Organization per day'],
  ['org_month_usd', 'Organization per month'],
  ['user_day_usd', 'Per person per day'],
] as const;
export function AssistantSettingsTab({ org }: { org: string }) {
  const query = useSettings(org);
  const client = useQueryClient();
  const runner = useRunnerStatus(org);
  const providers = useRunnerQuery<Items<Provider>>(runner.data, '/providers');
  const profiles = useRunnerQuery<Items<Profile>>(runner.data, '/profiles');
  const needsCredentials = !!providers.data?.items.some((p) => p.credential_id);
  const credentials = useRunnerQuery<Items<Credential>>(
    runner.data,
    '/credentials',
    needsCredentials,
  );
  const to = new Date().toISOString().slice(0, 10);
  const from = to.slice(0, 8) + '01';
  const month = useQuery({
    queryKey: ['assistant', org, 'usage', from, to],
    enabled: query.data?.settings.enabled || query.data?.settings.summaries?.enabled || false,
    queryFn: ({ signal }) => usage(org, from, to, signal),
  });
  const [draft, setDraft] = useState<{
    settings: AssistantSettings;
    etag: string | null;
    choseProfile: boolean;
    choseSummaries: boolean;
  }>();
  const save = useMutation({
    mutationFn: ({ settings, etag }: { settings: AssistantSettings; etag: string }) =>
      saveSettings(org, settings, etag),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: settingsKey(org) });
      setDraft(undefined);
    },
  });
  if (query.isPending) return <p role="status">Loading assistant settings…</p>;
  if (!query.data)
    return (
      <p role="alert">
        Could not load assistant settings.{' '}
        <Button variant="link" onClick={() => void query.refetch()}>
          Retry
        </Button>
      </p>
    );
  const { settings: stored, etag } = draft ?? query.data;
  if (!('instructions' in stored))
    return <p>Ask an organization administrator to manage the assistant.</p>;
  const status = runner.data;
  const online = status?.status === 'online' && !!status.install_id;
  const groups =
    status?.groups.filter(
      (group) =>
        group.kind === 'native' &&
        group.all_projects &&
        status.runners.some((r) => r.group_id === group.id),
    ) ?? [];
  const selected = groups.find((group) => group.id === stored.runner_group_id);
  const groupIds = selected ? [selected.id] : groups.map((group) => group.id);
  const options =
    profiles.data?.items.filter(
      (profile) =>
        profile.sharing?.projects === 'all' &&
        providers.data?.items.some(
          (provider) =>
            provider.id === profile.provider_id &&
            assistantProvider(provider, credentials.data?.items, groupIds) &&
            (!provider.models || provider.models.some((model) => model.id === profile.model)),
        ),
    ) ?? [];
  const lowEffort = (preset: ProfilePreset) =>
    options.find((item) => recommendedModel(item.model, preset) && item.options?.effort === 'low');
  const recommended = lowEffort(profilePresets.assistant);
  const recommendedSummaries = lowEffort(profilePresets.summaries);
  // A suggestion is display state. It never makes the form dirty or
  // substitutes a different profile for an unavailable saved one.
  const storedSummaries = stored.summaries ?? { enabled: false, profile_id: '' };
  const summaries =
    !draft?.choseSummaries && !storedSummaries.profile_id && recommendedSummaries
      ? { ...storedSummaries, profile_id: recommendedSummaries.id }
      : storedSummaries;
  const settings = {
    ...stored,
    ...(!draft?.choseProfile && !stored.profile_id && recommended
      ? { profile_id: recommended.id }
      : {}),
    summaries,
  };
  const profile = options.find((option) => option.id === settings.profile_id);
  const summariesProfile = options.find((option) => option.id === summaries.profile_id);
  const inUse = settings.enabled || summaries.enabled;
  const ready =
    online &&
    selected &&
    settings.runner_id === status.install_id &&
    (!settings.enabled || profile) &&
    (!summaries.enabled || summariesProfile);
  const conflict = save.error instanceof ApiError && [409, 412].includes(save.error.status);
  function edit(change: Partial<AssistantSettings>, choseSummaries = false) {
    if (!('instructions' in stored)) return;
    if (!conflict) save.reset();
    setDraft({
      settings: { ...stored, ...change },
      etag,
      choseProfile: !!draft?.choseProfile || change.profile_id !== undefined,
      choseSummaries: !!draft?.choseSummaries || choseSummaries,
    });
  }
  const editSummaries = (change: Partial<typeof summaries>) =>
    edit({ summaries: { ...storedSummaries, ...change } }, change.profile_id !== undefined);
  const unavailable = !online || !groups.length || !options.length;
  const loading =
    runner.isPending ||
    (online &&
      (profiles.isPending || providers.isPending || (needsCredentials && credentials.isPending)));
  const failed = profiles.isError || providers.isError || (needsCredentials && credentials.isError);
  const models = groups.length
    ? '/runner/' + encodeURIComponent((selected ?? groups[0]!).id) + '/models'
    : undefined;
  const profileOptions = (suggested?: Profile) => (
    <>
      <option value="">Select a profile</option>
      {options.map((item) => (
        <option key={item.id} value={item.id}>
          {item.name} · {item.model} · {effortLabel(item.options?.effort)}
          {item.id === suggested?.id ? ' · Recommended' : ''}
        </option>
      ))}
    </>
  );
  return (
    <form
      className="grid max-w-4xl gap-5 text-sm"
      onSubmit={(e) => {
        e.preventDefault();
        if (draft && etag && !save.isPending && !conflict && (!inUse || ready))
          save.mutate({ settings, etag });
      }}
    >
      <fieldset className="grid min-w-0 gap-5" disabled={save.isPending}>
        <FramedCard title="Assistant" bodyClassName="grid gap-4 p-4">
          <div className="flex items-start gap-3">
            <Checkbox
              id="assistant-enable"
              checked={settings.enabled}
              disabled={!settings.enabled && unavailable}
              onCheckedChange={(value) => edit({ enabled: value === true })}
            />
            <div>
              <label className="font-medium" htmlFor="assistant-enable">
                Enable for everyone in this organization
              </label>
              <p className="mt-1 text-fg-muted">
                Each person keeps their own permissions and confirms changes. Private conversations
                are deleted after 90 days.
              </p>
            </div>
          </div>
          {loading ? (
            <p role="status">Checking runners and profiles…</p>
          ) : (
            (!online || !groups.length || failed) && (
              <div className="rounded-md bg-surface-raised p-3">
                {!online ||
                !status.groups.some(
                  (group) =>
                    group.kind === 'native' && status.runners.some((r) => r.group_id === group.id),
                ) ? (
                  <>
                    Connect a native runner to use the assistant.{' '}
                    <a className="underline" href="/runner">
                      Set up a runner
                    </a>
                  </>
                ) : !groups.length ? (
                  <>
                    Share a native runner group with every project.{' '}
                    <a className="underline" href="/settings/organization?tab=runners">
                      Manage runner access
                    </a>
                  </>
                ) : (
                  <>
                    Could not check model profile access.{' '}
                    <a className="underline" href={models}>
                      Manage model profiles
                    </a>
                  </>
                )}
              </div>
            )
          )}
          <div className="grid gap-4 sm:grid-cols-2">
            <label className="grid min-w-0 gap-1.5 font-medium">
              Runner group
              <select
                className={nativeSelectClasses}
                disabled={!online || !groups.length}
                required={inUse}
                value={selected && settings.runner_id === status?.install_id ? selected.id : ''}
                onChange={(e) =>
                  edit({
                    runner_id: status?.install_id ?? '',
                    runner_group_id: e.target.value,
                  })
                }
              >
                <option value="">Select a group</option>
                {groups.map((group) => (
                  <option key={group.id} value={group.id}>
                    {group.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="grid min-w-0 gap-1.5 font-medium">
              Model profile
              <select
                className={nativeSelectClasses}
                disabled={!selected || !options.length}
                required={settings.enabled}
                value={profile?.id ?? ''}
                onChange={(e) => edit({ profile_id: e.target.value })}
              >
                {profileOptions(recommended)}
              </select>
            </label>
          </div>
          {!loading && online && models && !failed && !recommended && (
            <p className="rounded-md bg-surface-raised p-3">
              No shared Claude Opus 5.6 profile with low effort is available.{' '}
              <a
                className="text-accent underline"
                href={models + '#' + profilePresets.assistant.hash}
              >
                Create recommended profile
              </a>
              {!options.length && (
                <>
                  {' '}
                  or{' '}
                  <a className="text-accent underline" href={models}>
                    manage model profiles
                  </a>
                </>
              )}
            </p>
          )}
          <p className="text-xs text-fg-muted">
            Only native groups and model profiles shared with every project are available.
          </p>
        </FramedCard>
        <FramedCard title="Summaries" bodyClassName="grid gap-4 p-4">
          <div className="flex items-start gap-3">
            <Checkbox
              id="summaries-enable"
              checked={summaries.enabled}
              disabled={!summaries.enabled && unavailable}
              onCheckedChange={(value) => editSummaries({ enabled: value === true })}
            />
            <div>
              <label className="font-medium" htmlFor="summaries-enable">
                Show a Summarize button on runs, runbooks, Home and Analytics
              </label>
              <p className="mt-1 text-fg-muted">
                Works with the assistant on or off, and uses its runner group. Each summary covers
                only what the person can read, and only they see it.
              </p>
            </div>
          </div>
          <label className="grid min-w-0 gap-1.5 font-medium sm:max-w-[calc(50%-0.5rem)]">
            Summary model profile
            <select
              className={nativeSelectClasses}
              disabled={!selected || !options.length}
              required={summaries.enabled}
              value={summariesProfile?.id ?? ''}
              onChange={(e) => editSummaries({ profile_id: e.target.value })}
            >
              {profileOptions(recommendedSummaries)}
            </select>
          </label>
          {!loading && online && models && !failed && !recommendedSummaries && (
            <p className="rounded-md bg-surface-raised p-3">
              A Claude Haiku 5.5 profile with low effort is enough for summaries and costs less.{' '}
              <a
                className="text-accent underline"
                href={models + '#' + profilePresets.summaries.hash}
              >
                Create summary profile
              </a>
            </p>
          )}
        </FramedCard>
        <FramedCard title="Spending limits" bodyClassName="grid gap-4 p-4">
          <p className="text-fg-muted">The assistant and summaries share these limits.</p>
          {(query.data.settings.enabled || query.data.settings.summaries?.enabled) && (
            <p className="text-fg-muted">
              {month.data
                ? money(month.data.cost_usd) + ' spent this month (UTC)'
                : month.isError
                  ? 'Monthly use unavailable.'
                  : 'Loading monthly use…'}
            </p>
          )}
          <div className="grid gap-4 sm:grid-cols-3">
            {limits.map(([key, label]) => (
              <label key={key} className="grid min-w-0 gap-1.5 font-medium">
                {label} (USD)
                <Input
                  required
                  type="number"
                  min="0"
                  step="any"
                  value={Number.isNaN(settings[key]) ? '' : settings[key]}
                  onChange={(e) => edit({ [key]: e.target.valueAsNumber })}
                />
              </label>
            ))}
          </div>
        </FramedCard>
        <div className="grid gap-1.5">
          <label htmlFor="assistant-instructions" className="font-medium">
            Instructions
          </label>
          <textarea
            id="assistant-instructions"
            rows={4}
            className={fieldClasses + ' py-2'}
            placeholder="Describe your team’s conventions and preferred wording."
            value={settings.instructions}
            onChange={(e) => edit({ instructions: e.target.value })}
          />
          <p className="text-xs text-fg-muted">
            Applies to every conversation. Do not include secrets.
          </p>
        </div>
      </fieldset>
      <div className="flex flex-wrap items-center gap-3">
        <Button
          type="submit"
          disabled={!etag || !draft || save.isPending || conflict || (inUse && !ready)}
        >
          {save.isPending ? 'Saving…' : 'Save changes'}
        </Button>
        {save.isSuccess && <p role="status">Settings saved.</p>}
        {conflict || !etag ? (
          <div role="alert">
            {conflict
              ? 'Settings changed since you opened this page. Copy your edits before reloading.'
              : 'The settings version is unavailable.'}
            <Button
              variant="link"
              disabled={query.isFetching}
              onClick={async () => {
                const fresh = await query.refetch();
                if (fresh.isSuccess) {
                  setDraft(undefined);
                  save.reset();
                }
              }}
            >
              Reload settings
            </Button>
          </div>
        ) : (
          save.error && (
            <p role="alert" className="text-verdict-fail-fg">
              {save.error instanceof ApiError
                ? save.error.code === 'assistant.profile_unavailable'
                  ? 'Check that the provider and model credential are available to every project and to the selected group.'
                  : save.error.message
                : 'Could not save settings. Try again.'}
            </p>
          )
        )}
      </div>
    </form>
  );
}
