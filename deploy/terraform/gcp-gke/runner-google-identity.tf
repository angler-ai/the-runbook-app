variable "runner_google_identity_targets" {
  description = "Native gateway service accounts and exact project/group/destination token grants. Assign each target only its required provider permissions."
  type = map(object({
    mode = string
    bindings = list(object({
      project_id = string
      group_id   = string
      host       = optional(string)
      url        = optional(string)
      audience   = optional(string)
      scopes     = optional(set(string))
    }))
  }))
  default = {}

  validation {
    condition = alltrue([
      for target in values(var.runner_google_identity_targets) :
      length(target.bindings) > 0 && alltrue([
        for binding in target.bindings :
        binding.project_id != "" && binding.group_id != "" &&
        (target.mode == "access_token" ? (
          binding.host != null && binding.url == null && binding.audience == null && try(length(binding.scopes) > 0, false)
          ) : target.mode == "id_token" ? (
          (binding.host != null) != (binding.url != null) && try(length(binding.audience) > 0, false) && binding.scopes == null
        ) : false)
      ])
    ])
    error_message = "Google identity targets need project/group bindings. Access tokens require a host and scopes. ID tokens require an audience and exactly one host or MCP URL."
  }
}

locals {
  runner_google_identity_targets = var.runner_enabled ? var.runner_google_identity_targets : {}
  runner_google_access_targets = {
    for name, target in local.runner_google_identity_targets : name => target if target.mode == "access_token"
  }
  runner_google_bindings = flatten([
    for name, target in local.runner_google_identity_targets : [
      for binding in target.bindings : merge({
        project_id      = binding.project_id
        group_id        = binding.group_id
        service_account = google_service_account.runner_google_identity[name].email
        mode            = target.mode
      }, { for name, value in binding : name => value if value != null && !contains(["project_id", "group_id"], name) })
    ]
  ])
}

resource "google_service_account" "runner_google_identity" {
  for_each = local.runner_google_identity_targets

  project      = var.project_id
  account_id   = "runbook-google-${substr(sha256("${var.name_prefix}:${each.key}"), 0, 14)}"
  display_name = "Runbook gateway identity ${each.key}"
}

resource "google_project_iam_custom_role" "runner_google_access_token" {
  count = length(local.runner_google_access_targets) > 0 ? 1 : 0

  project     = var.project_id
  role_id     = "runbookGoogleAccess${substr(sha256(var.name_prefix), 0, 8)}"
  title       = "Runbook gateway access token minting"
  permissions = ["iam.serviceAccounts.getAccessToken"]
}

resource "google_service_account_iam_member" "runner_google_identity_minter" {
  for_each = local.runner_google_identity_targets

  service_account_id = google_service_account.runner_google_identity[each.key].name
  role               = each.value.mode == "access_token" ? google_project_iam_custom_role.runner_google_access_token[0].name : "roles/iam.serviceAccountOpenIdTokenCreator"
  member             = "serviceAccount:${google_service_account.runner["vault"].email}"
}

output "runner_google_identity_accounts" {
  description = "Target service accounts to configure as Google identity connections and grant provider access."
  value       = { for name, service_account in google_service_account.runner_google_identity : name => service_account.email }
}
