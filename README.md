# The Runbook

**Runbooks that AI agents and people run together.** Write a procedure once
as a short YAML file. Agents do their steps, people approve and take over
where judgment matters, and every run leaves a readable record of who did
what, with logs, outputs and evidence.

**[Try the demo](https://demo.therunbook.app)** (no sign-in) ·
[Docs](https://docs.therunbook.app) ·
[Run it with Docker](https://docs.therunbook.app/getting-started/docker/)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/assistant-dark.png">
  <img alt="The Runbook home page. The assistant explains that a production release needs a decision and shows its approval card." src="docs/images/assistant-light.png">
</picture>

Open source and self-hosted with Docker and PostgreSQL. Built by [Angler AI](https://getangler.ai).

| A runbook | A finished run |
| --- | --- |
| <picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/runbook-dark.png"><img alt="A runbook graph. An agent checks a canary, a person approves, then a check verifies the endpoint." src="docs/images/runbook-light.png"></picture> | <picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/run-dark.png"><img alt="A finished run that reads like a report, with each step's result and the agent that did it." src="docs/images/run-light.png"></picture> |

The screenshots come from the demo and show sample data.

---

## What it looks like

### Post-deploy checks, done by an agent

Every field except the IDs is optional. Titles come from the IDs, and every step defaults to whoever is available, a person or an agent.

```yaml
metadata: { id: post-deploy-checks }
spec:
  defaults: { actor: agent }
  inputs:
    service: { type: string, required: true }
  steps:
    - id: check_health
      instructions: Call /healthz on ${{ inputs.service }} three times; pass on 200 within 500 ms.
    - id: compare_error_rate
      instructions: Compare the 5xx rate with the hour before the deploy.
    - id: summarize
```

Start it from CI after a deploy:

```sh
runbook run start post-deploy-checks --project prod --input service=api
```

Connect an agent through the CLI or MCP, or target a project agent on your
own runner. It claims each step, reports its result and attaches evidence.
The run page reads like a document and exports as Markdown, JSON, JUnit or PDF.

### A step that runs a real command

```sh
runbook step exec sr_01H… -- ./scripts/smoke-test.sh --env prod
```

The CLI holds the step's lease while the command runs, streams its output into the step's log with secrets redacted, and reports success or failure from the exit code.

### People and agents in one flow

```yaml
- id: canary
  parallel:
    - { id: canary_us, check: true, instructions: Watch us-east at 5% for 15 minutes. }
    - { id: canary_eu, check: true, instructions: Watch eu-west at 5% for 15 minutes. }
- id: go_no_go
  approval:
    prompt: Ship ${{ inputs.version }} to every region?
    options: [ship, hold]
    approves: [ship]
    approvers: { teams: [oncall] }
- id: rollout
  foreach:
    items: "${{ inputs.regions }}"
    as: region
    concurrency: 1
    max_items: 10
    steps:
      - id: deploy
        if: "${{ steps.go_no_go.outputs.decision == 'ship' }}"
        destructive: true
        instructions: Roll out to ${{ region }}.
```

Agents do the canaries in parallel. The rollout runs one region at a time
if a person on call chooses `ship`.

## Capabilities

- **Runbook language.** Steps, checks and approvals, parallel work, loops,
  retries, handoffs and waits for signals. Schedules and webhooks start runs.
  Keep YAML in Git or edit it in the visual builder.
- **People and agents.** Assign steps, take over an agent's work, or approve from
  the web app or Slack. Leases keep crashed agents from holding work forever.
  The CLI, MCP and REST API let agents and scripts work steps, attach evidence
  and turn what they learn into runbook memory for human review.
- **In-app assistant.** Ask why a run failed or have it draft a change. It has
  the same access as the person asking, and every change waits for them to
  confirm. It is off until an administrator turns it on, and needs the runner.
- **Optional runner.** Set up model providers, MCP servers, credentials, policy
  and budgets at the organization level. Configure agents in each project and
  target them from steps. The runner starts a sandbox when an agent needs to
  run code. A person must approve destructive runner steps. Routine approvals
  can opt in to a read-only agent decision.
- **Security.** Passkeys, authenticator apps and backup codes, with organization
  MFA policy and fresh checks for sensitive actions. Tokens are scoped and
  activity is audited. Runner credentials are sealed from the browser or CLI
  to the registered vault identity, encrypted at rest and released to the
  gateway for a live lease and a bound destination. The gateway applies
  credentials outside the sandbox.

## Ways to run an agent step

A step can run on Runbook's own runner, on the Anthropic Runner (Claude
Managed Agents, on Anthropic's platform or on Google Cloud, with Anthropic's
sandbox or a self-hosted one), or outside any runner. Every runner uses the
same runbook tools, approvals, budgets and audit.

| | Runbook runner | Anthropic agents, Anthropic sandbox | Anthropic agents, self-hosted (Runbook) sandbox | Claude on Google Cloud, Anthropic sandbox | Claude on Google Cloud, self-hosted (Runbook) sandbox | Other (steps run outside runners) |
| --- | --- | --- | --- | --- | --- | --- |
| Who runs the agent loop | Runbook's runner worker | Anthropic (Claude Managed Agents) | Anthropic (Claude Managed Agents) | Anthropic (Claude Managed Agents) | Anthropic (Claude Managed Agents) | Your own agent, a script or a person |
| Models | Claude (Claude API or Vertex AI), Gemini on Vertex AI, OpenAI-compatible | Claude | Claude | Claude | Claude | Any |
| Where commands and file edits run | Sandbox on your cluster, gVisor by default | Anthropic's cloud sandbox | Sandbox on your cluster, gVisor by default | Anthropic's cloud sandbox | Sandbox on your cluster, gVisor by default | Wherever your agent runs |
| Who bills the model | Your model provider | Anthropic | Anthropic | Google Cloud Marketplace | Google Cloud Marketplace | You |
| Session runtime charge | None | Billed by Anthropic | Billed by Anthropic | Billed through Google Cloud | Billed through Google Cloud | None |
| How Runbook signs in to the model | Provider key in Runbook's vault, or the cluster's Google identity for Vertex AI | Claude API key in Runbook's vault | Claude API key, plus an environment key from the Claude Console for each self-hosted environment | The cluster's Google identity (`roles/claude.user`), no key | The cluster's Google identity, no key | Not applicable |
| What you run | Runner services and sandboxes | The Anthropic coordinator | Coordinator, sandbox worker and sandboxes | The Anthropic coordinator | Coordinator, sandbox worker and sandboxes | Nothing from Runbook |
| Runbook tools (checklist, results, run context, memory) | Built in | Custom tools answered by Runbook | Custom tools answered by Runbook | Custom tools answered by Runbook | Custom tools answered by Runbook | CLI, MCP or REST API |
| MCP servers through Runbook's gateway | Yes | Yes, as custom tools | Yes, as custom tools | Yes, as custom tools | Yes, as custom tools | Your agent's own MCP setup |
| MCP servers and credentials in Anthropic's vault | No | Yes | Yes (MCP credentials only) | Yes | Yes (MCP credentials only) | No |
| Secrets (API keys, passwords) for code in the sandbox | Placeholder swapped in by Runbook's gateway | Anthropic vault environment variables | Placeholder swapped in by Runbook's gateway | Anthropic vault environment variables | Placeholder swapped in by Runbook's gateway | Your own |
| Network access from the sandbox | Through Runbook's egress gateway, limited to the agent's hosts | Limited to the agent's allowed hosts (unrestricted only if your policy allows) and the step's vault MCP server hosts; no package managers | Through Runbook's egress gateway, limited to the agent's hosts | Limited to the agent's allowed hosts (unrestricted only if your policy allows) and the step's vault MCP server hosts; no package managers | Through Runbook's egress gateway, limited to the agent's hosts | Your own |
| Custom sandbox image and setup script | Yes | No | Yes | No | Yes | Not applicable |
| Web search and fetch | No | Off unless your policy allows | Off unless your policy allows | Off unless your policy allows | Off unless your policy allows | Your agent's own |
| Agent approval decisions | Yes, opt-in for routine approvals | Yes, opt-in for routine approvals | Yes, opt-in for routine approvals | Yes, opt-in for routine approvals | Yes, opt-in for routine approvals | Through the CLI or MCP where the approval allows it |
| Destructive steps | A person approves first | A person approves first | A person approves first | A person approves first | A person approves first | A person approves first |
| Cost limits | Runbook budgets, checked on every model call | Runbook budgets plus a hard session budget per step | Runbook budgets plus a hard session budget per step | Runbook budgets plus a hard session budget per step | Runbook budgets plus a hard session budget per step | Not tracked by Runbook |
| Transcripts and audit in Runbook | Yes | Yes | Yes | Yes | Yes | Logs and evidence your agent reports |
| Session history kept outside Runbook | None | At Anthropic, deleted on your transcript retention schedule | At Anthropic, deleted on your transcript retention schedule | At Anthropic, deleted on your transcript retention schedule | At Anthropic, deleted on your transcript retention schedule | Wherever your agent keeps it |
| What leaves your infrastructure | Prompts and tool inputs and outputs, to your model provider | Prompts, tool inputs and outputs, and sandbox files, to Anthropic | Prompts and tool inputs and outputs, to Anthropic | Prompts, tool inputs and outputs, and sandbox files, to Anthropic through Google Cloud | Prompts and tool inputs and outputs, to Anthropic through Google Cloud | Whatever your agent sends |
| Setup | Install the runner | Claude API key from the Claude Console | Claude API key, then one environment key per self-hosted environment | Marketplace subscription, Claude workspace ID and `roles/claude.user` | Same as Google Cloud with Anthropic sandbox | None: use the CLI, MCP or API |

## Get started

| You want to | Read |
| --- | --- |
| Run it with Docker and PostgreSQL | [Docker quick start](https://docs.therunbook.app/getting-started/docker/) |
| Run it on Kubernetes or GKE with Cloud SQL | [Container platforms](deploy/platforms.md) and [GKE quick start](https://docs.therunbook.app/getting-started/gke/) |
| Write your first runbook | [First runbook](https://docs.therunbook.app/getting-started/first-runbook/) |
| Connect your agent or install the runner | [Agents](https://docs.therunbook.app/agents/) and [runner setup](https://docs.therunbook.app/runner/setup/) |
| Install the CLI or configure sign-in | [CLI quick start](https://docs.therunbook.app/getting-started/cli/) and [multi-factor sign-in](https://docs.therunbook.app/security/multi-factor/) |

## Upgrade to v0.8.2

Read the [v0.8.2 release notes](https://docs.therunbook.app/changelog/#082)
first. If you are upgrading from 0.3.2 or earlier, also read the
[v0.4.0 release notes](https://docs.therunbook.app/changelog/#040): a rollback
to 0.3.2 needs extra steps, and signing secrets for webhook triggers need
`RUNBOOK_WEBHOOK_SECRET_KEY` on the core.

1. Back up and update the core and sign-in service together. Use
   `deploy/update.sh` for Docker Compose. Check that `GET /v1/meta` reports the new release before
   updating the runner.
2. Update the runner right after the core, all of its processes together. Its migrations run
   first (the Compose `runner-migrate` service or the GKE migration job).
   On GKE, apply the updated Terraform module. If `create_cluster = true`
   and GKE FQDN network policy is already enabled (for example, via `gcloud`
   as shown in the v0.2.1 guide), set `enable_fqdn_network_policy = true`
   before planning, including when using `google-cloud`. GKE cannot disable
   the feature in place. Omitting the setting or setting it to `false`
   makes Terraform plan a cluster replacement, which `deletion_protection`
   blocks by default.

For GKE installs on v0.2.3 or earlier with a runner gateway, apply the
[one-time gateway patch](https://docs.therunbook.app/getting-started/gke/#upgrade-from-023-or-earlier)
before planning and applying the Terraform upgrade.

If you're upgrading from v0.2.0 or earlier on Compose with both runners,
use this release's Compose file and set `worker_url` to
`http://runner-worker:8094` on the native entry in `RUNNER_RUNNERS`.

If you're upgrading from 0.1.x, also complete the following v0.2.0 steps.

1. If you have Claude API providers, set each one's `workspace_id` to a
   dedicated Claude Console workspace (`wrkspc_...`) with
   `runbook runner provider update`: Runbook now refuses a provider without
   one, or one that names the Default Workspace.
2. If you used the built-in company MCP connection preset, add your server
   with `RUNNER_CONNECTION_PRESETS` (or Terraform's
   `runner_connection_presets`).

See the [v0.8.2 release notes](https://docs.therunbook.app/changelog/#082),
[v0.8.1 release notes](https://docs.therunbook.app/changelog/#081),
[v0.8.0 release notes](https://docs.therunbook.app/changelog/#080),
[v0.7.3 release notes](https://docs.therunbook.app/changelog/#073),
[v0.7.2 release notes](https://docs.therunbook.app/changelog/#072),
[v0.7.0 release notes](https://docs.therunbook.app/changelog/#070),
[v0.6.0 release notes](https://docs.therunbook.app/changelog/#060),
[v0.5.2 release notes](https://docs.therunbook.app/changelog/#052),
[v0.5.1 release notes](https://docs.therunbook.app/changelog/#051),
[v0.5.0 release notes](https://docs.therunbook.app/changelog/#050),
[v0.4.0 release notes](https://docs.therunbook.app/changelog/#040),
[v0.3.2 release notes](https://docs.therunbook.app/changelog/#032),
[v0.2.6 release notes](https://docs.therunbook.app/changelog/#026),
[v0.2.5 release notes](https://docs.therunbook.app/changelog/#025),
[v0.2.4 release notes](https://docs.therunbook.app/changelog/#024),
[v0.2.3 release notes](https://docs.therunbook.app/changelog/#023),
[v0.2.2 release notes](https://docs.therunbook.app/changelog/#022),
[v0.2.1 release notes](https://docs.therunbook.app/changelog/#021),
[v0.2.0 release notes](https://docs.therunbook.app/changelog/#020) and
[upgrade guide](https://docs.therunbook.app/operating/upgrades/) for platform-specific steps.

---

## Develop

The workspace is Rust: engine, API, server, CLI, MCP and the store backends. The web app is React and Vite in `web/`, and the sign-in service is TypeScript in `auth/`. To run the checks CI runs:

```sh
scripts/check.sh
```

To regenerate the API contract after changing shared types:

```sh
cargo run -p runbook-contract --bin export -- api/openapi.draft.json
```

## Contributing

Issues and pull requests are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) has the rules a change must follow, including the contributor license agreement a first pull request signs.

## License

The Runbook is owned by Angler AI, Inc. and licensed in two parts ([LICENSING.md](LICENSING.md)):

- **AGPL-3.0-only** ([LICENSE](LICENSE)): the server, web app, CLI, MCP server and sign-in service.
- **Apache-2.0**: the runbook language and expression crates, the API data types and OpenAPI contract, the JSON Schema, the Claude Code plugin and agent skill, and the examples, so you can build on them in anything.
