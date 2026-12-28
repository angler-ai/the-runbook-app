# Runner setup checklist

Use this order. Finish the Runbook Runner on one platform first, run a
first step, then add the Anthropic Runner on the same platform if asked.
Full detail: the [runner setup guide](https://docs.therunbook.app/runner/setup-guide/).

## Access first

- Use `runbook login --runner` to add `runner:read` and
  `runner:admin` to the CLI's default scopes. A person approves the
  sign-in as an organization owner or admin.
- Reads need `runner:read`. Writes below need `runner:admin` plus the
  project or org role. Without them the server returns
  `auth.scope_missing`.
- Writes the server marks sensitive return `auth.mfa_step_up` when the
  organization requires multi-factor sign-in and the check is not fresh:
  group project access (core `PUT .../runner/groups/{g}/projects`) and,
  through the runner, group, provider, and profile creates, updates, and
  deletes; policy updates; MCP server creates, updates, deletes, discovery,
  and pinning; credential metadata and secret changes, tests, revocation,
  and OAuth steps; agent creates, updates, deletes, and pauses; proposal
  approval; sandbox environments and registries; and Anthropic vault
  creates, links, renames, and deletes. If an agent credential can file the
  change as a proposal, give the proposal ID to a person for browser approval.

## Runbook Runner (agent steps)

1. Check the install: MCP `runner_status`, CLI `runbook runner status --json`.
2. List groups: MCP `list_runner_groups`, CLI `runbook runner group list --json`.
3. Set project access: MCP `set_runner_group_projects`, CLI
   `runbook runner group projects <group> --file <json> --json` (full
   `project_ids`) or `--all`. Give any proposal ID to a person to approve
   in the browser.
4. Read then set policy: MCP `get_runner_policy` / `update_runner_policy`,
   CLI `runbook runner policy get --json` /
   `runbook runner policy update --file <json> --json`. Keep the first
   step budget small with room for a working turn and a final answer.
5. Model credential metadata: MCP `create_runner_credential`, CLI
   `runbook runner credential create --file <json> --json`.
   Hand to a person: entering the value with
   `runbook runner credential set <id> <field>` or in the app. Never take
   the value in chat, tool arguments, files, or logs.
6. Provider and profile: MCP `create_runner_provider` /
   `create_runner_profile`, CLI `runbook runner provider create --file <json> --json`
   and `runbook runner profile create --file <json> --json`. Share the
   credential, provider, and profile with the project.
7. MCP servers if needed: MCP `create_runner_mcp_server`,
   `discover_runner_mcp_tools`, `pin_runner_mcp_snapshot`,
   `label_runner_mcp_tools`; CLI `runbook runner mcp-server create`,
   `discover`, `pin`, `label-tools` with the same arguments as
   `references/cli.md`.

## Hand to a person or an admin

- Person: the bootstrap token and runner registration
  (`runbook runner bootstrap`, then the Compose installer or the GKE
  register and join calls), the vault identity enrollment
  (`runbook runner vault-identity`), every secret value, creating an
  agent (a browser session; from an agent credential it is a proposal),
  any fresh MFA check, and approving proposals.
- Infrastructure admin: Docker seccomp and the Compose files, or
  Terraform, the Secret Manager process secrets, and the one-time Cloud
  SQL preparation on GKE. Use `runbook runner secrets plan` for key
  names and matching peers. For a new install, the admin runs
  `runbook runner secrets generate --out-dir <private-dir> --runner-id <id>`
  and replaces the placeholders before loading the files into Secret
  Manager. Supply the private wake URL with `--worker-url <id>=<url>`.
  Keep the generated values out of chat and logs.

## What an agent credential files as proposals

Through a person's CLI login, configuration writes follow the usual
multi-factor requirements. An agent credential files widening changes to
the catalog, credential metadata, and agents as proposals. If fresh MFA
blocks an eligible write, an agent credential can also file changes to
group project access, credential revocation, agent edits or pause/archive, environment and registry
configuration, and Anthropic vault configuration.

Give the proposal ID to a person to approve in the browser. A person completes
the fresh multi-factor check when prompted. A person also enters secret
values, issues bootstrap and join tokens, and sets vault identity.

## First agent and first step (agent steps)

1. Hand agent creation to a person (browser session), or file it with
   MCP `create_runner_agent` / CLI `runbook agents create --project <p> --file <json> --json`
   and give the proposal ID to a person. Set `limits.max_cost_usd`
   (for example `0.5`), `max_tokens`, and `timeout_s`.
2. Set its profiles if needed: MCP `set_runner_agent_profiles`, CLI
   `runbook runner agent-profiles <agent> --project <p> --file <json> --json`.
3. Run `runbook runner doctor --json` and route findings to the named owner.
4. Publish a small test runbook (`runbook push <file> --project <p> --draft`,
   then publish) and run one cheap step: short instruction, no MCP tools,
   no sandbox egress. Check the result, transcript, and cost.

## Anthropic Runner (after the first step works)

1. Hand to a person (org owner): `runbook runner join-token`. Single use,
   one hour. It needs `runner:admin` and may need a fresh MFA check.
2. Hand to a person: the join call with `kind: "anthropic"` and a new
   group ID. Save the `runner_id` and `claim_token` for the coordinator
   secret. On GKE an admin also adds the `anthropic` and
   `anthropic-sandbox` process secrets and the matching peer keys. Use
   `runbook runner secrets plan --anthropic` (add `--self-hosted` when
   deploying the sandbox worker). An admin can stage token pairs with
   `runbook runner secrets generate --anthropic --out-dir <private-dir>`
   and merge the new keys into the existing secrets.
3. Agent: limit the new group with `set_runner_group_projects` as above.
   Give any proposal ID to a person to approve in the browser.
4. Claude API only: credential metadata for the API key with MCP
   `create_runner_credential` (name the Anthropic group, share with no
   project). Hand to a person: `runbook runner credential set <id> key`.
   Then MCP `create_runner_provider` with type `anthropic-api`, that
   credential, and the dedicated `wrkspc_` workspace ID, then
   `create_runner_profile`. Claude on Google Cloud: provider type
   `anthropic-google-cloud`, `auth: "attached"`, project, workspace,
   `region: "global"`, no credential.
5. Hand to a person: creating the agent in the Anthropic group (browser
   session), with `max_cost_usd` set (a step without it fails with
   `max_cost_unset`), and pasting a self-hosted environment key if the
   environment uses one. The default cloud sandbox needs no key.
6. Agent: run `runbook runner doctor --json`, then run one cheap test
   step and check the transcript and cost.

## Agents for Slack questions

Follow the first-agent steps twice in the same project. Use a low-cost
profile for triage and quick answers, then a stronger one for research.
Only use read-only tools, hosts and credentials. Confirm that everyone in
the destination channel may see the returned data. Leave the Slack token
with the server. A project admin creates or approves the agents in the
browser and activates both. Use their names in the Slack runbook described
in `authoring.md`.
