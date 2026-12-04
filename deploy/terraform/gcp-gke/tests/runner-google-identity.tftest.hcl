mock_provider "google" {
  mock_resource "google_service_account" {
    defaults = {
      name  = "projects/runbook-test-project/serviceAccounts/vault-test@runbook-test-project.iam.gserviceaccount.com"
      email = "vault-test@runbook-test-project.iam.gserviceaccount.com"
    }
  }
  mock_resource "google_project_iam_custom_role" {
    defaults = { name = "projects/runbook-test-project/roles/runbookGoogleAccess" }
  }
  mock_data "google_container_cluster" {
    defaults = {
      endpoint         = "127.0.0.1"
      enable_autopilot = true
      master_version   = "1.34.1"
      master_auth      = [{ cluster_ca_certificate = "Y2E=" }]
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

variables {
  project_id             = "runbook-test-project"
  name_prefix            = "runbook-fixture-"
  region                 = "us-central1"
  network                = "projects/runbook-test-project/global/networks/fixture"
  subnetwork             = "projects/runbook-test-project/regions/us-central1/subnetworks/fixture"
  app_domain             = "runbook.example"
  image                  = "example.com/runbook@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  runner_image           = "ghcr.io/angler-ai/runbook-runner@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
  runner_sandbox_image   = "ghcr.io/angler-ai/runbook-sandbox@sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
  cloud_sql_private_cidr = "10.42.0.0/24"
  runner_enabled         = true
}

run "google_identity_disabled_by_default" {
  command = plan

  plan_options {
    target = [google_service_account_iam_member.runner_google_identity_minter]
  }

  assert {
    condition     = length(google_service_account.runner_google_identity) == 0
    error_message = "Google identity must require operator configuration."
  }
}

run "vault_impersonates_only_configured_targets" {
  command = apply

  override_resource {
    target = google_service_account.runner_google_identity["query"]
    values = {
      name  = "projects/runbook-test-project/serviceAccounts/query-test@runbook-test-project.iam.gserviceaccount.com"
      email = "query-test@runbook-test-project.iam.gserviceaccount.com"
    }
  }

  override_resource {
    target = google_service_account.runner_google_identity["evidence"]
    values = {
      name  = "projects/runbook-test-project/serviceAccounts/evidence-test@runbook-test-project.iam.gserviceaccount.com"
      email = "evidence-test@runbook-test-project.iam.gserviceaccount.com"
    }
  }

  plan_options {
    target = [google_service_account_iam_member.runner_google_identity_minter, kubernetes_service_account_v1.runner, google_service_account_iam_member.runner_workload_identity]
  }

  variables {
    runner_vault_vertex_enabled = true
    runner_google_identity_targets = {
      query = {
        mode = "access_token"
        bindings = [{
          project_id = "metrics"
          group_id   = "native"
          host       = "bigquery.googleapis.com"
          scopes     = ["https://www.googleapis.com/auth/bigquery.readonly"]
        }]
      }
      evidence = {
        mode = "id_token"
        bindings = [{
          project_id = "metrics"
          group_id   = "native"
          audience   = "https://audience.example"
          url        = "https://evidence.example/mcp"
        }]
      }
    }
  }

  assert {
    condition = (
      kubernetes_service_account_v1.runner["vault"].metadata[0].annotations["iam.gke.io/gcp-service-account"] == google_service_account.runner["vault"].email &&
      google_service_account_iam_member.runner_workload_identity["vault"].role == "roles/iam.workloadIdentityUser" &&
      alltrue([for grant in values(google_service_account_iam_member.runner_google_identity_minter) : grant.member == "serviceAccount:${google_service_account.runner["vault"].email}"])
    )
    error_message = "The vault alone must mint tokens using its attached Workload Identity."
  }

  assert {
    condition = (
      google_service_account.runner_google_identity["query"].account_id != google_service_account.runner_google_identity["evidence"].account_id &&
      google_service_account.runner_google_identity["query"].account_id != local.service_account_ids["runbook-vertex"] &&
      google_project_iam_custom_role.runner_google_access_token[0].role_id == "runbookGoogleAccess${substr(sha256("runbook-fixture-"), 0, 8)}" &&
      google_project_iam_custom_role.runner_google_access_token[0].permissions == toset(["iam.serviceAccounts.getAccessToken"]) &&
      google_service_account_iam_member.runner_google_identity_minter["query"].role == google_project_iam_custom_role.runner_google_access_token[0].name &&
      google_service_account_iam_member.runner_google_identity_minter["evidence"].role == "roles/iam.serviceAccountOpenIdTokenCreator"
    )
    error_message = "Access and ID token targets must use separate accounts and mode-specific mint permissions."
  }

}
