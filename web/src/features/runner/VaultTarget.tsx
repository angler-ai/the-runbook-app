// Where a new credential stored in an Anthropic vault goes (design §6.6): a
// Claude provider (its workspace holds the vault), exactly one project, and
// one of that project's vaults (`default` is created on first use).
import { useState } from 'react';
import { runnerError, useRunnerQuery, type Items, type RunnerStatus } from './api';
import { Field } from './presentation';
import { FieldError, selectClasses } from './runnerForms';
import { isAnthropicProviderType, type Project } from './resources';
import type { Credential } from './Credentials';
import { DEFAULT_VAULT, VAULT_LIMIT, type ListedVault } from './vault-storage';

export function VaultTargetFields({
  status,
  projects,
  disabled = false,
  projectScoped = false,
  canListProject = false,
}: {
  status: RunnerStatus;
  projects: Project[];
  disabled?: boolean;
  projectScoped?: boolean;
  canListProject?: boolean;
}) {
  const providers = useRunnerQuery<Items<{ id: string; name: string; type: string }>>(
    status,
    '/providers',
  );
  const claude = (providers.data?.items ?? []).filter(({ type }) => isAnthropicProviderType(type));
  const [chosen, setChosen] = useState<string>();
  const [project, setProject] = useState('');
  const provider = chosen ?? claude[0]?.id;
  const vaults = useRunnerQuery<Items<ListedVault>>(
    status,
    `/anthropic/vaults?provider_id=${encodeURIComponent(provider ?? '-')}${projectScoped ? `&project_id=${encodeURIComponent(project)}` : ''}`,
    Boolean(provider) && (!projectScoped || (Boolean(project) && canListProject)),
  );
  const named = (vaults.data?.items ?? []).filter(
    (vault) =>
      vault.kind === 'owned' && vault.project_id === project && vault.name !== DEFAULT_VAULT,
  );
  return (
    <fieldset className="grid gap-3 rounded-md border border-border p-3" disabled={disabled}>
      <legend className="px-1 text-sm font-medium">Anthropic vault</legend>
      <p className="text-sm text-fg-muted">
        Runbook writes the secret to this vault and keeps no copy. Runbooks in the project that list
        the vault can use it.
      </p>
      <Field label="Anthropic provider">
        <select
          name="vault-provider"
          className={selectClasses}
          value={provider ?? ''}
          onChange={(event) => setChosen(event.target.value)}
        >
          {!claude.length && <option value="">No Claude provider</option>}
          {claude.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name}
            </option>
          ))}
        </select>
      </Field>
      <Field label="Project">
        <select
          name="vault-project"
          className={selectClasses}
          value={project}
          onChange={(event) => setProject(event.target.value)}
        >
          <option value="">Choose a project</option>
          {projects.map((item) => (
            <option key={item.id} value={item.id}>
              {item.title}
            </option>
          ))}
        </select>
      </Field>
      {providers.error && (
        <p role="alert" className="text-sm text-danger">
          The Claude providers couldn’t be loaded. {runnerError(providers.error)}
        </p>
      )}
      {vaults.error && (
        <p role="alert" className="text-sm text-danger">
          The project’s vaults couldn’t be loaded, so only default is listed.{' '}
          {runnerError(vaults.error)}
        </p>
      )}
      <Field label="Vault">
        <select name="vault-name" className={selectClasses} defaultValue={DEFAULT_VAULT}>
          <option value={DEFAULT_VAULT}>{DEFAULT_VAULT}</option>
          {named.map((vault) => (
            <option key={vault.id} value={String(vault.name)}>
              {vault.name} ({vault.credential_count} of {VAULT_LIMIT})
            </option>
          ))}
        </select>
      </Field>
    </fieldset>
  );
}

/** The chosen provider, project and vault, or a field error. */
export function readVaultTarget(fields: FormData, projects: Project[]) {
  const provider = String(fields.get('vault-provider') ?? '');
  if (!provider)
    throw new FieldError(
      'vault-provider',
      'Add a Claude API or Claude on Google Cloud provider under Models first.',
    );
  const project = String(fields.get('vault-project') ?? '');
  if (!projects.some(({ id }) => id === project))
    throw new FieldError('vault-project', 'Choose the project whose vault holds it.');
  return {
    project,
    provider_id: provider,
    vault_name: String(fields.get('vault-name') ?? '') || DEFAULT_VAULT,
  };
}

/** Where a credential stored in an Anthropic vault lives: never its value. */
export function VaultStorageSummary({
  credential,
  projects,
}: {
  credential: Credential;
  projects: Project[];
}) {
  const projectTitle = (id: string | undefined) =>
    projects.find((project) => project.id === id)?.title ?? id ?? 'Unknown project';
  return (
    <div
      role="group"
      aria-label="Anthropic vault storage"
      className="grid gap-2 rounded-md border border-border bg-bg p-3 text-sm"
    >
      <p className="font-medium">
        Stored in Anthropic vault {credential.anthropic_vault_name ?? DEFAULT_VAULT}
      </p>
      <dl className="grid gap-2 sm:grid-cols-2">
        <div className="min-w-0">
          <dt className="text-xs text-fg-muted">Anthropic credential ID</dt>
          <dd className="font-mono break-all">
            {credential.anthropic_credential_id ?? 'Not written yet'}
          </dd>
        </div>
        <div>
          <dt className="text-xs text-fg-muted">Project</dt>
          <dd>
            {projectTitle(
              Array.isArray(credential.sharing.projects)
                ? credential.sharing.projects[0]
                : undefined,
            )}
          </dd>
        </div>
        {(credential.type === 'mcp-bearer' || credential.type === 'mcp-oauth') &&
          credential.anthropic_tools_status && (
            <div className="sm:col-span-2">
              <dt className="text-xs text-fg-muted">Tools</dt>
              <dd>
                {credential.anthropic_tools_status === 'discovered'
                  ? `${credential.anthropic_tools?.length ?? 0} ${credential.anthropic_tools?.length === 1 ? 'tool' : 'tools'} discovered`
                  : 'Tools unknown'}
                {credential.anthropic_tools_status === 'unknown' && (
                  <span className="block text-xs text-fg-muted">
                    The server’s tools couldn’t be listed when the secret was written.{' '}
                    {credential.type === 'mcp-oauth'
                      ? 'Reconnect to list them again.'
                      : 'Rotate the token to list them again.'}
                  </span>
                )}
              </dd>
            </div>
          )}
      </dl>
    </div>
  );
}
