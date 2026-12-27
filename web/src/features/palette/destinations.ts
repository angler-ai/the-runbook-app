/** Shared navigation for project search and the keyboard palette. */
export function destinations(scopes: readonly string[]) {
  const has = (scope: string) => scopes.includes(scope);
  return [
    { label: 'Runbooks', page: 'runbooks', allowed: has('runbooks:read') },
    { label: 'New runbook', page: 'runbooks/new', allowed: has('runbooks:write') },
    { label: 'Runs', page: 'executions', allowed: has('executions:read') },
    {
      label: 'Schedules',
      page: 'schedules',
      allowed: has('runbooks:read') && has('executions:read'),
    },
    { label: 'Skills', page: 'skills', allowed: has('skills:read') },
    { label: 'Memory', page: 'memory', allowed: has('runbooks:read') },
    {
      label: 'Publication reviews',
      page: 'publish-proposals',
      allowed: has('runbooks:read') && has('runbooks:publish'),
    },
    { label: 'Project variables', page: 'settings', allowed: has('runbooks:read') },
  ] as const;
}
