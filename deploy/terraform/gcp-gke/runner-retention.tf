variable "runner_retention_live_days" {
  type        = string
  default     = "30"
  description = "Runner step detail live window in days, or off to keep live detail."
  validation {
    condition     = var.runner_retention_live_days == "off" || try(can(regex("^[0-9]{1,5}$", var.runner_retention_live_days)) && tonumber(var.runner_retention_live_days) >= 1 && tonumber(var.runner_retention_live_days) <= 36500, false)
    error_message = "runner_retention_live_days must be a whole number from 1 to 36500, or off."
  }
}

variable "runner_retention_archive_days" {
  type        = string
  default     = "off"
  description = "Runner archive window in days, or off to keep archives indefinitely."
  validation {
    condition     = var.runner_retention_archive_days == "off" || try(can(regex("^[0-9]{1,5}$", var.runner_retention_archive_days)) && tonumber(var.runner_retention_archive_days) >= tonumber(var.runner_retention_live_days) && tonumber(var.runner_retention_archive_days) <= 36500, false)
    error_message = "runner_retention_archive_days must be off or a whole number from 1 to 36500 at least as large as runner_retention_live_days (which must be enabled)."
  }
}

variable "runner_archive_noncurrent_version_days" {
  type        = number
  default     = 7
  description = "Days a deleted or overwritten runner archive object stays recoverable before it is removed. Erased step detail is fully gone this many days after the archive window or a runner-api delete removes it."
  validation {
    condition     = floor(var.runner_archive_noncurrent_version_days) == var.runner_archive_noncurrent_version_days && var.runner_archive_noncurrent_version_days >= 1 && var.runner_archive_noncurrent_version_days <= 365
    error_message = "runner_archive_noncurrent_version_days must be a whole number from 1 to 365."
  }
}

resource "google_storage_bucket" "runner_archives" {
  count    = var.runner_enabled ? 1 : 0
  project  = var.project_id
  name     = "${var.name_prefix}${var.project_id}-rb-archives"
  location = local.gcs_bucket_location
  labels   = local.additional_labels

  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"

  # Versioning keeps deleted or overwritten archive objects recoverable for
  # runner_archive_noncurrent_version_days, then the noncurrent rule below
  # removes them, so the archive window and runner-api deletes still erase
  # step detail. A retention policy would block those deletes.
  versioning {
    enabled = true
  }

  soft_delete_policy {
    retention_duration_seconds = 0
  }

  dynamic "lifecycle_rule" {
    for_each = var.runner_retention_archive_days == "off" ? [] : [tonumber(var.runner_retention_archive_days)]
    content {
      action {
        type = "Delete"
      }
      condition {
        age = lifecycle_rule.value
      }
    }
  }

  lifecycle_rule {
    action {
      type = "Delete"
    }
    condition {
      days_since_noncurrent_time = var.runner_archive_noncurrent_version_days
    }
  }

  depends_on = [google_project_service.apis]
}

resource "google_storage_bucket_iam_member" "runner_archive_api" {
  count  = var.runner_enabled ? 1 : 0
  bucket = google_storage_bucket.runner_archives[0].name
  role   = "roles/storage.objectUser"
  member = "serviceAccount:${google_service_account.runner["api"].account_id}@${var.project_id}.iam.gserviceaccount.com"
}

resource "kubernetes_cron_job_v1" "runner_anthropic_retention" {
  count = local.runner_anthropic_enabled && var.runner_database_bootstrap_ready ? 1 : 0

  metadata {
    name      = "${var.name_prefix}anthropic-retention"
    namespace = local.runner_namespace
    labels    = local.additional_labels
  }
  spec {
    schedule           = "0 3 * * *"
    timezone           = "Etc/UTC"
    concurrency_policy = "Forbid"
    suspend            = var.runner_retention_live_days == "off"

    job_template {
      metadata {}
      spec {
        backoff_limit = 1
        template {
          metadata {
            labels      = merge(var.labels, { "runbook.dev/process" = "anthropic" })
            annotations = { "runbook.dev/secret-version" = var.runner_secret_versions["anthropic"] }
          }
          spec {
            service_account_name            = kubernetes_service_account_v1.runner["anthropic"].metadata[0].name
            automount_service_account_token = false
            enable_service_links            = false
            restart_policy                  = "Never"
            dynamic "host_aliases" {
              for_each = local.runner_claude_host_aliases
              content {
                ip        = host_aliases.value.ip
                hostnames = host_aliases.value.hostnames
              }
            }
            security_context {
              run_as_non_root = true
              run_as_user     = 10001
              run_as_group    = 10001
              fs_group        = 10001
              seccomp_profile {
                type = "RuntimeDefault"
              }
            }
            container {
              name  = "anthropic-retention"
              image = var.runner_image
              args  = ["anthropic-retention"]

              dynamic "env" {
                for_each = merge(local.runner_env.anthropic, local.runner_core_env, {
                  RUNNER_ROLE                = "anthropic-retention"
                  RUNNER_RETENTION_LIVE_DAYS = var.runner_retention_live_days
                })
                content {
                  name  = env.key
                  value = env.value
                }
              }
              security_context {
                run_as_user                = 10001
                run_as_group               = 10001
                run_as_non_root            = true
                allow_privilege_escalation = false
                read_only_root_filesystem  = true
                capabilities {
                  drop = ["ALL"]
                }
              }
              resources {
                requests = { cpu = "250m", memory = "512Mi", ephemeral-storage = "1Gi" }
                limits   = { cpu = "500m", memory = "1Gi", ephemeral-storage = "1Gi" }
              }
              volume_mount {
                name       = "process-secrets"
                mount_path = "/runbook/secrets"
                read_only  = true
              }
              volume_mount {
                name       = "tmp"
                mount_path = "/tmp"
              }
            }
            volume {
              name = "tmp"
              empty_dir {
                size_limit = "512Mi"
              }
            }
            volume {
              name = "process-secrets"
              csi {
                driver    = "secrets-store-gke.csi.k8s.io"
                read_only = true
                volume_attributes = {
                  secretProviderClass = kubernetes_manifest.runner_secrets["anthropic"].manifest.metadata.name
                }
              }
            }
          }
        }
      }
    }
  }

  depends_on = [kubernetes_manifest.runner]
}
