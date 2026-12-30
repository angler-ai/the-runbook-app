import type { Credential } from '../runner/Credentials';
import type { Share } from '../runner/resources';

// Low-effort profiles suggested in the Assistant settings. The hash opens the
// prefilled form on the runner's Models page.
export const profilePresets = {
  assistant: {
    hash: 'assistant-profile',
    name: 'Assistant',
    model: 'claude-opus-5-6',
    purpose: 'the assistant',
  },
  summaries: {
    hash: 'summaries-profile',
    name: 'Summaries',
    model: 'claude-haiku-5-5',
    purpose: 'summaries',
  },
} as const;
export type ProfilePreset = (typeof profilePresets)[keyof typeof profilePresets];

export function recommendedModel(id: string, { model }: ProfilePreset) {
  const dated = '(?:[-@](?:\\d{8}|\\d{4}-\\d{2}-\\d{2}))?$';
  return new RegExp('(?:^|[/:.])' + model + dated, 'i').test(id);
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
