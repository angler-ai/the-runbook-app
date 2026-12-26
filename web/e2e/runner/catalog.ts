import type { Route } from '@playwright/test';

// Mirror catalogs.*.fields and readChange in runner/packages/api/src/resources/catalog.ts.
// GET rows also contain read-only fields that must never be echoed in a write.
const writable: Record<string, string[]> = {
  groups: [
    'name',
    'projects',
    'concurrency',
    'cost_per_day_usd',
    'cost_per_month_usd',
    'alert_threshold_percent',
    'sandbox',
    'compute_rate',
    'function_limits',
  ],
  providers: [
    'name',
    'type',
    'auth',
    'credential_id',
    'endpoint',
    'region',
    'project_id',
    'workspace_id',
    'confirm_binding',
    'models',
    'sharing',
  ],
  profiles: ['name', 'provider_id', 'model', 'options', 'sharing'],
  'mcp-servers': [
    'name',
    'url',
    'transport',
    'credential_id',
    'tool_labels',
    'never_allowed',
    'sharing',
    'storage',
  ],
  policy: [
    'org_concurrency',
    'org_cost_per_day_usd',
    'org_cost_per_month_usd',
    'agent_concurrency',
    'agent_max_cost_usd',
    'default_egress',
    'credential_max_age_days',
    'time_zone',
    'project_limits',
    'run_max_cost_usd',
    'alert_threshold_percent',
    'anthropic_web_tools',
    'anthropic_cloud_unrestricted_network',
    'function_limits',
  ],
};

export function rejectInvalidCatalogWrite(route: Route, proxy: string) {
  const request = route.request();
  if (!['POST', 'PUT', 'PATCH'].includes(request.method())) return;
  const [, catalog, id, operation] = proxy.split('/');
  if (!catalog || operation || !Object.hasOwn(writable, catalog)) return;
  const body: unknown = request.postDataJSON();
  if (
    body &&
    typeof body === 'object' &&
    !Array.isArray(body) &&
    Object.keys(body).every(
      (key) =>
        writable[catalog]!.includes(key) || (catalog === 'groups' && !id && key === 'group_id'),
    )
  )
    return;
  return route.fulfill({
    status: 422,
    json: { error: { code: 'catalog.invalid', message: 'invalid runner catalog configuration' } },
  });
}
