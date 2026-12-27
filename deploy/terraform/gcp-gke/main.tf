provider "google" {
  project = var.project_id
  region  = var.region
}

provider "google-beta" {
  project = var.project_id
  region  = var.region
}

locals {
  additional_labels   = length(var.labels) == 0 ? null : var.labels
  cluster_name        = "${var.create_cluster ? var.name_prefix : ""}${var.cluster_name}"
  sql_instance_name   = "${var.name_prefix}${var.sql_instance_name}"
  core_namespace_name = "${var.name_prefix}runbook"
  core_service_name   = "${var.name_prefix}runbook"
  core_ksa_name       = "${var.name_prefix}runbook-ksa"
  core_service_url    = "http://${local.core_service_name}.${local.core_namespace_name}.svc.cluster.local:8080"
  core_origin         = var.ingress_enabled ? "https://${var.app_domain}" : local.core_service_url

  cluster_location = var.cluster_location != "" ? var.cluster_location : var.region
  cluster_endpoint = var.create_cluster ? google_container_cluster.autopilot[0].endpoint : data.google_container_cluster.existing[0].endpoint
  # The computed master_auth block can still be empty during a targeted plan.
  cluster_auth    = var.create_cluster ? google_container_cluster.autopilot[0].master_auth : data.google_container_cluster.existing[0].master_auth
  cluster_ca_cert = one([for auth in local.cluster_auth : base64decode(auth.cluster_ca_certificate)])
}

provider "kubernetes" {
  host                   = "https://${local.cluster_endpoint}"
  cluster_ca_certificate = local.cluster_ca_cert

  # Resolve credentials at runtime. A google_client_config data source
  # persists its access token even when only used by the provider.
  exec {
    api_version = "client.authentication.k8s.io/v1beta1"
    command     = "gke-gcloud-auth-plugin"
    args        = ["--use_application_default_credentials"]
  }
}
