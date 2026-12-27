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
