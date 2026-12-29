mock_provider "google" {
  mock_data "google_container_cluster" {
    defaults = {
      endpoint              = "192.0.2.1"
      master_auth           = [{ cluster_ca_certificate = "Y2E=" }]
      master_version        = "1.34.1"
      enable_autopilot      = true
      datapath_provider     = "ADVANCED_DATAPATH"
      secret_manager_config = [{ enabled = true }]
    }
  }
  mock_data "google_project" {
    defaults = { number = "123456789" }
  }
  mock_resource "google_service_account" {
    defaults = {
      name  = "projects/runbook-test-project/serviceAccounts/fixture@runbook-test-project.iam.gserviceaccount.com"
      email = "fixture@runbook-test-project.iam.gserviceaccount.com"
    }
  }
}
mock_provider "google-beta" {}
mock_provider "kubernetes" {
  mock_resource "kubernetes_manifest" {
    defaults = {
      object = { spec = { selector = { matchLabels = { "batch.kubernetes.io/controller-uid" = "fixture-uid" } } } }
    }
  }
  mock_data "kubernetes_resources" {
    defaults = { objects = [{ metadata = { name = "gvisor" } }] }
  }
}
mock_provider "random" {}
mock_provider "external" {
  mock_data "external" {
    defaults = { result = { status = "Complete", safe = "true" } }
  }
}

variables {
  project_id             = "runbook-test-project"
  name_prefix            = "test-"
  region                 = "us-central1"
  network                = "projects/runbook-test-project/global/networks/fixture"
  subnetwork             = "projects/runbook-test-project/regions/us-central1/subnetworks/fixture"
  app_domain             = "runbook.example"
  image                  = "example.com/runbook@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  cloud_sql_private_cidr = "10.42.0.0/24"
  database_auth          = "iam"
  # Allow Terraform 1.9 to tear down the mock runner database.
  sql_deletion_protection         = false
  runner_enabled                  = true
  runner_image                    = "example.com/runbook-runner@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
  runner_sandbox_image            = "example.com/runbook-sandbox@sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
  runner_database_bootstrap_ready = true
  runner_install                  = { id = "fixture", org_id = "fixture", group_id = "fixture", runner_id = "fixture", role_prefix = "fixture" }
  runner_secret_versions = {
    for role in ["api", "gateway", "worker", "sandbox-ctl", "vault"] :
    role => "projects/123456789/secrets/${role}/versions/1"
  }
}

run "both_rollouts_check_their_jobs" {
  command = plan
  plan_options {
    target = [terraform_data.core_migration, terraform_data.runner_migration]
  }
  assert {
    condition = (
      terraform_data.core_migration.triggers_replace.name == kubernetes_manifest.migration_job.manifest.metadata.name &&
      terraform_data.runner_migration[0].triggers_replace.name == kubernetes_manifest.runner_database_migration[0].manifest.metadata.name
    )
    error_message = "Each migration must check its own Job."
  }
}

run "new_formats_stay_off_by_default" {
  command = plan
  plan_options {
    target = [kubernetes_config_map.runbook_config]
  }
  assert {
    condition = length([
      for key in keys(kubernetes_config_map.runbook_config.data) : key if endswith(key, "_FORMATS")
    ]) == 0
    error_message = "New formats must stay off until an operator enables them."
  }
}

run "new_formats_reach_the_server" {
  command = plan
  plan_options {
    target = [kubernetes_config_map.runbook_config]
  }
  variables {
    enable_v06_formats = true
    enable_v07_formats = true
  }
  assert {
    condition = (
      kubernetes_config_map.runbook_config.data.RUNBOOK_ENABLE_V06_FORMATS == "1" &&
      kubernetes_config_map.runbook_config.data.RUNBOOK_ENABLE_V07_FORMATS == "1"
    )
    error_message = "Each switch must be passed to the server as 1."
  }
}

run "assistant_control_paths" {
  command = plan
  plan_options {
    target = [kubernetes_network_policy_v1.runner, kubernetes_manifest.runner]
  }
  assert {
    condition = (
      contains(local.runner_network_callers.gateway, "api") &&
      contains(local.runner_network_callers.gateway, "vault") &&
      contains(local.runner_network_callers.vault, "api") &&
      contains(local.runner_network_callers.api, "gateway") &&
      local.runner_services.api.peer == 8094 &&
      local.runner_services.gateway.peer == 8092 &&
      local.runner_services.vault.peer == 8091
    )
    error_message = "The assistant requires both sides of the API, vault and gateway control connections."
  }
  assert {
    condition = (
      local.runner_env.api.RUNNER_DECISION_GATEWAY_URL == local.runner_peer_urls.gateway &&
      local.runner_env.api.VAULT_URL == local.runner_peer_urls.vault &&
      local.runner_env.vault.GATEWAY_URL == local.runner_peer_urls.gateway &&
      local.runner_env.gateway.API_URL == local.runner_peer_urls.api
    )
    error_message = "Assistant peer URLs must use the private control services."
  }
}
