resource "kubernetes_namespace_v1" "runner" {
  count = var.runner_enabled ? 1 : 0
  metadata {
    name = local.runner_namespace_name
    labels = merge(var.labels, {
      "app.kubernetes.io/managed-by"       = "terraform"
      "pod-security.kubernetes.io/enforce" = "restricted"
    })
  }
}

locals {
  runner_namespace_name = "${var.name_prefix}runbook-runner"
  runner_namespace      = try(kubernetes_namespace_v1.runner[0].metadata[0].name, null)
  runner_services = {
    api               = { public = 8090, peer = 8094 }
    worker            = { peer = 8094 }
    sandbox-ctl       = { peer = 8093 }
    vault             = { peer = 8091 }
    gateway           = { peer = 8092 }
    anthropic         = { peer = 8095 }
    anthropic-sandbox = {}
  }
  runner_pod_selectors = { for role in local.runner_processes :
    role => merge({ "runbook.dev/process" = role }, role == "anthropic" ? {
      "runbook.dev/anthropic-component"   = "coordinator"
    } : {})
  }
  runner_callers = {
    api               = concat(["worker", "gateway", "sandbox-ctl"], sort(tolist(local.runner_anthropic_roles)))
    worker            = ["api"]
    sandbox-ctl       = concat(["worker"], contains(local.runner_anthropic_roles, "anthropic") ? ["anthropic"] : [])
    vault             = concat(["api", "worker", "sandbox-ctl", "gateway"], sort(tolist(local.runner_anthropic_roles)))
    gateway           = concat(["vault", "worker", "sandbox-ctl"], contains(local.runner_anthropic_roles, "anthropic") ? ["anthropic"] : [])
    anthropic         = contains(local.runner_anthropic_roles, "anthropic-sandbox") ? ["anthropic-sandbox"] : []
    anthropic-sandbox = []
  }
  runner_callees = { for role in local.runner_processes :
    role => [for target, callers in local.runner_callers : target if contains(callers, role)]
  }
  runner_url_names = {
    api = "API_URL", worker = "WORKER_URL", sandbox-ctl = "SANDBOX_CTL_URL", vault = "VAULT_URL", gateway = "GATEWAY_URL", anthropic = "ANTHROPIC_URL"
  }
  runner_api_url        = "http://${var.name_prefix}runner-api.${local.runner_namespace_name}.svc.cluster.local:8090"
  runner_vault_core_url = local.core_service_url
  runner_peer_urls = { for role, ports in local.runner_services :
    role => "http://${var.name_prefix}runner-${role}.${local.runner_namespace_name}.svc.cluster.local:${ports.peer}"
    if contains(keys(ports), "peer")
  }
  # Appended after the env entries released in 0.3.1; see the runner manifest.
  sandbox_ctl_appended_env = local.sandbox_class != null ? [{ name = "RUNNER_SANDBOX_PRIORITY_CLASS", value = local.sandbox_class }] : []
  runner_core_env          = var.ingress_enabled ? { RUNNER_CORE_PUBLIC_URL = local.core_origin } : { RUNNER_INSECURE_CORE_HTTP = "true" }
  # Processes that drain on SIGTERM: they keep running steps alive for the
  # grace period, so their pods get the grace plus teardown time to stop.
  runner_drain_roles = toset(["worker", "sandbox-ctl", "gateway"])
  runner_drain_env   = [{ name = "RUNNER_DRAIN_GRACE_SECONDS", value = tostring(var.runner_drain_grace_seconds) }]
  runner_common_env = {
    CORE_URL                      = local.core_origin
    RUNNER_INSECURE_INTERNAL_HTTP = "true"
    RUNNER_SANDBOX_BACKEND        = "kubernetes"
    RUNNER_INSTALL_ID             = try(var.runner_install.id, "")
    RUNNER_ALLOWED_RUNNER_IDS     = try(var.runner_install.runner_id, "")
    RUNNER_ORG_ID                 = try(var.runner_install.org_id, "")
  }
  runner_database_urls = { for role, user in local.runner_db_users :
    role => "postgresql://${urlencode(user)}@127.0.0.1:5432/${local.runner_database_name}?sslmode=disable"
  }
  runner_registry_roles = toset(["api", "gateway", "sandbox-ctl", "vault"])
  runner_list_env = local.runner_anthropic_enabled ? {
    RUNNER_RUNNERS = jsonencode([
      {
        id         = try(var.runner_install.runner_id, "")
        group_id   = try(var.runner_install.group_id, "")
        kind       = "native"
        worker_url = local.runner_peer_urls.worker
        capacity   = var.runner_worker_capacity
      },
      {
        id       = var.runner_anthropic.runner_id
        group_id = var.runner_anthropic.group_id
        kind     = "anthropic"
        capacity = var.runner_anthropic.capacity
      }
    ])
  } : {}
  runner_role_env = {
    api = merge({
      RUNNER_INTERNAL_LISTEN         = "0.0.0.0:8094"
      RUNNER_DECISION_GATEWAY_URL    = local.runner_peer_urls.gateway
      RUNNER_GKE_WORKER_URL          = local.runner_peer_urls.worker
      RUNNER_INSTALL_WORKER_CAPACITY = tostring(var.runner_worker_capacity)
      RUNNER_DATABASE_URL            = try(local.runner_database_urls.api, "")
      RUNNER_SCHEDULER_DATABASE_URL  = try(local.runner_database_urls.api, "")
      RUNNER_DB_POOL_SIZE            = tostring(local.runner_db_pool_size)
      RUNNER_DB_ROLE_PREFIX          = try(var.runner_install.role_prefix, "")
      RUNNER_SANDBOX_IMAGE           = var.runner_sandbox_image
      RUNNER_SANDBOX_APPROVED_IMAGES = join(",", local.sandbox_images)
      RUNNER_FUNCTION_IMAGES         = var.runner_function_images
      RUNNER_RETENTION_LIVE_DAYS     = var.runner_retention_live_days
      RUNNER_RETENTION_ARCHIVE_DAYS  = var.runner_retention_archive_days
      RUNNER_RETENTION_ARCHIVE_STORE = var.runner_enabled ? "gs://${google_storage_bucket.runner_archives[0].name}" : ""
      }, length(var.runner_connection_presets) == 0 ? {} : {
      RUNNER_CONNECTION_PRESETS = jsonencode(var.runner_connection_presets)
    })
    worker = {
      RUNNER_ID            = try(var.runner_install.runner_id, "")
      RUNNER_GROUP_ID      = try(var.runner_install.group_id, "")
      RUNNER_CAPACITY      = tostring(var.runner_worker_capacity)
      RUNNER_SANDBOX_IMAGE = var.runner_sandbox_image
    }
    sandbox-ctl = merge({
      RUNNER_SANDBOX_IMAGE     = var.runner_sandbox_image
      RUNNER_SANDBOX_NAMESPACE = local.sandbox_namespace
      }, var.name_prefix == "" ? {} : {
      RUNNER_SANDBOX_NAME_PREFIX     = var.name_prefix
      RUNNER_SANDBOX_SERVICE_ACCOUNT = local.sandbox_account_name
    }, length(var.labels) == 0 ? {} : { RUNNER_SANDBOX_LABELS = jsonencode(var.labels) })
    vault = merge({
      RUNNER_VAULT_CORE_URL = local.runner_vault_core_url
      RUNNER_DATABASE_URL   = try(local.runner_database_urls.vault, "")
      RUNNER_DB_POOL_SIZE   = tostring(local.runner_db_pool_size)
      RUNNER_DB_ROLE_PREFIX = try(var.runner_install.role_prefix, "")
      RUNNER_KEK_PROVIDER   = "gcp-kms"
      RUNNER_KEK_GCP_KEY    = local.runner_vault_key_id == null ? "" : local.runner_vault_key_id
      }, local.runner_vertex_enabled && length(local.runner_vertex_targets) > 0 ? {
      RUNNER_VERTEX_TARGETS = jsonencode(local.runner_vertex_targets)
      } : {}, length(local.runner_google_identity_targets) > 0 ? {
      RUNNER_GOOGLE_IDENTITY_TARGETS = jsonencode(local.runner_google_bindings)
    } : {})
    gateway = {}
    # Each session's platform comes from its provider; the deployed platform
    # (and, on google-cloud, the Claude project our identities are for) refuses
    # providers of the other one.
    anthropic = merge({
      RUNNER_ID                 = var.runner_anthropic.runner_id
      RUNNER_GROUP_ID           = var.runner_anthropic.group_id
      RUNNER_ANTHROPIC_CAPACITY = tostring(var.runner_anthropic.capacity)
      RUNNER_LISTEN             = "0.0.0.0:${local.runner_services.anthropic.peer}"
      RUNNER_SANDBOX_IMAGE      = var.runner_sandbox_image
    }, local.runner_anthropic_platform_env)
    anthropic-sandbox = local.runner_anthropic_platform_env
  }
  runner_env = { for role in local.runner_processes :
    role => {
      for name, value in merge(local.runner_common_env, local.runner_role_env[role], contains(local.trace_runner_roles, role) ? local.trace_environment : local.trace_sampling_environment, {
        RUNNER_ROLE            = role
        RUNNER_SECRET_ENV_FILE = "/runbook/secrets/process.json"
        }, {
        for target in local.runner_callees[role] : local.runner_url_names[target] => local.runner_peer_urls[target]
      }, contains(local.runner_registry_roles, role) ? local.runner_list_env : {}) :
      name => value if !(local.runner_anthropic_enabled && contains(local.runner_registry_roles, role) &&
      contains(["RUNNER_ALLOWED_RUNNER_IDS", "RUNNER_GKE_WORKER_URL", "RUNNER_INSTALL_WORKER_CAPACITY"], name))
    }
  }
  runner_deployment_defaults = {
    replicas = 1
    # Both the gateway and sandbox-ctl keep in-memory ownership state.
    strategy = { type = "Recreate" }
  }
  runner_pod_security = {
    runAsNonRoot   = true
    runAsUser      = 10001
    runAsGroup     = 10001
    seccompProfile = { type = "RuntimeDefault" }
  }
  runner_security = {
    runAsNonRoot = true, allowPrivilegeEscalation = false, readOnlyRootFilesystem = true,
    capabilities = { drop = ["ALL"] }
  }
  runner_proxy_flags = [
    "--private-ip", "--auto-iam-authn", "--structured-logs", "--port=5432", "--enable-builtin-metrics=false",
    "--health-check", "--http-address=0.0.0.0",
  ]
  runner_proxy = {
    name            = "cloud-sql-proxy"
    image           = var.cloud_sql_proxy_image
    args            = concat(local.runner_proxy_flags, [google_sql_database_instance.postgres.connection_name])
    securityContext = merge(local.runner_security, { runAsUser = 65532, runAsGroup = 65532 })
    startupProbe = {
      httpGet = { path = "/startup", port = 9090 }, periodSeconds = 2, failureThreshold = 40
    }
    resources = {
      requests = { cpu = "100m", memory = "128Mi", "ephemeral-storage" = "1Gi" }
      limits   = { cpu = "200m", memory = "256Mi", "ephemeral-storage" = "1Gi" }
    }
  }
}

