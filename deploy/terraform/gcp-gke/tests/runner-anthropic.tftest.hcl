mock_provider "google" {}
mock_provider "google-beta" {}
mock_provider "kubernetes" {}
mock_provider "random" {}
mock_provider "external" {}

variables {
  project_id             = "runbook-test-project"
  region                 = "us-central1"
  network                = "projects/runbook-test-project/global/networks/fixture"
  subnetwork             = "projects/runbook-test-project/regions/us-central1/subnetworks/fixture"
  app_domain             = "runbook.example"
  image                  = "example.com/runbook@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  runner_image           = "ghcr.io/angler-ai/runbook-runner@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
  runner_sandbox_image   = "ghcr.io/angler-ai/runbook-sandbox@sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
  cloud_sql_private_cidr = "10.42.0.0/24"
  runner_enabled         = true
  create_cluster         = true
  database_auth          = "iam"
  runner_secret_versions = {
    api         = "projects/123456789/secrets/api/versions/1"
    vault       = "projects/123456789/secrets/vault/versions/1"
    gateway     = "projects/123456789/secrets/gateway/versions/1"
    worker      = "projects/123456789/secrets/worker/versions/1"
    sandbox-ctl = "projects/123456789/secrets/sandbox-ctl/versions/1"
  }
}
run "disabled_by_default_plans_nothing_new" {
  command = plan

  plan_options {
    target = [google_service_account.runner_anthropic, google_project_iam_member.runner_anthropic, google_service_account_iam_member.runner_anthropic_workload_identity]
  }

  assert {
    condition = (
      length(local.runner_anthropic_roles) == 0 &&
      length(google_service_account.runner_anthropic) == 0 &&
      length(google_project_iam_member.runner_anthropic) == 0
    )
    error_message = "Anthropic resources must be absent by default."
  }
}

run "enabled_requires_seven_secrets" {
  command = plan

  plan_options {
    target = [google_secret_manager_secret_iam_member.runner_vault_access]
  }
  variables {
    runner_anthropic = {
      enabled     = true
      platform    = "claude-api"
      self_hosted = false
      runner_id   = "anthropic-fixture"
      group_id    = "anthropic-group"
    }
  }
  expect_failures = [var.runner_secret_versions]
}

run "google_cloud_requires_workspace_id" {
  command = plan
  plan_options {
    target = [google_project_iam_member.runner_anthropic]
  }
  variables {
    runner_anthropic = {
      enabled     = true
      platform    = "google-cloud"
      project     = "claude-test-project"
      self_hosted = false
      runner_id   = "anthropic-fixture"
      group_id    = "anthropic-group"
    }
    runner_secret_versions = {
      api               = "projects/123456789/secrets/api/versions/1"
      vault             = "projects/123456789/secrets/vault/versions/1"
      gateway           = "projects/123456789/secrets/gateway/versions/1"
      worker            = "projects/123456789/secrets/worker/versions/1"
      sandbox-ctl       = "projects/123456789/secrets/sandbox-ctl/versions/1"
      anthropic         = "projects/123456789/secrets/anthropic/versions/1"
      anthropic-sandbox = "projects/123456789/secrets/anthropic-sandbox/versions/1"
    }
  }
  expect_failures = [var.runner_anthropic]
}

