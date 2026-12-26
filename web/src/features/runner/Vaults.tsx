import { RunnerSlot } from './RunnerHeader';
// Settings › Runner › Anthropic › Vaults (design §6.6). A project's own
// Anthropic vaults hold the credentials Runbook writes there (each up to 20;
// `default` is created on first use), and a runbook picks the vaults its
// Anthropic steps use. Vaults made in the Claude Console are linked by an
// org owner and shared with chosen projects; Runbook shows their metadata
// and never changes them.
import { useState } from 'react';
import { Plus, Vault } from 'lucide-react';
import { EmptyState } from '../../ui/layout';
import { Button } from '../../ui/primitives/button';
import { Input } from '../../ui/primitives/input';
import { isAnthropicProviderType, type Project } from './resources';
import {
  runnerError,
  useRunnerMutation,
  useRunnerQuery,
  type Items,
  type RunnerStatus,
} from './api';
import { Field, panel, Rows } from './presentation';
import { FieldError, Problem, RunnerForm, readText, selectClasses, textLink } from './runnerForms';
import { RunnerLink } from './roots';
import {
  DEFAULT_VAULT,
  VAULT_LIMIT,
  vaultNameProblem,
  type ListedVault,
  type VaultCredentialMetadata,
} from './vault-storage';

type Provider = { id: string; name: string; type: string };

type Editing =
  | { kind: 'create'; project: Project }
  | { kind: 'rename'; vault: ListedVault }
  | { kind: 'share'; vault: ListedVault }
  | { kind: 'link' }
  | { kind: 'archive'; vault: ListedVault }
  | { kind: 'unlink'; vault: ListedVault };

const credentialKinds: Record<string, string> = {
  static_bearer: 'Bearer token',
  mcp_oauth: 'MCP OAuth',
  environment_variable: 'Environment variable',
};

/** A Console credential's name and key: never its value. */
function describeCredential(credential: VaultCredentialMetadata) {
  const key = credential.mcp_server_url ?? credential.secret_name;
  const kind = credentialKinds[credential.type ?? ''] ?? credential.type ?? 'Credential';
  return `${credential.display_name || credential.id} (${kind}${key ? `, ${key}` : ''})`;
}

function count(vault: Pick<ListedVault, 'credential_count'> | undefined) {
  return `${vault?.credential_count ?? 0} of ${VAULT_LIMIT}`;
}

function ProjectChoices({
  projects,
  initial = [],
  legend,
}: {
  projects: Project[];
  initial?: string[];
  legend: string;
}) {
  return (
    <fieldset className="grid gap-2 rounded-md border border-border p-3">
      <legend className="px-1 text-sm font-medium">{legend}</legend>
      {projects.map((project) => (
        <label className="flex gap-2 text-sm" key={project.id}>
          <input
            type="checkbox"
            name="projects"
            value={project.id}
            defaultChecked={initial.includes(project.id)}
            className="accent-accent"
          />
          {project.title}
        </label>
      ))}
    </fieldset>
  );
}

function chosenProjects(data: FormData) {
  const projects = data.getAll('projects').map(String);
  if (!projects.length) throw new FieldError('projects', 'Choose at least one project.');
  return projects;
}

