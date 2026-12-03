import type { Route } from '@runbook/runner-shared/http';
import { audit } from '../audit.ts';
import { VaultError } from '../errors.ts';
import type { Vault } from '../vault.ts';

function unavailable(): never {
  throw new VaultError(403, 'anthropic.environment_key_unavailable', 'environment key unavailable');
}

export function anthropicEnvironmentKey(vault: Vault): Route {
  return {
    method: 'POST', path: '/internal/anthropic/environment-key', callers: ['anthropic-sandbox'], maxBodyBytes: 1024,
    async handle({ body, runnerId }) {
      const { environment_id: environmentId, ma_environment_id: queueId } = (body ?? {}) as {
        environment_id?: unknown; ma_environment_id?: unknown;
      };
      const valid = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,128}$/.test(value);
      if (!runnerId || !valid(environmentId) || (queueId !== undefined && !valid(queueId))) unavailable();
      const { rows } = await vault.pool.query<{
        credential_id: string; ma_environment_id: string; group_id: string; project_id: string;
      }>(`
        SELECT credential_id, ma_environment_id, group_id, project_id FROM anthropic_self_hosted_queue_releases
        WHERE environment_id = $1 AND org_id = $2 AND runner_id = $3
          AND ($4::text IS NULL OR ma_environment_id = $4)`,
      [environmentId, vault.orgId, runnerId, queueId ?? null]);
      const release = rows[0];
      if (!release || rows.some((row) => row.ma_environment_id !== release.ma_environment_id)) unavailable();
      const credentialId = release.credential_id;
      // A provider's key (a Claude API key) is never an environment key, however it came to be bound.
      const { rowCount: providerKey } = await vault.pool.query('SELECT 1 FROM providers WHERE credential_id = $1 LIMIT 1',
        [credentialId]);
      if (providerKey) unavailable();

      const opened = await vault.secrets.openForRelease({ credentialId, async authorize(credential) {
        // The explicit Anthropic group and the exact queue binding gate the key; it is shared with no project.
        if (credential.status !== 'active' || !['api-key', 'secret'].includes(credential.type) ||
            !rows.some(({ group_id }) => Array.isArray(credential.groups) && credential.groups.includes(group_id))) unavailable();
      } });
      try {
        const key = opened.value.toString('utf8');
        if (!key.startsWith('sk-ant-') || key.length === 'sk-ant-'.length) unavailable();
        await audit(vault.pool, { actor: { kind: 'process', id: 'anthropic-sandbox' },
          action: 'anthropic.environment_key_released', resource_type: 'environment', resource_id: environmentId,
          group_id: rows[0]!.group_id, runner_id: runnerId, detail: { credential_id: credentialId, version: opened.version } });
        return { body: { environment_key: key } };
      } finally {
        opened.value.fill(0);
      }
    },
  };
}
