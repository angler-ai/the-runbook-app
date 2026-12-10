---
title: Quick start with Docker
description: Install the server, PostgreSQL and both runners on one Linux Docker host.
sidebar:
  order: 1
  badge: Docker/Kubernetes
---

On a dedicated Linux amd64 host, one command starts the server, two private
PostgreSQL databases, the Runbook Runner and the Anthropic Runner. The installer
creates the first owner and enrolls both runners in the default project.

## Install on one server

Use rootful Docker with a confined seccomp profile, Compose 2.30 or later,
iproute2, and at least 15 GiB free. Run as a non-root user with access to the
local Docker socket. Only the sandbox controller mounts that socket. Runbook
chooses two private IPv4 subnets that do not overlap host routes or existing
Docker networks. The installation keeps those subnets on restart.

Point your public DNS name at the host and allow inbound TCP 80 and 443. Caddy
obtains and renews the certificate. Public mode needs Docker Engine 25 or later.

```sh
curl -fsSL https://github.com/angler-ai/the-runbook-app/releases/download/v0.3.0/install.sh |
  sh -s -- --all --domain runbook.example.com
```

The installer asks for the first owner's email. For automation, add
`--owner-email you@example.com --non-interactive`. With the release CLI already
installed, use `runbook server up` with the same arguments.

Omit `--domain` for `http://localhost:8080`. Pass `--port PORT` to choose a
different loopback port from 1024 to 65535 at install time. Use that port on
both sides of the SSH forwarding rule below. Loopback mode requires Docker Engine
28 or later. For a remote server, forward the port before opening the link.

```sh
ssh -N -L 8080:127.0.0.1:8080 user@host
```

After the runners are ready, open the one-time sign-in link and select **Sign in**.
A link lasts 15 minutes. Run `runbook server signin-link` on the host to issue a
replacement. SMTP is optional for this first sign-in. [Sign-in and MFA](/operating/sign-in/)

Use [the sample native function](https://github.com/angler-ai/the-runbook-app/blob/main/deploy/smoke/single-server-function.yaml)
to check the native sandbox without a model provider. In the default project's
settings, enable functions for the native runner group. Then save the sample as a
draft, review and publish it, and start a run.

The Anthropic Runner initially reports that it needs Claude API setup.
Compare the vault fingerprint printed by the installer with the fingerprint
in the runner settings before adding the API key. [Claude API setup](/runner/anthropic/#set-up-the-claude-api-platform)

Use `runbook server doctor` to check host prerequisites and
`runbook server status` to inspect the installed release. Use the same
`--data-dir` with lifecycle commands if you install outside the default data
directory. [Updates and restore](/operating/upgrades/)

Runbook records the subnets it uses. If a new host or VPN route overlaps a
recorded subnet, run `runbook server uninstall` without `--purge`, then run
`runbook server up` to select a new set of subnets with the same data.

## Build and configure Compose yourself

The manual Compose files support a checkout and separate database, SMTP and
runner settings.

## Before you start

You need a checkout of the repository (run every command from its root) and
Docker with Compose.

## 1. Fill in the settings

```sh
cp deploy/.env.example deploy/.env && chmod 600 deploy/.env
```

Set at least these in `deploy/.env`:

| Variable | How to make it |
| --- | --- |
| `POSTGRES_PASSWORD` | `openssl rand -hex 24` |
| `RUNBOOK_DB_PASSWORD` | `openssl rand -hex 24` |
| `RUNBOOK_WEBHOOK_SECRET_KEY` | `openssl rand -base64 32`; keep it, it seals webhook secrets at rest |
| `RUNBOOK_AUTH_SECRET` | `openssl rand -hex 32`, for sign-in |
| `RUNBOOK_SMTP_URL`, `RUNBOOK_SMTP_FROM` | your mail server, for sign-in codes |

Every other setting is in [Environment variables](/reference/environment/).

## 2. Start the stack

```sh
dc() { docker compose -f deploy/docker-compose.yml --env-file deploy/.env "$@"; }
dc up -d --build --wait
```

`--wait` returns once the server and PostgreSQL report healthy. The server
applies its migrations before it listens.

## 3. Create the first owner

```sh
dc exec server runbook-server bootstrap --owner-email you@example.test --owner-name "Your Name"
dc exec server runbook-server doctor
curl -s http://127.0.0.1:8080/v1/meta
```

`bootstrap --owner-email` creates the organization, the owner with that
verified address and the `default` project, and prints their IDs as one JSON
line. The owner then signs in at `http://127.0.0.1:8080` with a code sent to
that address. It prints no secret unless you add `--with-token`, which also
prints an owner personal access token and a project service token, once.

Without sign-in configured, plain `bootstrap` is the headless path: it always
prints both tokens. A second `bootstrap` fails with
`bootstrap.already_initialized`.

`doctor` checks the database connection, schema version and blob tables.

## 4. Use the CLI

The CLI is in the same image:

```sh
read -rs RUNBOOK_TOKEN && export RUNBOOK_TOKEN   # paste a personal access token
dc exec -e RUNBOOK_TOKEN -e RUNBOOK_HOST=http://127.0.0.1:8080 server runbook whoami
```

To run it on your machine instead, [install the CLI](/getting-started/cli/)
and sign in:

```sh
runbook login http://127.0.0.1:8080
```

## Next

- [Your first runbook](/getting-started/first-runbook/)
- [Running on other container platforms](https://github.com/angler-ai/the-runbook-app/blob/main/deploy/platforms.md):
  Cloud Run, Fly.io, Render, Kubernetes or a VM.
- An external PostgreSQL 14+ database: use
  `deploy/docker-compose.external-db.yml` with `DATABASE_URL`.