run "google_cloud_creates_gsa_with_claude_user" {
  command = plan
  plan_options {
    target = [google_project_iam_member.runner_anthropic, google_service_account_iam_member.runner_anthropic_workload_identity, google_secret_manager_secret_iam_member.runner]
  }
  variables {
    runner_anthropic = {
      enabled      = true
      platform     = "google-cloud"
      project      = "claude-test-project"
      workspace_id = "workspace-fixture"
      self_hosted  = true
      runner_id    = "anthropic-fixture"
      group_id     = "anthropic-group"
    }
    runner_secret_versions = {
      api               = "projects/123456789/secrets/api/versions/1"
      vault             = "projects/123456789/secrets/vault/versions/1"
      gateway           = "projects/123456789/secrets/gateway/versions/1"
      worker            = "projects/123456789/secrets/worker/versions/1"
      sandbox-ctl       = "projects/123456789/secrets/sandbox-ctl/versions/1"
      anthropic         = "projects/123456789/secrets/anthropic/versions/1"
      anthropic-sandbox = "projects/123456789/secrets/anthropic-sandbox/versions/1"
    }
  }

  assert {
    condition = (
      google_service_account.runner_anthropic["anthropic"].account_id == "runbook-anthropic" &&
      google_service_account.runner_anthropic["anthropic-sandbox"].account_id == "runbook-anthropic-sandbox" &&
      alltrue([for role in ["anthropic", "anthropic-sandbox"] :
        google_project_iam_member.runner_anthropic[role].role == "roles/claude.user" &&
        google_project_iam_member.runner_anthropic[role].project == "claude-test-project" &&
        google_service_account_iam_member.runner_anthropic_workload_identity[role].member ==
        "serviceAccount:runbook-test-project.svc.id.goog[runbook-runner/${role}]"
      ]) &&
      # Each process's secret is granted to that process's own identity (emails are unknown at plan).
      toset(keys(google_service_account.runner_anthropic)) == toset(["anthropic", "anthropic-sandbox"]) &&
      toset([for role in ["anthropic", "anthropic-sandbox"] : google_secret_manager_secret_iam_member.runner[role].secret_id]) ==
      toset(["projects/123456789/secrets/anthropic", "projects/123456789/secrets/anthropic-sandbox"])
    )
    error_message = "Phase 2 IAM must give the coordinator and the self-hosted worker their own Claude identity, each bound to its own KSA."
  }
}

run "google_cloud_defaults_to_private_vip_without_fqdn_policy" {
  command = plan
  plan_options {
    target = [kubernetes_manifest.runner_anthropic_egress, google_project_iam_member.runner_anthropic, google_dns_record_set.runner_claude_googleapis]
  }
  variables {
    runner_anthropic = {
      enabled      = true
      platform     = "google-cloud"
      project      = "claude-test-project"
      workspace_id = "workspace-fixture"
      self_hosted  = false
      runner_id    = "anthropic-fixture"
      group_id     = "anthropic-group"
    }
    runner_secret_versions = {
      api               = "projects/123456789/secrets/api/versions/1"
      vault             = "projects/123456789/secrets/vault/versions/1"
      gateway           = "projects/123456789/secrets/gateway/versions/1"
      worker            = "projects/123456789/secrets/worker/versions/1"
      sandbox-ctl       = "projects/123456789/secrets/sandbox-ctl/versions/1"
      anthropic         = "projects/123456789/secrets/anthropic/versions/1"
      anthropic-sandbox = "projects/123456789/secrets/anthropic-sandbox/versions/1"
    }
  }

  assert {
    condition = (
      length(kubernetes_manifest.runner_anthropic_egress) == 0 &&
      google_dns_record_set.runner_claude_googleapis[0].name == "claude.googleapis.com." &&
      toset(google_dns_record_set.runner_claude_googleapis[0].rrdatas) == toset(["199.36.153.8", "199.36.153.9", "199.36.153.10", "199.36.153.11"]) &&
      toset(keys(google_project_iam_member.runner_anthropic)) == toset(["anthropic"])
    )
    error_message = "google-cloud must plan private VIP DNS and the coordinator identity without an FQDNNetworkPolicy."
  }
}

run "claude_api_has_no_gsa" {
  command = plan

  plan_options {
    target = [google_service_account.runner_anthropic, google_project_iam_member.runner_anthropic, google_service_account_iam_member.runner_anthropic_workload_identity]
  }
  variables {
    runner_anthropic = {
      enabled     = true
      platform    = "claude-api"
      self_hosted = false
      runner_id   = "anthropic-fixture"
      group_id    = "anthropic-group"
    }
    runner_secret_versions = {
      api               = "projects/123456789/secrets/api/versions/1"
      vault             = "projects/123456789/secrets/vault/versions/1"
      gateway           = "projects/123456789/secrets/gateway/versions/1"
      worker            = "projects/123456789/secrets/worker/versions/1"
      sandbox-ctl       = "projects/123456789/secrets/sandbox-ctl/versions/1"
      anthropic         = "projects/123456789/secrets/anthropic/versions/1"
      anthropic-sandbox = "projects/123456789/secrets/anthropic-sandbox/versions/1"
    }
  }

  assert {
    condition = (
      length(google_service_account.runner_anthropic) == 0 &&
      length(google_project_iam_member.runner_anthropic) == 0 &&
      length(google_service_account_iam_member.runner_anthropic_workload_identity) == 0 &&
      local.runner_anthropic_roles == toset(["anthropic"])
    )
    error_message = "Claude API must have no Anthropic GSA and keep self-hosted compute opt-in, while validating both process secrets."
  }
}
