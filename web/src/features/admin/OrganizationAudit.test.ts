import { expect, it } from 'vitest';
import { auditSearch, sentence } from './OrganizationAudit';
it('preserves only supported filters in the audit URL', () => {
  expect(
    auditSearch({
      tab: 'audit',
      audit: { actor: 'Dana', project: 'API', until: '2026-12-27', raw: 'secret' },
    }),
  ).toEqual({ audit: { actor: 'Dana', project: 'API', until: '2026-12-27' } });
});
it('identifies the person and distinguishes their agent', () => {
  const event = {
    id: '1',
    at: '2026-12-26',
    actor_kind: 'person',
    actor_id: 'Dana',
    target_kind: 'person',
    target_id: 'Lee',
    action: 'member.role',
    old_value: 'admin',
    new_value: 'member',
  };
  expect(sentence(event, (id) => id)).toBe('Dana changed Lee’s role from admin to member.');
  expect(sentence({ ...event, actor_kind: 'agent' }, (id) => id)).toContain('Dana’s agent');
});

it('names the Slack app and the changed settings', () => {
  const event = {
    id: '1',
    at: '2026-12-26',
    actor_kind: 'person',
    actor_id: 'Dana',
    target_kind: 'slack_app',
    target_id: 'sla_1',
    action: 'slack_app.updated',
    new_value: 'follow-ups, credentials replaced',
  };
  expect(sentence(event, (id) => id)).toBe(
    'Dana updated Slack app sla_1 (follow-ups, credentials replaced).',
  );
  expect(
    sentence(
      event,
      (id) => id,
      () => 'Operations help',
    ),
  ).toBe('Dana updated Slack app Operations help (follow-ups, credentials replaced).');
  for (const verb of ['created', 'deleted']) {
    expect(sentence({ ...event, action: 'slack_app.' + verb, new_value: null }, (id) => id)).toBe(
      'Dana ' + verb + ' Slack app sla_1.',
    );
  }
});