resource "kubernetes_service_account_v1" "runner" {
  for_each = setunion(local.runner_processes, var.runner_enabled ? toset(["bootstrap"]) : toset([]))
  metadata {
    labels    = local.additional_labels
    name      = "${var.name_prefix}${each.key}"
    namespace = local.runner_namespace
    annotations = contains(local.runner_google_identities, each.key) ? {
      "iam.gke.io/gcp-service-account" = google_service_account.runner[each.key].email
      } : contains(local.runner_anthropic_google_roles, each.key) ? {
      "iam.gke.io/gcp-service-account" = google_service_account.runner_anthropic[each.key].email
    } : {}
  }
  automount_service_account_token = each.key == "sandbox-ctl"
}

resource "google_service_account_iam_member" "runner_workload_identity" {
  for_each           = local.runner_google_identities
  service_account_id = google_service_account.runner[each.key].name
  role               = "roles/iam.workloadIdentityUser"
  member             = "serviceAccount:${var.project_id}.svc.id.goog[${local.runner_namespace}/${var.name_prefix}${each.key}]"
}

data "google_project" "runner" {
  count      = var.runner_enabled ? 1 : 0
  project_id = var.project_id
}

resource "google_secret_manager_secret_iam_member" "runner" {
  for_each  = var.runner_enabled ? var.runner_secret_versions : {}
  secret_id = split("/versions/", each.value)[0]
  role      = "roles/secretmanager.secretAccessor"
  # The CSI provider impersonates the GSA on annotated KSAs. Unannotated
  # KSAs use their federated identity only for the mounted secret.
  member = contains(local.runner_google_identities, each.key) ? "serviceAccount:${google_service_account.runner[each.key].email}" : contains(local.runner_anthropic_google_roles, each.key) ? "serviceAccount:${google_service_account.runner_anthropic[each.key].email}" : "principal://iam.googleapis.com/projects/${data.google_project.runner[0].number}/locations/global/workloadIdentityPools/${var.project_id}.svc.id.goog/subject/ns/${local.runner_namespace}/sa/${var.name_prefix}${each.key}"
}

