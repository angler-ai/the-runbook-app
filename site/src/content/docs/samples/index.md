---
title: Samples
description: Complete runbooks you can copy, each checked in CI.
sidebar:
  order: 0
---

Complete runbooks you can copy and adapt. Each page is generated from the
YAML in `scripts/dev/review-runbooks/`. CI checks every one with
`runbook spec validate`.

Try the [Slack agent sample](/samples/slack-agent/) to answer questions
in a thread. Follow the [setup guide](/agents/slack/) to connect the app,
create two read-only agents and publish.

Validating offline checks the whole runbook except references to your
server's directory: teams, people, skills and other runbooks. Those resolve
when you publish to a project that has them, and the publish fails with
`spec.unresolved_team` (or `_user`, `_skill`, `spec.call_unresolved`) if one
is missing.
