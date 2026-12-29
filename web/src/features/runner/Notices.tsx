import { useQuery } from '@tanstack/react-query';
import { runnerHref } from './roots';
import { useOrgContext } from '../context/OrgContext';
import { useMe } from '../../api/hooks';
import { FramedCard } from '../../ui/layout';
import { runnerQueryOptions, useRunnerStatus } from './api';

const conditions = {
  offline: 'Runner offline for ten minutes',
  expiry: 'Credential expires within 14 days',
  budget_80: 'Budget reached 80%',
  budget_100: 'Budget reached 100%',
};

interface Notice {
  condition: keyof typeof conditions;
  event_id: string;
  started_at: string;
  label?: string;
  subject?: { scope: string; id?: string; period?: string };
}

export function RunnerNotices() {
  const { projects } = useOrgContext();
  const { data } = useMe();
  const admin = data?.org.role === 'owner' || data?.org.role === 'admin';
  const status = useRunnerStatus(admin ? data?.org.id : undefined);
  const notices = useQuery({
    ...runnerQueryOptions<{
      items: Notice[];
    }>(status.data, '/budgets?notices=true', admin),
    refetchInterval: 60_000,
  });
  const items =
    notices.data?.items.filter((item) => Object.hasOwn(conditions, item.condition)) ?? [];
  function destination(item: Notice) {
    const { scope, id } = item.subject ?? {};
    if (item.condition === 'offline') {
      const worker = status.data?.runners.find((r) => r.id === id);
      return runnerHref(worker?.group_id, '/runner/overview#runner-heartbeat');
    }
    if (item.condition === 'expiry') return '/runner/credentials';
    return runnerHref(scope === 'group' ? id : undefined, '/runner/budgets');
  }
  function title(item: Notice) {
    const { scope, id, period } = item.subject ?? {};
    const name =
      scope === 'runner'
        ? status.data?.runners.find((r) => r.id === id)?.name
        : scope === 'group'
          ? status.data?.groups.find((g) => g.id === id)?.name
          : scope === 'project'
            ? projects.find((p) => p.id === id)?.title
            : undefined;
    const label = Array.from((name || item.label || '').replace(/[\p{Cc}\p{Cf}]/gu, ''))
      .slice(0, 96)
      .join('');
    return [
      label,
      period === 'day' ? 'Daily' : period === 'month' ? 'Monthly' : '',
      conditions[item.condition],
    ]
      .filter(Boolean)
      .join(' · ');
  }
  if (!admin || !items.length) return null;
  return (
    <FramedCard title="Runner notices" className="mb-5" bodyClassName="p-4">
      <ul className="grid gap-2 text-sm wrap-anywhere">
        {items.map((item) => (
          <li key={item.event_id}>
            <a className="text-accent underline" href={destination(item)}>
              {title(item)}
            </a>{' '}
            · {new Date(item.started_at).toLocaleString()}
          </li>
        ))}
      </ul>
    </FramedCard>
  );
}