resource "kubernetes_manifest" "runner_secrets" {
  for_each = var.runner_enabled ? var.runner_secret_versions : {}
  manifest = {
    apiVersion = "secrets-store.csi.x-k8s.io/v1"
    kind       = "SecretProviderClass"
    metadata   = merge({ name = "${var.name_prefix}${each.key}", namespace = local.runner_namespace }, length(var.labels) == 0 ? {} : { labels = var.labels })
    spec = {
      provider = "gke"
      parameters = {
        secrets = yamlencode([{ resourceName = var.runner_secret_versions[each.key], path = "process.json" }])
      }
    }
  }
}

resource "kubernetes_manifest" "runner" {
  for_each = var.runner_database_bootstrap_ready ? local.runner_processes : toset([])
  depends_on = [
    kubernetes_manifest.runner_database_migration,
    kubernetes_manifest.sandbox_policy_binding,
    kubernetes_role_binding_v1.sandbox_ctl,
    kubernetes_resource_quota_v1.sandboxes,
    kubernetes_limit_range_v1.sandbox,
    terraform_data.runner_setup,
    kubernetes_network_policy_v1.runner_default_deny,
    kubernetes_network_policy_v1.runner,
    kubernetes_network_policy_v1.sandboxes,
    google_secret_manager_secret_iam_member.runner,
    google_storage_bucket_iam_member.runner_archive_api,
    google_service_account_iam_member.runner_workload_identity,
    google_service_account_iam_member.runner_vertex_minter,
    google_service_account_iam_member.runner_google_identity_minter,
    google_project_iam_member.runner_vertex,
    google_dns_record_set.runner_claude_googleapis,
    kubernetes_manifest.runner_anthropic_egress,
    google_project_iam_member.runner_anthropic,
    google_service_account_iam_member.runner_anthropic_workload_identity,
  ]
  manifest = {
    apiVersion = "apps/v1"
    kind       = "Deployment"
    metadata   = merge({ name = "${var.name_prefix}runner-${each.key}", namespace = local.runner_namespace }, length(var.labels) == 0 ? {} : { labels = var.labels })
    spec = merge(contains(local.runner_anthropic_roles, each.key) ? {
      replicas = 2
      strategy = { type = "RollingUpdate" }
      } : local.runner_deployment_defaults, {
      selector = { matchLabels = local.runner_pod_selectors[each.key] }
      template = {
        metadata = {
          labels      = merge(var.labels, local.runner_pod_selectors[each.key])
          annotations = { "runbook.dev/secret-version" = var.runner_secret_versions[each.key] }
        }
        spec = merge(var.control_plane_priority > 0 ? { priorityClassName = local.control_plane_class } : {}, {
          serviceAccountName           = kubernetes_service_account_v1.runner[each.key].metadata[0].name
          automountServiceAccountToken = each.key == "sandbox-ctl"
          enableServiceLinks           = false
          securityContext              = merge(local.runner_pod_security, { fsGroup = 10001 })
          containers = concat([merge({
            name  = each.key
            image = var.runner_image
            # Keep the released env sequence stable. Add entries at the end
            # of the list, outside the sorted map and existing valueFrom entries.
            env = concat(
              [for name, value in local.runner_env[each.key] : { name = name, value = value }],
              each.key == "gateway" ? [{ name = "GATEWAY_SANDBOX_HOST", valueFrom = { fieldRef = { fieldPath = "status.podIP" } } }] : [],
              [for entry in [
                { name = "RUNNER_ANTHROPIC_POD_IP", valueFrom = { fieldRef = { fieldPath = "status.podIP" } } },
                { name = "RUNNER_ANTHROPIC_OWNER", value = "$(RUNNER_ANTHROPIC_POD_IP):${local.runner_services.anthropic.peer}" },
              ] : entry if each.key == "anthropic"],
              # Added in 0.2.6, after every entry released in 0.2.5.
              [for name, value in local.runner_core_env : { name = name, value = value }],
              # Added in 0.3.2, after every entry released in 0.3.1.
              each.key == "sandbox-ctl" ? local.sandbox_ctl_appended_env : [],
              # Added in 0.4.0, after every entry released in 0.3.2.
              contains(local.runner_drain_roles, each.key) ? local.runner_drain_env : []
            )
            securityContext = merge(local.runner_security, { runAsUser = 10001, runAsGroup = 10001 })
            resources = {
              requests = { cpu = "250m", memory = "512Mi", "ephemeral-storage" = "1Gi" }
              limits   = { cpu = "500m", memory = "1Gi", "ephemeral-storage" = "1Gi" }
            }
            volumeMounts = [
              { name = "process-secrets", mountPath = "/runbook/secrets", readOnly = true },
              { name = "tmp", mountPath = "/tmp" }
            ]
            }, {
            for key, value in {
              ports          = [for name, port in local.runner_services[each.key] : { name = name, containerPort = port }]
              readinessProbe = { tcpSocket = { port = "peer" } }
            } : key => value if each.key != "anthropic-sandbox"
          }, contains(local.runner_anthropic_roles, each.key) ? { args = [each.key] } : {})], contains(["api", "vault"], each.key) ? [local.runner_proxy] : [])
          volumes = [
            { name = "tmp", emptyDir = { sizeLimit = "512Mi" } },
            { name = "process-secrets", csi = {
              driver = "secrets-store-gke.csi.k8s.io", readOnly = true
              volumeAttributes = {
                secretProviderClass = kubernetes_manifest.runner_secrets[each.key].manifest.metadata.name
              }
            } }
          ]
          }, local.runner_google_api_host_aliases, length(local.runner_claude_host_aliases) > 0 && contains(local.runner_anthropic_upstream_roles, each.key) ? {
          hostAliases = concat(local.runner_google_api_host_aliases.hostAliases, local.runner_claude_host_aliases)
          } : {}, contains(local.runner_drain_roles, each.key) ? {
          terminationGracePeriodSeconds = var.runner_drain_grace_seconds + 90
        } : {})
      }
    })
  }
}

