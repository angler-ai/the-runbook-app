mock_provider "google" {
  mock_data "google_container_cluster" {
    defaults = {
      endpoint              = "127.0.0.1"
      master_version        = "1.34.1"
      master_auth           = [{ cluster_ca_certificate = "Y2E=" }]
      enable_autopilot      = true
      datapath_provider     = "ADVANCED_DATAPATH"
      secret_manager_config = [{ enabled = true }]
    }
  }
}
mock_provider "google-beta" {}
mock_provider "kubernetes" {
  mock_data "kubernetes_resources" {
    defaults = { objects = [{ metadata = { name = "gvisor" } }] }
  }
}
mock_provider "random" {}
mock_provider "external" {}

override_resource {
  target = google_sql_database_instance.postgres
  values = { private_ip_address = "10.42.0.2" }
}

override_resource {
  target = google_service_account.runner["vault"]
  values = {
    name  = "projects/runbook-test-project/serviceAccounts/vault-fixture@runbook-test-project.iam.gserviceaccount.com"
    email = "vault-fixture@runbook-test-project.iam.gserviceaccount.com"
  }
}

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

run "mock_vault_dependencies" {
  # Populate computed fields used by the vault's egress rule and IAM grant.
  command = apply

  plan_options {
    target = [google_sql_database_instance.postgres, google_service_account.runner["vault"]]
  }

  variables {
    create_cluster = false
  }
}

run "google_cloud_creates_gsa_with_claude_user" {
  command = plan

  plan_options {
    target = [kubernetes_manifest.runner, kubernetes_deployment.runbook, kubernetes_pod_disruption_budget_v1.runner]
  }
  variables {
    runner_google_api_dns           = "pods"
    runner_database_bootstrap_ready = true
    runner_install = {
      id          = "ri_fixture"
      org_id      = "org_fixture"
      group_id    = "rg_fixture"
      runner_id   = "rn_fixture"
      role_prefix = "fixture"
    }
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
      kubernetes_priority_class_v1.control_plane[0].value == 10000 &&
      !kubernetes_priority_class_v1.control_plane[0].global_default &&
      kubernetes_priority_class_v1.control_plane[0].preemption_policy == "Never" &&
      kubernetes_priority_class_v1.sandbox[0].value == 0 &&
      kubernetes_priority_class_v1.sandbox[0].preemption_policy == "PreemptLowerPriority" &&
      [for e in kubernetes_manifest.runner["sandbox-ctl"].manifest.spec.template.spec.containers[0].env : e.value if e.name == "RUNNER_SANDBOX_PRIORITY_CLASS"] == ["runbook-sandbox"] &&
      # Appended after the 0.3.1 entries; the drain grace follows it.
      [for e in slice(kubernetes_manifest.runner["sandbox-ctl"].manifest.spec.template.spec.containers[0].env, length(kubernetes_manifest.runner["sandbox-ctl"].manifest.spec.template.spec.containers[0].env) - 2, length(kubernetes_manifest.runner["sandbox-ctl"].manifest.spec.template.spec.containers[0].env)) : e.name] == ["RUNNER_SANDBOX_PRIORITY_CLASS", "RUNNER_DRAIN_GRACE_SECONDS"] &&
      contains(local.sandbox_admission_checks, "(has(object.spec.priorityClassName) && object.spec.priorityClassName == 'runbook-sandbox') || (request.operation == 'UPDATE' && !has(object.spec.priorityClassName) && !has(oldObject.spec.priorityClassName))") &&
      kubernetes_deployment.runbook.spec[0].template[0].spec[0].priority_class_name == "runbook-control-10000-never" &&
      alltrue([for pod in kubernetes_manifest.runner : pod.manifest.spec.template.spec.priorityClassName == "runbook-control-10000-never"]) &&
      toset(keys(kubernetes_pod_disruption_budget_v1.runner)) == toset(["anthropic", "anthropic-sandbox"])
    )
    error_message = "Prioritize all control plane Deployments and budget disruptions on replicated runners only."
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
      # The coordinator and worker keep separate identities and process secrets.
      toset(keys(google_service_account.runner_anthropic)) == toset(["anthropic", "anthropic-sandbox"]) &&
      toset([for role in ["anthropic", "anthropic-sandbox"] : google_secret_manager_secret_iam_member.runner[role].secret_id]) ==
      toset(["projects/123456789/secrets/anthropic", "projects/123456789/secrets/anthropic-sandbox"])
    )
    error_message = "Phase 2 IAM must give the coordinator and the self-hosted worker their own Claude identity, each bound to its own KSA."
  }

  assert {
    condition = (
      toset(keys(google_project_iam_member.runner_anthropic)) == toset(["anthropic", "anthropic-sandbox", "vault"]) &&
      google_project_iam_member.runner_anthropic["vault"].project == "claude-test-project" &&
      google_project_iam_member.runner_anthropic["vault"].role == "roles/claude.user" &&
      google_project_iam_member.runner_anthropic["vault"].member == "serviceAccount:vault-fixture@runbook-test-project.iam.gserviceaccount.com"
    )
    error_message = "Only the coordinator, self-hosted worker, and vault should get Claude user access."
  }

  assert {
    condition = toset([
      for alias in kubernetes_manifest.runner["vault"].manifest.spec.template.spec.hostAliases : alias.ip
      if contains(alias.hostnames, "claude.googleapis.com")
    ]) == toset(["199.36.153.8", "199.36.153.9", "199.36.153.10", "199.36.153.11"])
    error_message = "In pods DNS mode the vault must resolve Claude to the private VIP."
  }

  assert {
    condition = anytrue([
      for rule in kubernetes_network_policy_v1.runner["vault"].spec[0].egress :
      anytrue([for peer in rule.to : try(peer.ip_block[0].cidr == "199.36.153.8/30", false)]) &&
      anytrue([for port in rule.ports : port.protocol == "TCP" && port.port == "443"])
    ])
    error_message = "The vault must be able to reach the Claude private VIP on TCP 443."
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
      toset(keys(google_project_iam_member.runner_anthropic)) == toset(["anthropic", "vault"])
    )
    error_message = "google-cloud must plan private VIP DNS and Claude access for the coordinator and vault without an FQDNNetworkPolicy."
  }
}

