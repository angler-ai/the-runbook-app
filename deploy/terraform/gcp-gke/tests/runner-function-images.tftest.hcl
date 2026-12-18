mock_provider "google" {}
mock_provider "google-beta" {}
mock_provider "kubernetes" {}
mock_provider "random" {}
mock_provider "external" {}

variables {
  current = {
    image   = "example.com/python@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    pin     = { environment_id = "builtin:python@3.13", environment_version = 13, profile = "python@3.13", release = "3.13.1", image_digest = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }
    runtime = { profile = "python@3.13", release = "3.13.1", interpreter_path = "/usr/bin/python" }
    name    = "python@3.13"
    status  = "available"
  }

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
  runner_database_bootstrap_ready = true
  runner_install = {
    id          = "ri_fixture"
    org_id      = "org_fixture"
    group_id    = "rg_fixture"
    runner_id   = "rn_fixture"
    role_prefix = "fixture"
  }
  runner_secret_versions = {
    api         = "projects/123456789/secrets/api/versions/1"
    vault       = "projects/123456789/secrets/vault/versions/1"
    gateway     = "projects/123456789/secrets/gateway/versions/1"
    worker      = "projects/123456789/secrets/worker/versions/1"
    sandbox-ctl = "projects/123456789/secrets/sandbox-ctl/versions/1"
  }
}

run "retained_and_current_versions" {
  command = plan

  plan_options {
    target = [kubernetes_manifest.runner]
  }

  variables {
    runner_function_images = jsonencode([
      var.current,
      {
        image       = "example.com/python@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
        pin         = { environment_id = "builtin:python@3.12", environment_version = 12, profile = "python@3.12", release = "3.12.1", image_digest = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }
        runtime     = { profile = "python@3.12", release = "3.12.1", interpreter_path = "/usr/bin/python" }
        name        = "python@3.12"
        status      = "deprecated"
        replacement = "python@3.13"
        removal_at  = "2027-01-01"
      },
    ])
  }

  assert {
    condition     = local.runner_env.api.RUNNER_FUNCTION_IMAGES == var.runner_function_images
    error_message = "The entire catalog must reach runner-api unchanged."
  }
}

run "reject_object" {
  command = plan

  plan_options {
    target = [kubernetes_manifest.runner]
  }

  variables {
    runner_function_images = "{}"
  }

  expect_failures = [var.runner_function_images]
}

run "reject_non_object_entry" {
  command = plan

  plan_options {
    target = [kubernetes_manifest.runner]
  }

  variables {
    runner_function_images = "[{},null]"
  }

  expect_failures = [var.runner_function_images]
}

run "reject_too_many_entries" {
  command = plan

  plan_options {
    target = [kubernetes_manifest.runner]
  }

  variables {
    runner_function_images = jsonencode([for i in range(65) : var.current])
  }

  expect_failures = [var.runner_function_images]
}

run "reject_missing_image" {
  command = plan
  plan_options {
    target = [kubernetes_manifest.runner]
  }
  variables {
    runner_function_images = jsonencode([{ for k, v in var.current : k => v if k != "image" }])
  }
  expect_failures = [var.runner_function_images]
}

run "reject_missing_pin" {
  command = plan
  plan_options {
    target = [kubernetes_manifest.runner]
  }
  variables {
    runner_function_images = jsonencode([{ for k, v in var.current : k => v if k != "pin" }])
  }
  expect_failures = [var.runner_function_images]
}

run "disable_control_plane_priority" {
  command = plan
  plan_options {
    target = [kubernetes_manifest.runner]
  }
  variables {
    control_plane_priority = 0
  }
  assert {
    condition = length(kubernetes_priority_class_v1.control_plane) == 0 && alltrue([
      for pod in kubernetes_manifest.runner : !can(pod.manifest.spec.template.spec.priorityClassName)
    ])
    error_message = "Opting out must remove both the class and all references."
  }
}

run "drain_grace_default_and_termination_margin" {
  command = plan

  plan_options {
    target = [kubernetes_manifest.runner]
  }

  variables {
    runner_function_images = jsonencode([var.current])
  }

  assert {
    condition = alltrue([for role in ["worker", "sandbox-ctl", "gateway"] :
      [for e in kubernetes_manifest.runner[role].manifest.spec.template.spec.containers[0].env : e.value if e.name == "RUNNER_DRAIN_GRACE_SECONDS"] == ["60"] &&
      kubernetes_manifest.runner[role].manifest.spec.template.spec.terminationGracePeriodSeconds == 150
    ])
    error_message = "The draining roles default to a 60 second drain and a 150 second termination grace."
  }

  assert {
    condition = alltrue([for role in ["api", "vault"] :
      length([for e in kubernetes_manifest.runner[role].manifest.spec.template.spec.containers[0].env : e if e.name == "RUNNER_DRAIN_GRACE_SECONDS"]) == 0 &&
      !can(kubernetes_manifest.runner[role].manifest.spec.template.spec.terminationGracePeriodSeconds)
    ])
    error_message = "Only the worker, sandbox controller and gateway drain."
  }
}
