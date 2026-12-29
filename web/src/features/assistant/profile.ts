import type { Credential } from '../runner/Credentials';
import type { Share } from '../runner/resources';

export const assistantModel = 'claude-opus-5-6';
export function recommendedModel(id: string) {
  return /(?:^|[/:.])claude-opus-5-6(?:[-@](?:\d{8}|\d{4}-\d{2}-\d{2}))?$/i.test(id);
}

// Filter on the access metadata the runner exposes. The server rechecks
// the binding and pricing when an administrator saves the settings.
export function assistantProvider(
  provider: { type: string; sharing: Share; auth?: string; credential_id?: string | null },
  credentials: readonly Credential[] | undefined,
  groupIds: readonly string[],
) {
  if (
    provider.sharing?.projects !== 'all' ||
    !['anthropic', 'vertex', 'vertex-gemini', 'openai-compatible'].includes(provider.type)
  )
    return false;
  if (provider.auth === 'attached') return ['vertex', 'vertex-gemini'].includes(provider.type);
  if (!provider.credential_id) return provider.auth !== 'stored';
  return credentials?.some(
    (c) =>
      c.id === provider.credential_id &&
      c.status === 'active' &&
      c.type === 'model-provider' &&
      c.storage !== 'anthropic_vault' &&
      c.sharing?.projects === 'all' &&
      c.delivery.includes('model') &&
      (c.groups === 'all' ||
        (Array.isArray(c.groups) && c.groups.some((id) => groupIds.includes(id)))),
  );
}

export function effortLabel(effort: unknown) {
  return typeof effort === 'string' && effort ? effort + ' effort' : 'Provider default';
}
