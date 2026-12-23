# Keep runbooks in Git

**Upgrade. Existing CI pushes start waiting for review after upgrading to v0.2.3.**
Approval is required by default for every organization, including existing ones.
Current published versions keep running. A successful job can mean that
Runbook accepted the folder for review. Open **Project Settings → Git status**
to review and publish it. An organization owner can turn **Publishing from Git
needs approval** off in **Organization Settings → Security** for immediate
publishing. Upgrade the CLI to see the submission status and review link.

## Organize your repository

Put each project's YAML files directly in one folder, such as `runbooks/app`.
The file's `metadata.id` identifies the runbook across renames. Use
`--project app` for one folder, or name each child folder for its project slug
and use `--each-project` on their parent. Create the projects in Runbook first.

## Submit and review changes

1. Merge changes on your protected branch. CI uses a project-scoped Editor
   service token with `runbooks:read` and `runbooks:publish` to run
   `runbook sync push runbooks/app --project app`. A PR check can use a read-only
   Viewer service token with `--dry-run` to validate without staging a review.
2. Follow the CLI review link or open **Project Settings → Git status**.
   Review the actions, diagnostics and diffs. A project Editor or Admin signed
   in to Runbook in a browser can approve the whole batch or reject it with a
   reason. Approval updates the published catalog and triggers together.
   Running executions keep their original versions.
3. After rejection, fix the YAML in Git and push a new commit. A later valid
   submission replaces any older pending review in the same project. If a
   policy, catalog, skill pin or variable declaration change makes the latest
   review stale, re-run CI with the same commit and folder. This also works
   after a stale approval has superseded the review. With approval **Off**,
   the re-run publishes directly.

A byte-identical folder can record a Git position without creating a review.
`--prune` includes archiving Git-managed runbooks omitted from the folder.
`runbook sync pull runbooks/app --project app` exports the published catalog.
CI can submit from any Git host. Outbound proposals currently use GitHub Actions.

On PostgreSQL, a function-bearing batch always needs review by a project function
publisher. You can stage the batch before a runner is attached. After resolving
the publication blockers, submit the same commit with
`runbook sync push <folder> --retry-batch <id>` to review the exact interpreter,
Environment and connection pins before approval.

## Mirror published runbooks to Git

An organization owner or admin can create a read-only Git sync token for
`runbook sync pull`. It can outlive the sign-in that created it.

```sh
runbook token create --kind git-sync --project app --name "Git mirror"
```

The default is 180 days. Set `--expires-in` for up to 365 days, or choose
**Never expires** in the app or `--never-expires` in the CLI to keep the
token valid until revoked. In `POST /v1/tokens`, send `"never_expires": true`
without a date. Omitting `expires_at_ms` or sending null alone keeps the default.

Before rolling back, replace any non-expiring Git sync token in CI with a
dated one. Older servers cannot validate non-expiring Git sync tokens.

## Propose a change from Runbook

- For a Git-managed runbook, open the editor, choose **Edit proposal draft**,
  make your changes and choose **Propose change**.
- For an app-only runbook, save the draft and choose **Add to repository**.
- Choose **Edit here instead** to detach a Git-managed runbook and publish
  locally. To send it back to Git, publish locally and choose **Propose this
  version**. A later approved import can re-adopt the same runbook.

CI picks up open proposals and creates or updates a pull request. The editor
and **Git status** show its link and whether a revision awaits delivery. Review
and merge in GitHub. The next push records the merge and submits the folder
under the organization policy. Keep Git host credentials in CI. A
target-bearing push establishes the repository, branch and folder for proposal
delivery. For older Git-managed runbooks, approve a target-bearing push to
establish the exact Git source before proposing an edit. Review any delivery
conflicts in Git status and resolve them against the current repository.

On PostgreSQL, the proposal API accepts dependency edits as an optional
`dependencies` array. Each item supplies the project-relative `path`, a
`base_digest` with the protected branch file's SHA-256 or `null` for an absent
file, and `content` with the exact bytes encoded as standard base64. The CLI
checks all baselines and commits the dependency edits and YAML together.
Library heads change only when an eligible Git sync batch is published.

## GitHub Actions workflow