export function Vaults({
  status,
  editable,
  owner,
  projects,
}: {
  status: RunnerStatus;
  editable: boolean;
  owner: boolean;
  projects: Project[];
}) {
  const providers = useRunnerQuery<Items<Provider>>(status, '/providers');
  const anthropic = (providers.data?.items ?? []).filter(({ type }) =>
    isAnthropicProviderType(type),
  );
  const [chosen, setChosen] = useState<string>();
  const provider = anthropic.find(({ id }) => id === chosen) ?? anthropic[0];
  const vaults = useRunnerQuery<Items<ListedVault>>(
    status,
    `/anthropic/vaults?provider_id=${encodeURIComponent(provider?.id ?? '-')}`,
    Boolean(provider),
  );
  const mutation = useRunnerMutation(status);
  const [editing, setEditing] = useState<Editing>();
  const [linkChoice, setLinkChoice] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const items = vaults.data?.items ?? [];
  const linked = items.filter(({ kind }) => kind === 'linked');
  const linkable = items.filter(({ kind }) => kind === 'linkable');
  const linkTarget = linkable.find(({ id }) => id === linkChoice);
  const locked = !editable || mutation.isPending;

  function open(next: Editing | undefined) {
    setEditing(next);
    setLinkChoice('');
    setMessage('');
    setError('');
  }

  async function change(
    action: { path: string; method: 'POST' | 'PATCH' | 'DELETE'; body?: unknown },
    done: string,
  ) {
    setMessage('');
    setError('');
    try {
      await mutation.mutateAsync(action);
      setEditing(undefined);
      setMessage(done);
    } catch (problem) {
      setError(runnerError(problem));
    }
  }

  if (providers.isPending) return <p role="status">Loading providers…</p>;
  if (providers.error) return <Problem>{runnerError(providers.error)}</Problem>;
  if (!provider)
    return (
      <EmptyState
        icon={Vault}
        title="No Anthropic provider"
        description="Add a Claude API or Claude on Google Cloud provider under Models. Its workspace holds the vaults."
        action={
          <RunnerLink className={textLink} to="/runner/models">
            Open Models
          </RunnerLink>
        }
      />
    );

  const vaultPath = (vault: ListedVault) => `/anthropic/vaults/${encodeURIComponent(vault.id)}`;
  const confirm = editing?.kind === 'archive' || editing?.kind === 'unlink' ? editing : undefined;

  return (
    <div className="grid gap-6">
      {anthropic.length > 1 && (
        <Field label="Provider">
          <select
            className={selectClasses + ' sm:w-80'}
            value={provider.id}
            onChange={(event) => {
              setChosen(event.target.value);
              open(undefined);
            }}
          >
            {anthropic.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
        </Field>
      )}
      {vaults.error && <Problem>{runnerError(vaults.error)}</Problem>}
      {vaults.isPending ? (
        <p role="status">Loading vaults…</p>
      ) : (
        !vaults.error && (
          <>
            <section className="grid gap-4" aria-labelledby="project-vaults">
              <div>
                <h2 id="project-vaults" className="font-semibold">
                  Project vaults
                </h2>
                <p className="text-sm text-fg-muted">
                  Runbook creates and owns these vaults in the provider’s workspace. Each holds up
                  to {VAULT_LIMIT} credentials. Runbook keeps no copy of the secrets. Anthropic
                  steps use the vaults listed in <code>vaults</code> or the project’s{' '}
                  <code>default</code> vault when none are listed.
                </p>
              </div>
              {projects.map((project) => {
                const owned = items
                  .filter((vault) => vault.kind === 'owned' && vault.project_id === project.id)
                  .sort((a, b) =>
                    a.name === DEFAULT_VAULT
                      ? -1
                      : b.name === DEFAULT_VAULT
                        ? 1
                        : String(a.name).localeCompare(String(b.name)),
                  );
                const hasDefault = owned.some(({ name }) => name === DEFAULT_VAULT);
                return (
                  <div key={project.id} className="grid gap-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h3 className="text-sm font-semibold">{project.title}</h3>
                      {editable && (
                        <Button
                          variant="secondary"

                          aria-label={`New vault in ${project.title}`}
                          disabled={locked}
                          onClick={() => open({ kind: 'create', project })}
                        >
                          <Plus aria-hidden /> New vault
                        </Button>
                      )}
                    </div>
                    <Rows
                      fixed
                      numericColumns={['Credentials']}
                      label={`${project.title} vaults`}
                      stackOnMobile
                      columns={['Name', 'Credentials', 'Actions']}
                      rows={[
                        ...(hasDefault
                          ? []
                          : [
                              {
                                id: `${project.id}-default`,
                                cells: [
                                  <span className="font-mono">{DEFAULT_VAULT}</span>,
                                  <span className="text-fg-muted">
                                    0 of {VAULT_LIMIT}. Created on first use.
                                  </span>,
                                  null,
                                ],
                              },
                            ]),
                        ...owned.map((vault) => ({
                          id: vault.id,
                          cells: [
                            <span className="font-mono wrap-anywhere">{vault.name}</span>,
                            <span>
                              {count(vault)}
                              {vault.credential_count >= VAULT_LIMIT && (
                                <span className="ml-2 rounded-full border border-warn px-2 py-0.5 text-xs font-medium">
                                  Full
                                </span>
                              )}
                            </span>,
                            editable && vault.name !== DEFAULT_VAULT ? (
                              <div className="flex flex-wrap gap-2">
                                <Button
                                  variant="link"
                                  size="inline"
                                  aria-label={`Rename ${vault.name}`}
                                  disabled={locked}
                                  onClick={() => open({ kind: 'rename', vault })}
                                >
                                  Rename
                                </Button>
                                <Button
                                  variant="link"
                                  size="inline"
                                  aria-label={`Archive ${vault.name}`}
                                  aria-describedby={
                                    vault.credential_count > 0 ? `${vault.id}-busy` : undefined
                                  }
                                  disabled={locked || vault.credential_count > 0}
                                  onClick={() => open({ kind: 'archive', vault })}
                                >
                                  Archive
                                </Button>
                                {vault.credential_count > 0 && (
                                  <span id={`${vault.id}-busy`} className="sr-only">
                                    Revoke its credentials first.
                                  </span>
                                )}
                              </div>
                            ) : null,
                          ],
                        })),
                      ]}
                    />
                  </div>
                );
              })}
            </section>
            <section className="grid gap-3" aria-labelledby="linked-vaults">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <h2 id="linked-vaults" className="font-semibold">
                    Linked Console vaults
                  </h2>
                  <p className="text-sm text-fg-muted">
                    Vaults made in the Claude Console. An organization owner links one and chooses
                    the projects that may use it. Runbook shows their metadata only and never
                    changes them.
                  </p>
                </div>
                {editable && owner && (
                  <RunnerSlot>
                    <Button
                      disabled={locked || !linkable.length}
                      onClick={() => open({ kind: 'link' })}
                    >
                      Link a vault
                    </Button>
                  </RunnerSlot>
                )}
              </div>
              {linked.length ? (
                <Rows
                  numericColumns={['Credentials']}
                  label="Linked Console vaults"
                  stackOnMobile
                  columns={['Name', 'Console vault', 'Credentials', 'Projects', 'Actions']}
                  rows={linked.map((vault) => ({
                    id: vault.id,
                    cells: [
                      <span className="font-mono wrap-anywhere">{vault.name}</span>,
                      vault.display_name,
                      <div className="grid gap-1">
                        <span>{count(vault)}</span>
                        <ul className="grid gap-0.5 text-xs text-fg-muted">
                          {vault.credentials.map((credential) => (
                            <li key={credential.id} className="break-all">
                              {describeCredential(credential)}
                            </li>
                          ))}
                        </ul>
                      </div>,
                      projects
                        .filter(({ id }) => vault.projects.includes(id))
                        .map(({ title }) => title)
                        .join(', ') || 'No project',
                      editable && owner ? (
                        <div className="flex flex-wrap gap-2">
                          <Button
                            variant="link"
                            size="inline"
                            aria-label={`Edit projects for ${vault.name}`}
                            disabled={locked}
                            onClick={() => open({ kind: 'share', vault })}
                          >
                            Edit projects
                          </Button>
                          <Button
                            variant="link"
                            size="inline"
                            aria-label={`Rename ${vault.name}`}
                            disabled={locked}
                            onClick={() => open({ kind: 'rename', vault })}
                          >
                            Rename
                          </Button>
                          <Button
                            variant="link"
                            size="inline"
                            aria-label={`Unlink ${vault.name}`}
                            disabled={locked}
                            onClick={() => open({ kind: 'unlink', vault })}
                          >
                            Unlink
                          </Button>
                        </div>
                      ) : null,
                    ],
                  }))}
                />
              ) : (
                <p className="text-sm text-fg-muted">No Console vaults are linked.</p>
              )}
              {editable && !owner && (
                <p className="text-sm text-fg-muted">
                  Only an organization owner can link Console vaults, rename them or change their
                  projects.
                </p>
              )}
            </section>
          </>
        )
      )}
      {editing?.kind === 'create' && (
        <RunnerForm
          aria-label={`New vault in ${editing.project.title}`}
          className={panel + ' grid gap-3'}
          onSubmit={async (event) => {
            const name = readText(new FormData(event.currentTarget), 'name');
            const problem = vaultNameProblem(name, 'owned');
            if (problem) throw new FieldError('name', problem);
            await change(
              {
                path: '/anthropic/vaults',
                method: 'POST',
                body: { provider_id: provider.id, project_id: editing.project.id, name },
              },
              `Created vault ${name}.`,
            );
          }}
        >
          <h2 className="font-semibold">New vault in {editing.project.title}</h2>
          <Field label="Vault name">
            <Input name="name" autoComplete="off" className="font-mono sm:w-80" />
          </Field>
          <p className="text-xs text-fg-muted">
            Lowercase letters, digits and -, such as marketing-prod. Runbooks list it by this name.
          </p>
          <div className="flex gap-2">
            <Button type="submit" disabled={locked}>
              Create vault
            </Button>
            <Button type="button" variant="secondary" onClick={() => open(undefined)}>
              Cancel
            </Button>
          </div>
        </RunnerForm>
      )}
      {editing?.kind === 'rename' && (
        <RunnerForm
          aria-label={`Rename ${editing.vault.name}`}
          className={panel + ' grid gap-3'}
          onSubmit={async (event) => {
            const name = readText(new FormData(event.currentTarget), 'name');
            const problem = vaultNameProblem(
              name,
              editing.vault.kind === 'linked' ? 'linked' : 'owned',
            );
            if (problem) throw new FieldError('name', problem);
            await change(
              { path: vaultPath(editing.vault), method: 'PATCH', body: { name } },
              `Renamed ${editing.vault.name} to ${name}.`,
            );
          }}
        >
          <Field label={`New name for ${editing.vault.name}`}>
            <Input
              name="name"
              autoComplete="off"
              className="font-mono sm:w-80"
              defaultValue={editing.vault.name ?? ''}
            />
          </Field>
          <p className="text-xs text-fg-muted">
            Runbooks that list the old name fail until they’re published with the new one.
          </p>
          <div className="flex gap-2">
            <Button type="submit" disabled={locked}>
              Save name
            </Button>
            <Button type="button" variant="secondary" onClick={() => open(undefined)}>
              Cancel
            </Button>
          </div>
        </RunnerForm>
      )}
      {editing?.kind === 'share' && (
        <RunnerForm
          aria-label={`Projects for ${editing.vault.name}`}
          className={panel + ' grid gap-3'}
          onSubmit={async (event) => {
            const chosenIds = chosenProjects(new FormData(event.currentTarget));
            // Projects this person can't see stay as they are.
            const hidden = editing.vault.projects.filter(
              (id) => !projects.some((project) => project.id === id),
            );
            await change(
              {
                path: vaultPath(editing.vault),
                method: 'PATCH',
                body: { projects: [...chosenIds, ...hidden] },
              },
              `Saved the projects for ${editing.vault.name}.`,
            );
          }}
        >
          <ProjectChoices
            projects={projects}
            initial={editing.vault.projects}
            legend={`Projects that may use ${editing.vault.name}`}
          />
          <div className="flex gap-2">
            <Button type="submit" disabled={locked}>
              Save projects
            </Button>
            <Button type="button" variant="secondary" onClick={() => open(undefined)}>
              Cancel
            </Button>
          </div>
        </RunnerForm>
      )}
      {editing?.kind === 'link' && (
        <RunnerForm
          aria-label="Link a Console vault"
          className={panel + ' grid gap-3'}
          onSubmit={async (event) => {
            const data = new FormData(event.currentTarget);
            const vaultId = readText(data, 'vault');
            if (!linkable.some(({ id }) => id === vaultId))
              throw new FieldError('vault', 'Choose a Console vault.');
            const name = readText(data, 'name');
            const problem = vaultNameProblem(name, 'linked');
            if (problem) throw new FieldError('name', problem);
            const shared = chosenProjects(data);
            await change(
              {
                path: '/anthropic/vaults/link',
                method: 'POST',
                body: { provider_id: provider.id, vault_id: vaultId, name, projects: shared },
              },
              `Linked ${name}.`,
            );
          }}
        >
          <h2 className="font-semibold">Link a Console vault</h2>
          <Field label="Console vault">
            <select
              name="vault"
              className={selectClasses + ' sm:w-80'}
              value={linkChoice}
              onChange={(event) => setLinkChoice(event.target.value)}
            >
              <option value="">Choose a vault</option>
              {linkable.map((vault) => (
                <option key={vault.id} value={vault.id}>
                  {vault.display_name} ({vault.credential_count}{' '}
                  {vault.credential_count === 1 ? 'credential' : 'credentials'})
                </option>
              ))}
            </select>
          </Field>
          {linkTarget && (
            <div className="grid gap-1 text-sm">
              <p className="font-medium">Credentials in {linkTarget.display_name}</p>
              {linkTarget.credentials.length ? (
                <ul className="grid gap-0.5 text-fg-muted">
                  {linkTarget.credentials.map((credential) => (
                    <li key={credential.id} className="break-all">
                      {describeCredential(credential)}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-fg-muted">None yet.</p>
              )}
            </div>
          )}
          <Field label="Name runbooks use">
            <Input name="name" autoComplete="off" className="font-mono sm:w-80" />
          </Field>
          <p className="text-xs text-fg-muted">
            Lowercase letters, digits and -. It can’t be default or a name the projects already use.
          </p>
          <ProjectChoices projects={projects} legend="Projects that may use it" />
          <div className="flex gap-2">
            <Button type="submit" disabled={locked}>
              Link vault
            </Button>
            <Button type="button" variant="secondary" onClick={() => open(undefined)}>
              Cancel
            </Button>
          </div>
        </RunnerForm>
      )}
      {confirm && (
        <div
          className={panel + ' grid justify-items-start gap-2'}
          role="group"
          aria-label={`Confirm ${confirm.kind}`}
        >
          <p className="text-sm">
            {confirm.kind === 'archive'
              ? `Archive ${confirm.vault.name}? It is archived at Anthropic too, and runbooks that list it fail until they choose another vault.`
              : `Unlink ${confirm.vault.name}? Runbooks that list it fail until they choose another vault. Nothing in the Claude Console changes.`}
          </p>
          <div className="flex gap-2">
            <Button
              variant="destructive"
              disabled={locked}
              onClick={() =>
                void change(
                  { path: vaultPath(confirm.vault), method: 'DELETE' },
                  confirm.kind === 'archive'
                    ? `Archived ${confirm.vault.name}.`
                    : `Unlinked ${confirm.vault.name}.`,
                )
              }
            >
              Confirm {confirm.kind}
            </Button>
            <Button variant="secondary" onClick={() => open(undefined)}>
              Cancel
            </Button>
          </div>
        </div>
      )}
      {message && (
        <p role="status" className="text-sm">
          {message}
        </p>
      )}
      <Problem>{error}</Problem>
    </div>
  );
}
