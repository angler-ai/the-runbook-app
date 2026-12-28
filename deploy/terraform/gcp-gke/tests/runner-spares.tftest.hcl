mock_provider "google" {}
mock_provider "google-beta" {}
mock_provider "kubernetes" {}
mock_provider "random" {}
mock_provider "external" {}

variables {
  project_id                      = "runbook-test-project"
  region                          = "us-central1"
  network                         = "projects/runbook-test-project/global/networks/fixture"
  subnetwork                      = "projects/runbook-test-project/regions/us-central1/subnetworks/fixture"
  app_domain                      = "runbook.example"
  image                           = "example.com/runbook@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  runner_image                    = "example.com/runbook-runner@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
  runner_sandbox_image            = "example.com/runbook-sandbox@sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
  cloud_sql_private_cidr          = "10.42.0.0/24"
  runner_enabled                  = true
  create_cluster                  = true
  database_auth                   = "iam"
  runner_database_bootstrap_ready = false
}

run "off_by_default" {
  command = plan
  plan_options {
    target = [kubernetes_deployment_v1.spare_sandbox]
  }
  assert {
    condition     = length(kubernetes_deployment_v1.spare_sandbox) == 0 && length(kubernetes_priority_class_v1.spare_sandbox) == 0
    error_message = "Spare slots must be opt-in."
  }
}

run "reserve_two" {
  command = plan
  variables {
    spare_sandboxes = 2
  }
  plan_options {
    target = [kubernetes_deployment_v1.spare_sandbox]
  }
  assert {
    condition = (
      kubernetes_priority_class_v1.spare_sandbox[0].value == -10 &&
      kubernetes_priority_class_v1.spare_sandbox[0].preemption_policy == "Never" &&
      kubernetes_deployment_v1.spare_sandbox[0].metadata[0].namespace == "runbook-runner" &&
      tonumber(kubernetes_deployment_v1.spare_sandbox[0].spec[0].replicas) == 2 &&
      !kubernetes_deployment_v1.spare_sandbox[0].spec[0].template[0].spec[0].automount_service_account_token &&
      kubernetes_deployment_v1.spare_sandbox[0].spec[0].template[0].spec[0].container[0].resources[0].requests["memory"] == "2Gi"
    )
    error_message = "Spares must match small sandbox capacity, outside the sandbox namespace and without a token."
  }
}
