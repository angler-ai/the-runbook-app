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
}

run "archive_bucket_versions_with_a_short_noncurrent_window" {
  command = plan

  plan_options {
    target = [google_storage_bucket.runner_archives]
  }

  assert {
    condition = (
      google_storage_bucket.runner_archives[0].versioning[0].enabled &&
      google_storage_bucket.runner_archives[0].soft_delete_policy[0].retention_duration_seconds == 0 &&
      length(google_storage_bucket.runner_archives[0].retention_policy) == 0
    )
    error_message = "The archive bucket keeps versions, has no soft delete and no retention policy that would block erasure."
  }

  assert {
    condition = (
      [for rule in google_storage_bucket.runner_archives[0].lifecycle_rule : [one(rule.action).type, one(rule.condition).days_since_noncurrent_time]] == [["Delete", 7]]
    )
    error_message = "With the archive window off, the only rule removes noncurrent versions after the default 7 days."
  }
}

run "archive_window_and_noncurrent_window" {
  command = plan

  plan_options {
    target = [google_storage_bucket.runner_archives]
  }

  variables {
    runner_retention_archive_days          = "90"
    runner_archive_noncurrent_version_days = 30
  }

  assert {
    condition = (
      [for rule in google_storage_bucket.runner_archives[0].lifecycle_rule : one(rule.action).type] == ["Delete", "Delete"] &&
      one(google_storage_bucket.runner_archives[0].lifecycle_rule[0].condition).age == 90 &&
      one(google_storage_bucket.runner_archives[0].lifecycle_rule[1].condition).days_since_noncurrent_time == 30
    )
    error_message = "The archive window rule stays and the noncurrent rule uses runner_archive_noncurrent_version_days."
  }
}

run "reject_zero_noncurrent_days" {
  command = plan

  plan_options {
    target = [google_storage_bucket.runner_archives]
  }

  variables {
    runner_archive_noncurrent_version_days = 0
  }

  expect_failures = [var.runner_archive_noncurrent_version_days]
}

run "reject_too_many_noncurrent_days" {
  command = plan

  plan_options {
    target = [google_storage_bucket.runner_archives]
  }

  variables {
    runner_archive_noncurrent_version_days = 366
  }

  expect_failures = [var.runner_archive_noncurrent_version_days]
}

run "reject_fractional_noncurrent_days" {
  command = plan

  plan_options {
    target = [google_storage_bucket.runner_archives]
  }

  variables {
    runner_archive_noncurrent_version_days = 1.5
  }

  expect_failures = [var.runner_archive_noncurrent_version_days]
}
