variable "alert_notification_channels" {
  description = "Cloud Monitoring channel IDs (projects/PROJECT/notificationChannels/ID). An empty list disables outage alerts."
  type        = list(string)
  default     = []
  nullable    = false

  validation {
    condition     = alltrue([for id in var.alert_notification_channels : can(regex("^projects/[^/]+/notificationChannels/[0-9]+$", id))])
    error_message = "Use full channel IDs in projects/PROJECT/notificationChannels/ID form."
  }
}

locals {
  alerts_enabled = length(var.alert_notification_channels) > 0
  # Cloud Monitoring accepts at most six conditions per policy.
  runner_alert_groups = local.alerts_enabled && var.runner_database_bootstrap_ready ? chunklist(sort(tolist(local.runner_processes)), 6) : []
}

resource "google_monitoring_uptime_check_config" "runbook" {
  count        = local.alerts_enabled ? 1 : 0
  project      = var.project_id
  display_name = "The Runbook (${var.app_domain})"
  period       = "60s"
  timeout      = "10s"

  http_check {
    path         = "/health/ready"
    port         = 443
    use_ssl      = true
    validate_ssl = true
  }

  monitored_resource {
    type = "uptime_url"
    labels = {
      project_id = var.project_id
      host       = var.app_domain
    }
  }

  depends_on = [google_project_service.apis]
}

resource "google_monitoring_alert_policy" "app_down" {
  count        = local.alerts_enabled ? 1 : 0
  project      = var.project_id
  display_name = "The Runbook (${var.app_domain}): app unreachable"
  combiner     = "OR"
  severity     = "WARNING"

  conditions {
    display_name = "Readiness failed from multiple locations for 5 minutes"
    condition_threshold {
      filter = join(" AND ", [
        "resource.type = \"uptime_url\"",
        "metric.type = \"monitoring.googleapis.com/uptime_check/check_passed\"",
        "metric.labels.check_id = \"${google_monitoring_uptime_check_config.runbook[0].uptime_check_id}\"",
      ])
      comparison      = "COMPARISON_GT"
      threshold_value = 1
      duration        = "300s"
      aggregations {
        alignment_period     = "60s"
        per_series_aligner   = "ALIGN_NEXT_OLDER"
        cross_series_reducer = "REDUCE_COUNT_FALSE"
        group_by_fields      = ["resource.label.host"]
      }
    }
  }

  notification_channels = var.alert_notification_channels
  alert_strategy { auto_close = "86400s" }

  documentation {
    mime_type = "text/markdown"
    content   = "Check https://${var.app_domain}/health/ready, the pods in ${local.core_namespace_name} on ${local.cluster_name} and Cloud SQL instance ${local.sql_instance_name}."
  }
}

resource "google_monitoring_alert_policy" "runner_down" {
  count        = length(local.runner_alert_groups)
  project      = var.project_id
  display_name = "The Runbook (${var.app_domain}): runner not running (${count.index + 1})"
  combiner     = "OR"
  severity     = "WARNING"

  dynamic "conditions" {
    for_each = local.runner_alert_groups[count.index]
    content {
      display_name = "No running ${conditions.value} container for 15 minutes"
      condition_absent {
        filter = join(" AND ", [
          "resource.type = \"k8s_container\"",
          "metric.type = \"kubernetes.io/container/uptime\"",
          "resource.labels.project_id = \"${var.project_id}\"",
          "resource.labels.cluster_name = \"${local.cluster_name}\"",
          "resource.labels.location = \"${local.cluster_location}\"",
          "resource.labels.namespace_name = \"${local.runner_namespace_name}\"",
          "resource.labels.container_name = \"${conditions.value}\"",
        ])
        duration = "900s"
        # A replacement pod must restore the same time series as its predecessor.
        aggregations {
          alignment_period     = "60s"
          per_series_aligner   = "ALIGN_MAX"
          cross_series_reducer = "REDUCE_MAX"
          group_by_fields      = ["resource.label.container_name"]
        }
      }
    }
  }

  notification_channels = var.alert_notification_channels
  alert_strategy { auto_close = "86400s" }

  documentation {
    mime_type = "text/markdown"
    content   = "Check the runner pods in ${local.runner_namespace_name} on ${local.cluster_name} and the last rollout."
  }

  depends_on = [google_project_service.apis]
}