resource "kubernetes_service_v1" "runner" {
  for_each = setsubtract(local.runner_processes, toset(["anthropic-sandbox"]))
  metadata {
    labels    = local.additional_labels
    name      = "${var.name_prefix}runner-${each.key}"
    namespace = local.runner_namespace
  }
  spec {
    selector = local.runner_pod_selectors[each.key]
    # A draining sandbox controller or gateway still serves its running
    # sandboxes. With one Recreate replica there is no ready endpoint during
    # the drain, so keep the terminating pod routable.
    publish_not_ready_addresses = contains(["sandbox-ctl", "gateway"], each.key)
    dynamic "port" {
      for_each = local.runner_services[each.key]
      content {
        name        = port.key
        port        = port.value
        target_port = port.value
      }
    }
  }
}

output "runner_api_url" {
  description = "Exact Service URL to use for one-time core registration."
  value       = var.runner_enabled ? local.runner_api_url : null
}


check "runner_oauth_https" {
  assert {
    condition     = !var.runner_enabled || var.ingress_enabled
    error_message = "OAuth MCP discovery and callbacks require an HTTPS core origin. This runner install uses HTTP because ingress_enabled is false. Enable managed-certificate ingress or configure a private HTTPS origin for OAuth testing as documented in the module README."
  }
}

resource "kubernetes_network_policy_v1" "runner_registry_resolution" {
  count = var.runner_enabled && var.network_policies && length(var.runner_registry_https_cidrs) > 0 ? 1 : 0
  metadata {
    name      = "${var.name_prefix}runner-registry-resolution"
    namespace = local.runner_namespace
    labels    = local.additional_labels
  }
  spec {
    pod_selector {
      match_labels = { "runbook.dev/process" = "api" }
    }
    policy_types = ["Egress"]
    egress {
      dynamic "to" {
        for_each = var.runner_registry_https_cidrs
        content {
          ip_block {
            cidr = to.value
          }
        }
      }
      ports {
        protocol = "TCP"
        port     = "443"
      }
    }
  }
}
