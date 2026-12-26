import type { RunnerRoot } from './roots';

export function sectionsFor(kind: RunnerRoot['kind'], costs: boolean) {
  return [
    [
      'This runner',
      costs
        ? (['overview', 'agents', 'proposals', 'costs', 'audit'] as const)
        : (['overview', 'agents', 'proposals', 'audit'] as const),
    ],
    [
      'Resources',
      kind === 'anthropic'
        ? (['connections', 'credentials', 'vaults', 'models'] as const)
        : (['connections', 'credentials', 'models'] as const),
    ],
    ['Shared settings', ['environments', 'budgets', 'policy']],
  ] as const;
}

export const runnerPageLabels: Record<string, string> = {
  overview: 'Overview',
  costs: 'Costs',
  budgets: 'Budgets',
  audit: 'Audit',
  agents: 'Agents',
  proposals: 'Proposals',
  connections: 'Connections',
  credentials: 'Credentials',
  vaults: 'Vaults',
  models: 'Models',
  environments: 'Environments',
  policy: 'Policy',
};
