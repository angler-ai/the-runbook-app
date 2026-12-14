# PriorityClass values are immutable. Include the value in the name so a
# change can roll out alongside the previous class.
resource "kubernetes_priority_class_v1" "control_plane" {
  count = var.control_plane_priority > 0 ? 1 : 0
  metadata {
    name   = "${var.name_prefix}runbook-control-${var.control_plane_priority}${var.control_plane_preemption_policy == "Never" ? "-never" : ""}"
    labels = local.additional_labels
  }
  value             = var.control_plane_priority
  global_default    = false
  preemption_policy = var.control_plane_preemption_policy
  lifecycle {
    create_before_destroy = true
  }
}

resource "kubernetes_priority_class_v1" "sandbox" {
  count = var.runner_enabled && var.control_plane_priority > 0 && var.sandbox_priority_class == null ? 1 : 0
  metadata {
    name   = "${var.name_prefix}runbook-sandbox"
    labels = local.additional_labels
  }
  value             = 0
  global_default    = false
  preemption_policy = "PreemptLowerPriority"
}

locals {
  sandbox_class       = var.runner_enabled && var.sandbox_priority_class != null ? var.sandbox_priority_class : one(kubernetes_priority_class_v1.sandbox[*].metadata[0].name)
  control_plane_class = one(kubernetes_priority_class_v1.control_plane[*].metadata[0].name)
}

# Only the Anthropic roles currently run multiple runner replicas.
resource "kubernetes_pod_disruption_budget_v1" "runner" {
  for_each = var.runner_database_bootstrap_ready ? local.runner_anthropic_roles : toset([])
  metadata {
    name      = "${var.name_prefix}runner-${each.key}"
    namespace = local.runner_namespace
    labels    = local.additional_labels
  }
  spec {
    max_unavailable = 1
    selector {
      match_labels = local.runner_pod_selectors[each.key]
    }
  }
}
