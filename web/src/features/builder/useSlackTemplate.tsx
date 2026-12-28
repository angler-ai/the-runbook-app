import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { api, ApiError } from '../../api/client';
import { useMe, useMeta } from '../../api/hooks';
import { Input, nativeSelectClasses } from '../../ui/primitives/input';
import { useRunnerQuery, useRunnerStatus, type Items } from '../runner/api';
import { Field, groupServes } from '../runner/presentation';
import { isSlackOptions } from './templates';
import { RUNBOOK_ID } from './ids';

type Grant = { label: string };
type Agent = {
  name: string;
  status: string;
  group_id: string;
  current_version_id?: string;
  ceiling?: { tools: Grant[]; hosts: Grant[]; credentials: Grant[] };
};

export function useSlackTemplate(enabled: boolean, projectId: string) {
  const [slug, setSlug] = useState('');
  const [quick, setQuick] = useState('');
  const [deep, setDeep] = useState('');
  const [groupIds, setGroupIds] = useState('');
  const [follow, setFollow] = useState(false);
  const meta = useMeta();
  const me = useMe();
  const org = enabled && meta.data?.capabilities?.v07_formats ? me.data?.org.id : undefined;
  const apps = useQuery({
    queryKey: ['slack-apps', org],
    enabled: !!org,
    retry: false,
    queryFn: async () =>
      (
        await api.GET('/v1/orgs/{org}/slack-apps', { params: { path: { org: org! } } })
      ).data!.items.filter((app) => 'follow_ups' in app),
  });
  const runner = useRunnerStatus(org);
  const agents = useRunnerQuery<Items<Agent>>(
    org ? runner.data : undefined,
    `/projects/${projectId}/agents`,
  );
  if (!enabled) return {};
  const notice = (text: string) => ({
    options: undefined,
    fields: (
      <p role="status" className="text-sm text-fg-muted">
        {text}
      </p>
    ),
  });
  if (meta.isError || me.isError) return notice('Could not load server settings. Try again.');
  if (meta.isPending || me.isPending) return notice('Checking server settings…');
  if (!org)
    return notice(
      'The server has not enabled 0.7.0 formats. Ask your operator to set RUNBOOK_ENABLE_V07_FORMATS=1 after upgrading all servers.',
    );
  // Only organization admins can list apps. An editor can use a known slug.
  const manual = apps.error instanceof ApiError && apps.error.status === 403;
  if (apps.isPending) return notice('Loading Slack apps…');
  if (apps.isError && !manual) return notice('Could not load Slack apps. Try again.');
  const available = (apps.data ?? []).filter(
    (a) => !a.disabled && (!a.projects || a.projects.includes(projectId)),
  );
  if (!manual && !available.length)
    return notice(
      'No Slack app is available for this project. Ask an admin to connect one in Organization settings → Slack apps.',
    );
  if (runner.isPending || agents.isLoading) return notice('Loading agents…');
  if (runner.isError || agents.isError)
    return notice('Could not load project agents. Check your runner access and try again.');
  if (runner.data?.status !== 'online' || !runner.data.install_id)
    return notice('Connect a runner to this project and bring it online to choose agents.');
  const names = (agents.data?.items ?? [])
    .filter(
      (a) =>
        a.status === 'active' &&
        a.current_version_id &&
        groupServes(runner.data, a.group_id, projectId) &&
        a.ceiling &&
        [...a.ceiling.tools, ...a.ceiling.hosts, ...a.ceiling.credentials].every(
          (grant) => grant.label === 'read',
        ),
    )
    .map((a) => a.name);
  if (!names.length)
    return notice(
      'No suitable agent is available. In Agents, add or activate a read-only agent for this project.',
    );

  const selected = available.find((a) => a.slug === slug) ?? available[0];
  const canFollow = manual || !!selected?.follow_ups;
  const options = {
    app: manual ? slug.trim() : selected!.slug,
    quick: names.includes(quick) ? quick : names[0]!,
    deep: names.includes(deep) ? deep : (names[1] ?? names[0]!),
    groups: groupIds.trim() ? groupIds.split(',').map((id) => id.trim()) : [],
    follow: canFollow && follow,
  };
  const validApp = RUNBOOK_ID.test(options.app);
  const valid = isSlackOptions(options);
  const choices = names.map((name) => <option key={name}>{name}</option>);
  const changeApp = (value: string) => {
    setSlug(value);
    setFollow(false);
  };
  return {
    options: valid ? options : undefined,
    fields: (
      <fieldset className="grid min-w-0 gap-3 text-xs text-fg-muted">
        <legend className="mb-1 text-sm font-medium text-fg">Slack settings</legend>
        {manual ? (
          <>
            <Field label="Slack app slug">
              <Input value={slug} maxLength={63} onChange={(e) => changeApp(e.target.value)} />
            </Field>
            <p>
              Ask an organization admin for the slug of an app enabled for this project. Publishing
              checks access.
            </p>
          </>
        ) : (
          <Field label="Slack app">
            <select
              className={nativeSelectClasses}
              value={options.app}
              onChange={(e) => changeApp(e.target.value)}
            >
              {available.map((a) => (
                <option key={a.slug} value={a.slug}>
                  {a.name} ({a.slug})
                </option>
              ))}
            </select>
          </Field>
        )}
        <div className="grid min-w-0 gap-2 sm:grid-cols-2">
          <Field label="Triage and quick answers">
            <select
              className={nativeSelectClasses}
              value={options.quick}
              onChange={(e) => setQuick(e.target.value)}
            >
              {choices}
            </select>
          </Field>
          <Field label="Escalated answers">
            <select
              className={nativeSelectClasses}
              value={options.deep}
              onChange={(e) => setDeep(e.target.value)}
            >
              {choices}
            </select>
          </Field>
        </div>
        <p>
          Choose a low-cost agent for triage and a stronger one for hard questions. Both use their
          default model profiles.
        </p>
        <Field label="Slack user group IDs (optional)">
          <Input
            value={groupIds}
            placeholder="S123, S456"
            onChange={(e) => setGroupIds(e.target.value)}
          />
        </Field>
        <p>
          Leave blank for all full workspace members, or enter groups separated by commas. Guests
          and shared channels are excluded.
        </p>
        {!valid && (
          <p role="alert">
            {!validApp
              ? 'Enter a valid app slug.'
              : 'Enter up to 256 group IDs starting with S, using uppercase letters and digits.'}
          </p>
        )}
        <label className="flex gap-2 text-sm text-fg">
          <input
            type="checkbox"
            disabled={!canFollow}
            checked={options.follow}
            onChange={(e) => setFollow(e.target.checked)}
          />
          Follow up in threads without a mention
        </label>
        <p>
          {canFollow
            ? 'This requires an app that receives every message in channels it joins.'
            : 'An admin must allow follow-ups on this app and update its Slack subscriptions first.'}
        </p>
      </fieldset>
    ),
  };
}