run "claude_api_has_no_gsa" {
  command = plan

  plan_options {
    target = [kubernetes_manifest.runner_anthropic_egress, google_service_account.runner_anthropic, google_project_iam_member.runner_anthropic, google_service_account_iam_member.runner_anthropic_workload_identity]
  }
  variables {
    enable_fqdn_network_policy = true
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
  assert {
    condition = (
      toset(kubernetes_manifest.runner_anthropic_egress[0].manifest.spec.podSelector.matchExpressions[0].values) ==
      toset(["anthropic", "vault"]) &&
      kubernetes_manifest.runner_anthropic_egress[0].manifest.spec.egress[0].matches[0].name == "api.anthropic.com" &&
      kubernetes_manifest.runner_anthropic_egress[0].manifest.spec.egress[0].ports[0].protocol == "TCP" &&
      kubernetes_manifest.runner_anthropic_egress[0].manifest.spec.egress[0].ports[0].port == 443
    )
    error_message = "Claude API must allow HTTPS to api.anthropic.com from the coordinator and vault."
  }
}

run "dedicated_cluster_preemption" {
  command = plan
  plan_options {
    target = [kubernetes_priority_class_v1.control_plane]
  }
  variables {
    control_plane_preemption_policy = "PreemptLowerPriority"
  }
  assert {
    condition     = kubernetes_priority_class_v1.control_plane[0].preemption_policy == "PreemptLowerPriority"
    error_message = "Dedicated clusters can explicitly enable preemption."
  }
}

run "core_only_default_priority" {
  command = plan
  variables {
    create_cluster         = false
    runner_enabled         = false
    runner_secret_versions = {}
  }
  assert {
    condition = (
      length(kubernetes_priority_class_v1.control_plane) == 1 &&
      length(kubernetes_priority_class_v1.sandbox) == 0 &&
      contains(local.sandbox_admission_checks, "!has(object.spec.priorityClassName)")
    )
    error_message = "Core-only installs must plan without a sandbox class."
  }
}

run "priority_disabled" {
  command = plan
  variables {
    create_cluster         = false
    control_plane_priority = 0
  }
  assert {
    condition = (
      length(kubernetes_priority_class_v1.control_plane) == 0 &&
      length(kubernetes_priority_class_v1.sandbox) == 0 &&
      length(local.sandbox_ctl_appended_env) == 0 &&
      contains(local.sandbox_admission_checks, "!has(object.spec.priorityClassName)")
    )
    error_message = "Opting out must remove both classes and their references."
  }
}

run "existing_sandbox_class" {
  command = plan
  variables {
    create_cluster         = false
    control_plane_priority = 0
    sandbox_priority_class = "shared.sandbox"
  }
  assert {
    condition = (
      length(kubernetes_priority_class_v1.sandbox) == 0 &&
      local.sandbox_ctl_appended_env[0].value == "shared.sandbox" &&
      contains(local.sandbox_admission_checks, "(has(object.spec.priorityClassName) && object.spec.priorityClassName == 'shared.sandbox') || (request.operation == 'UPDATE' && !has(object.spec.priorityClassName) && !has(oldObject.spec.priorityClassName))")
    )
    error_message = "The controller and admission must pin the same operator-managed class."
  }
}