Copy to `.github/workflows/runbooks.yml` for a repository with a protected `main` and one project `app` in `runbooks/app`. Set the repository variable `RUNBOOK_HOST` and project secrets `RUNBOOK_TOKEN_APP` (Editor, read and publish scopes) and optionally `RUNBOOK_CHECK_TOKEN_APP` (Viewer, read only). Set GitHub Actions to allow PR creation in the repository or organization. In GitHub, open **Settings → Branches** and add a protection rule for `main`. Enable **Require a pull request before merging**, require at least one approval, and require the `check` status if you use the validation job. Keep bypass access limited so ordinary changes go through review. GitHub may require a repository writer to approve workflow runs from PRs opened or updated with `GITHUB_TOKEN`. Approve the check run in GitHub before merging when required. [Repository workflow permissions](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/enabling-features-for-your-repository/managing-github-actions-settings-for-a-repository) · [Workflow runs from token-created PRs](https://docs.github.com/en/actions/concepts/security/github_token)

```yaml
name: Runbooks
on:
  push:
    branches: [main]
    paths: ['runbooks/app/**']
  pull_request:
    branches: [main]
    paths: ['runbooks/app/**']
  schedule:
    - cron: '17 * * * *'
  workflow_dispatch:
    inputs:
      operation:
        description: Run a push retry or deliver proposals
        type: choice
        options: [proposals, push]
        default: proposals
      retry_batch:
        description: Optional review batch ID for an explicit push retry
        type: string
        required: false

permissions:
  contents: read

env:
  RUNBOOK_HOST: ${{ vars.RUNBOOK_HOST }}
  RUNBOOK_VERSION: '0.2.3'

jobs:
  check:
    if: github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository
    runs-on: ubuntu-latest
    env:
      RUNBOOK_TOKEN: ${{ secrets.RUNBOOK_CHECK_TOKEN_APP }}
    steps:
      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0
        with:
          persist-credentials: false
      - name: Validate
        shell: bash
        run: |
          export RUNBOOK_INSTALL_DIR="$RUNNER_TEMP/runbook-bin"
          if [[ -z "$RUNBOOK_TOKEN" ]]; then
            echo 'Set RUNBOOK_CHECK_TOKEN_APP to enable validation'
            exit 1
          fi
          curl -fsSL "https://github.com/angler-ai/the-runbook-app/releases/download/v${RUNBOOK_VERSION}/install.sh" | sh
          "$RUNBOOK_INSTALL_DIR/runbook" sync push runbooks/app --project app --dry-run

  push:
    if: github.event_name == 'push' || (github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main' && inputs.operation == 'push')
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: read
    concurrency:
      group: runbook-push-main
      cancel-in-progress: false
    steps:
      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0
        with:
          ref: main
          fetch-depth: 0
          persist-credentials: false
      - name: Submit protected branch
        shell: bash
        env:
          GH_TOKEN: ${{ github.token }}
          RUNBOOK_TOKEN: ${{ secrets.RUNBOOK_TOKEN_APP }}
          RETRY_BATCH: ${{ inputs.retry_batch }}
        run: |
          retry=()
          if [[ -n "$RETRY_BATCH" ]]; then
            retry=(--retry-batch "$RETRY_BATCH")
          fi
          export RUNBOOK_INSTALL_DIR="$RUNNER_TEMP/runbook-bin"
          curl -fsSL "https://github.com/angler-ai/the-runbook-app/releases/download/v${RUNBOOK_VERSION}/install.sh" | sh
          "$RUNBOOK_INSTALL_DIR/runbook" sync push runbooks/app --project app \
            --branch main --commit "$(git rev-parse HEAD)" \
            --repository-key "github.com/$GITHUB_REPOSITORY" --reconcile-proposals "${retry[@]}"

  proposals:
    if: github.event_name == 'schedule' || (github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main' && inputs.operation == 'proposals')
    runs-on: ubuntu-latest
    permissions:
      contents: write
      pull-requests: write
    concurrency:
      group: runbook-proposals-main
      cancel-in-progress: false
    steps:
      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0
        with:
          ref: main
          fetch-depth: 0
          persist-credentials: false
      - name: Deliver proposals
        shell: bash
        env:
          GH_TOKEN: ${{ github.token }}
          RUNBOOK_TOKEN: ${{ secrets.RUNBOOK_TOKEN_APP }}
        run: |
          export RUNBOOK_INSTALL_DIR="$RUNNER_TEMP/runbook-bin"
          curl -fsSL "https://github.com/angler-ai/the-runbook-app/releases/download/v${RUNBOOK_VERSION}/install.sh" | sh
          "$RUNBOOK_INSTALL_DIR/runbook" sync proposals runbooks/app --project app \
            --branch main --repository-key "github.com/$GITHUB_REPOSITORY"
```

The example assumes the workflow is on the default branch and GitHub-hosted Linux provides Git and `gh`. Run **push** manually once to establish the target. Remove the optional check job if you will not set its read-only secret. Keep the write job on trusted events and keep fork validation outside any job with repository secrets. The adapter supplies Git authentication for its own invocations through a CI-local credential helper or ephemeral environment, independent of checkout credential persistence. Run **push** manually to reconcile after a missed or failed import. For multiple project folders, use `--each-project`, per-project token variables and adjust the path filters. The restricted PR check is advisory unless configured as required in GitHub. The proposal workflow never reviews or merges a PR. Run **push** again to replace a stale review at the current Git position, including after a stale approval. For an explicit retry, dispatch **push** with the optional `retry_batch` input.
