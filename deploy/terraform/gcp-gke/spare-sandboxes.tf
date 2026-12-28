variable "spare_sandboxes" {
  type        = number
  default     = 0
  nullable    = false
  description = "Billed idle slots for small runner sandboxes. Zero disables the deployment."
  validation {
    condition     = var.spare_sandboxes >= 0 && var.spare_sandboxes <= 1000 && floor(var.spare_sandboxes) == var.spare_sandboxes
    error_message = "spare_sandboxes must be an integer from 0 to 1000."
  }
}

locals {
  enable_spares = var.runner_enabled && var.spare_sandboxes > 0
  spare_name    = "${var.name_prefix}spare-sandbox"
}

# Deliberately outside sandbox admission. No workload identity or role.
resource "kubernetes_service_account_v1" "spare_sandbox" {
  count = local.enable_spares ? 1 : 0
  metadata {
    name      = local.spare_name
    namespace = local.runner_namespace
    labels    = local.additional_labels
  }
  automount_service_account_token = false
}

resource "kubernetes_priority_class_v1" "spare_sandbox" {
  count = local.enable_spares ? 1 : 0
  metadata {
    name   = "${var.name_prefix}runbook-spare-sandbox"
    labels = local.additional_labels
  }
  # -10 is the lowest priority that still makes the autoscaler add a node.
  value             = -10
  preemption_policy = "Never"
  description       = "Idle pods that real Runbook sandboxes replace."
}

resource "kubernetes_deployment_v1" "spare_sandbox" {
  count = local.enable_spares ? 1 : 0
  metadata {
    name      = local.spare_name
    namespace = local.runner_namespace
    labels    = local.additional_labels
  }
  # A pod waiting for a node must not hold up a deploy.
  wait_for_rollout = false

  spec {
    replicas = var.spare_sandboxes
    strategy { type = "Recreate" }
    selector {
      match_labels = { "runbook.dev/spare" = local.spare_name }
    }
    template {
      metadata {
        labels = { "runbook.dev/spare" = local.spare_name }
      }
      spec {
        priority_class_name              = kubernetes_priority_class_v1.spare_sandbox[0].metadata[0].name
        service_account_name             = kubernetes_service_account_v1.spare_sandbox[0].metadata[0].name
        runtime_class_name               = "gvisor"
        automount_service_account_token  = false
        enable_service_links             = false
        termination_grace_period_seconds = 0
        security_context {
          run_as_non_root = true
          run_as_user     = 10001
          run_as_group    = 10001
          seccomp_profile {
            type = "RuntimeDefault"
          }
        }
        container {
          name    = "idle"
          image   = var.runner_sandbox_image
          command = ["/usr/bin/sleep", "infinity"]
          security_context {
            # The provider sends false when this is unset, which Pod Security refuses.
            run_as_non_root            = true
            allow_privilege_escalation = false
            read_only_root_filesystem  = true
            capabilities {
              drop = ["ALL"]
            }
          }
          resources {
            requests = local.sandbox_mins
            limits   = local.sandbox_mins
          }
        }
      }
    }
  }

  # GKE Autopilot adds an architecture toleration, as in workload.tf.
  lifecycle {
    ignore_changes = [spec[0].template[0].spec[0].toleration]
  }

  # Runner namespace default deny selects all pods. No process label means
  # none of the role-specific ingress or egress grants apply.
  depends_on = [kubernetes_network_policy_v1.runner_default_deny]
}
