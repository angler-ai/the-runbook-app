# Run only when a Job is created or replaced. The manifest provider strips
# metadata.uid but retains the controller UID on the Job's pod selector.
# Keep the checks independent so each rollout waits for its own migration.
locals {
  migration_environment = {
    GKE_ENDPOINT = local.cluster_endpoint
    GKE_CA       = local.cluster_ca_cert
  }
}

resource "terraform_data" "core_migration" {
  triggers_replace = {
    name = local.core_migration_job.manifest.metadata.name
    uid  = local.core_migration_job.object.spec.selector.matchLabels["batch.kubernetes.io/controller-uid"]
  }

  provisioner "local-exec" {
    interpreter = ["python3"]
    command     = "${path.module}/wait-for-migration.py"
    environment = merge(local.migration_environment, {
      MIGRATION_JOB       = self.triggers_replace.name
      MIGRATION_UID       = self.triggers_replace.uid
      MIGRATION_NAMESPACE = local.core_namespace_name
      MIGRATION_CONTAINER = "runbook-migrate"
      MIGRATION_TIMEOUT   = local.core_migration_job.manifest.spec.activeDeadlineSeconds + 300
    })
  }
}

resource "terraform_data" "runner_migration" {
  count = length(local.runner_migration_jobs)
  triggers_replace = {
    name = local.runner_migration_jobs[count.index].manifest.metadata.name
    uid  = local.runner_migration_jobs[count.index].object.spec.selector.matchLabels["batch.kubernetes.io/controller-uid"]
  }

  provisioner "local-exec" {
    interpreter = ["python3"]
    command     = "${path.module}/wait-for-migration.py"
    environment = merge(local.migration_environment, {
      MIGRATION_JOB       = self.triggers_replace.name
      MIGRATION_UID       = self.triggers_replace.uid
      MIGRATION_NAMESPACE = local.runner_namespace_name
      MIGRATION_CONTAINER = "migrate"
      MIGRATION_TIMEOUT   = local.runner_migration_jobs[count.index].manifest.spec.activeDeadlineSeconds + 300
    })
  }
}
