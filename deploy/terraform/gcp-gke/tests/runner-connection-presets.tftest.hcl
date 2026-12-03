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

run "no_presets_leaves_the_variable_unset" {
  command = plan

  plan_options {
    target = [kubernetes_manifest.runner]
  }

  assert {
    condition     = !contains(keys(local.runner_env.api), "RUNNER_CONNECTION_PRESETS")
    error_message = "runner-api must not get RUNNER_CONNECTION_PRESETS without presets."
  }
}

run "presets_reach_runner_api_only" {
  command = plan

  plan_options {
    target = [kubernetes_manifest.runner]
  }

  variables {
    runner_connection_presets = [
      {
        name          = "Internal data"
        url           = "https://mcp.example.com/mcp"
        auth          = "oauth"
        description   = "Company data tools"
        default_label = "read"
        oauth = {
          scopes           = ["openid", "email"]
          extra_parameters = { access_type = "offline", prompt = "consent" }
        }
      },
      {
        name = "Wiki"
        url  = "https://wiki.example.com/mcp"
        auth = "bearer"
      },
    ]
  }

  assert {
    condition = jsondecode(local.runner_env.api.RUNNER_CONNECTION_PRESETS) == [
      {
        name          = "Internal data"
        url           = "https://mcp.example.com/mcp"
        auth          = "oauth"
        description   = "Company data tools"
        default_label = "read"
        oauth = {
          scopes           = ["openid", "email"]
          extra_parameters = { access_type = "offline", prompt = "consent" }
        }
      },
      {
        name          = "Wiki"
        url           = "https://wiki.example.com/mcp"
        auth          = "bearer"
        description   = null
        default_label = null
        oauth         = null
      },
    ]
    error_message = "runner-api must get the presets as RUNNER_CONNECTION_PRESETS."
  }

  assert {
    condition     = alltrue([for role, env in local.runner_env : role == "api" || !contains(keys(env), "RUNNER_CONNECTION_PRESETS")])
    error_message = "Only runner-api reads RUNNER_CONNECTION_PRESETS."
  }
}

run "rejects_an_insecure_preset" {
  command = plan

  plan_options {
    target = [kubernetes_manifest.runner]
  }

  variables {
    runner_connection_presets = [{ name = "Plain", url = "http://mcp.example.com/mcp", auth = "none" }]
  }

  expect_failures = [var.runner_connection_presets]
}
