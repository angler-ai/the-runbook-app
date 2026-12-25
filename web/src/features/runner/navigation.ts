import type { RunnerRoot } from './roots';

export function sectionsFor(kind: RunnerRoot['kind'], costs: boolean) {
  return [
    [
      'Monitoring',
      costs
        ? (['overview', 'costs', 'budgets', 'audit'] as const)
        : (['overview', 'budgets', 'audit'] as const),
    ],
    ['Agents', ['agents', 'proposals']],
    [
      'Integrations',
      kind === 'anthropic'
        ? (['connections', 'credentials', 'vaults'] as const)
        : (['connections', 'credentials'] as const),
    ],
    ['Configuration', ['models', 'environments', 'policy']],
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
