mock_provider "google" {
  mock_data "google_container_cluster" {
    defaults = { master_auth = [{ cluster_ca_certificate = "Y2E=" }] }
  }
  mock_resource "google_monitoring_uptime_check_config" {
    defaults = { uptime_check_id = "ready-fixture" }
  }
}
mock_provider "google-beta" {}
mock_provider "kubernetes" {}
mock_provider "random" {}
mock_provider "external" {}

variables {
  project_id             = "runbook-test-project"
  name_prefix            = "test-"
  region                 = "us-central1"
  network                = "projects/runbook-test-project/global/networks/fixture"
  subnetwork             = "projects/runbook-test-project/regions/us-central1/subnetworks/fixture"
  app_domain             = "runbook.example"
  image                  = "example.com/runbook@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  cloud_sql_private_cidr = "10.42.0.0/24"
}

run "off_by_default" {
  command = plan
  plan_options {
    target = [google_project_service.apis, google_monitoring_uptime_check_config.runbook, google_monitoring_alert_policy.app_down, google_monitoring_alert_policy.runner_down]
  }
  assert {
    condition = (
      !contains(keys(google_project_service.apis), "monitoring.googleapis.com") &&
      length(google_monitoring_uptime_check_config.runbook) == 0 &&
      length(google_monitoring_alert_policy.app_down) == 0 &&
      length(google_monitoring_alert_policy.runner_down) == 0
    )
    error_message = "Without channels there must be no Monitoring resources."
  }
}

run "app_only" {
  command = apply
  plan_options {
    target = [google_monitoring_alert_policy.app_down, google_monitoring_alert_policy.runner_down]
  }
  variables {
    alert_notification_channels = ["projects/runbook-test-project/notificationChannels/123"]
  }
  assert {
    condition = (
      contains(keys(google_project_service.apis), "monitoring.googleapis.com") &&
      length(google_monitoring_alert_policy.runner_down) == 0 &&
      google_monitoring_uptime_check_config.runbook[0].http_check[0].path == "/health/ready" &&
      google_monitoring_uptime_check_config.runbook[0].http_check[0].validate_ssl &&
      google_monitoring_uptime_check_config.runbook[0].monitored_resource[0].labels.host == var.app_domain &&
      toset(google_monitoring_alert_policy.app_down[0].notification_channels) == toset(var.alert_notification_channels) &&
      alltrue([for c in google_monitoring_alert_policy.app_down[0].conditions : (
        strcontains(c.condition_threshold[0].filter, "ready-fixture") &&
        c.condition_threshold[0].duration == "300s" && c.condition_threshold[0].threshold_value == 1 &&
        c.condition_threshold[0].aggregations[0].cross_series_reducer == "REDUCE_COUNT_FALSE"
      )])
    )
    error_message = "Check readiness over HTTPS and page on multiple failures for five minutes."
  }
}

run "seven_runner_parts" {
  command = plan
  plan_options {
    target = [google_monitoring_alert_policy.runner_down]
  }
  variables {
    alert_notification_channels     = ["projects/runbook-test-project/notificationChannels/123", "projects/runbook-test-project/notificationChannels/456"]
    runner_enabled                  = true
    runner_database_bootstrap_ready = true
    runner_image                    = "example.com/runbook-runner@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    runner_sandbox_image            = "example.com/runbook-sandbox@sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
    runner_install                  = { id = "fixture", org_id = "fixture", group_id = "fixture", runner_id = "fixture", role_prefix = "fixture" }
    runner_anthropic                = { enabled = true, platform = "claude-api", self_hosted = true, runner_id = "other", group_id = "other" }
    runner_secret_versions = {
      for role in ["api", "gateway", "worker", "sandbox-ctl", "vault", "anthropic", "anthropic-sandbox"] :
      role => "projects/123456789/secrets/${role}/versions/1"
    }
  }
  assert {
    condition = (
      length(google_monitoring_alert_policy.runner_down) == 2 &&
      alltrue([for policy in google_monitoring_alert_policy.runner_down : (
        length(policy.conditions) <= 6 && policy.combiner == "OR" &&
        toset(policy.notification_channels) == toset(var.alert_notification_channels) &&
        alltrue([for c in policy.conditions : (
          c.condition_absent[0].duration == "900s" &&
          strcontains(c.condition_absent[0].filter, "test-runbook-runner") &&
          c.condition_absent[0].aggregations[0].cross_series_reducer == "REDUCE_MAX" &&
          toset(c.condition_absent[0].aggregations[0].group_by_fields) == toset(["resource.label.container_name"])
        )])
      )]) &&
      toset(flatten([for policy in google_monitoring_alert_policy.runner_down : [
        for c in policy.conditions : regex("container_name = \"([^\"]+)\"", c.condition_absent[0].filter)[0]
      ]])) == local.runner_processes
    )
    error_message = "Each deployed part needs a pod-independent absence check, split at six conditions."
  }
}
