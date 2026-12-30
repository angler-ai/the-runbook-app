{{- define "runbook.roles" -}}
{{- $roles := list "api" "worker" "sandbox-ctl" "vault" "gateway" -}}
{{- if .Values.runner.anthropic.enabled -}}
{{- $roles = append $roles "anthropic" -}}
{{- if .Values.runner.anthropic.sandboxWorker -}}
{{- $roles = append $roles "anthropic-sandbox" -}}
{{- end -}}
{{- end -}}
{{- toJson $roles -}}
{{- end -}}

{{- define "runbook.ports" -}}
{"api":8094,"worker":8094,"sandbox-ctl":8093,"vault":8091,"gateway":8092,"anthropic":8095}
{{- end -}}

{{- /* Caller -> callee. api -> gateway serves decision probes and assistant streams using a derived token. */ -}}
{{- define "runbook.edges" -}}
{
  "api": ["worker", "vault", "gateway"],
  "worker": ["api", "sandbox-ctl", "vault", "gateway"],
  "sandbox-ctl": ["api", "vault", "gateway"],
  "vault": ["gateway"],
  "gateway": ["api", "vault"],
  "anthropic": ["api", "sandbox-ctl", "vault", "gateway"],
  "anthropic-sandbox": ["api", "vault", "anthropic"]
}
{{- end -}}

{{- define "runbook.sandboxImages" -}}
{{- $images := concat (list .Values.global.images.sandbox) .Values.runner.sandbox.approvedImages -}}
{{- range .Values.global.images.functions -}}
{{- $images = append $images .image -}}
{{- end -}}
{{- toJson (uniq $images) -}}
{{- end -}}

{{- /* Values stored before runner.sandbox.isolation existed (helm upgrade
--reuse-values) lack the key and stay on gVisor. */}}
{{- define "runbook.sandboxIsolation" -}}
{{- $mode := default "gvisor" .Values.runner.sandbox.isolation -}}
{{- if not (has $mode (list "gvisor" "standard")) -}}
{{- fail "runner.sandbox.isolation must be gvisor or standard" -}}
{{- end -}}
{{- $mode -}}
{{- end -}}

{{- define "runbook.policyName" -}}
{{- printf "%s-%s-sandbox" .Release.Namespace (include "runbook.fullname" .) -}}
{{- end -}}

{{- /* Values stored by a release before drainGraceSeconds existed (helm upgrade
--reuse-values) lack the key; fall back to the chart default but keep an
explicit 0. */}}
{{- define "runbook.drainGraceSeconds" -}}
{{- ternary .drainGraceSeconds 60 (and (hasKey . "drainGraceSeconds") (not (kindIs "invalid" .drainGraceSeconds))) | int -}}
{{- end -}}

{{- define "runbook.runnerEnv" -}}
{{- $root := .root -}}
{{- $role := .role -}}
{{- $runner := $root.Values.runner -}}
{{- $ports := include "runbook.ports" $root | fromJson -}}
{{- $edges := include "runbook.edges" $root | fromJson -}}
{{- $roles := include "runbook.roles" $root | fromJsonArray -}}
{{- $origin := ternary $root.Values.core.origin $runner.coreOrigin $root.Values.core.enabled -}}
{{- $vaultCore := ternary (include "runbook.url" (dict "root" $root "role" "core" "port" 8080)) $runner.vaultCoreUrl $root.Values.core.enabled -}}
{{- $install := $runner.enrollment -}}
{{- $native := $install.native -}}
{{- $anthropic := $install.anthropic -}}
{{- $db := $runner.database -}}
{{- $images := $root.Values.global.images -}}
{{- $registry := list (dict "id" $native.runnerId "group_id" $native.groupId "kind" "native" "capacity" $native.capacity
    "worker_url" (include "runbook.url" (dict "root" $root "role" "worker" "port" 8094))) -}}
{{- if $runner.anthropic.enabled -}}
{{- $registry = append $registry (dict "id" $anthropic.runnerId "group_id" $anthropic.groupId "kind" "anthropic" "capacity" $anthropic.capacity) -}}
{{- end -}}
{{- $env := dict "CORE_URL" $origin "RUNNER_CORE_PUBLIC_URL" $origin "RUNNER_ROLE" $role
    "RUNNER_INSECURE_INTERNAL_HTTP" "true" "RUNNER_SANDBOX_BACKEND" "kubernetes"
    "RUNNER_INSTALL_ID" $install.installId "RUNNER_ORG_ID" $install.orgId
    "RUNNER_SECRET_ENV_FILE" "/runbook/secrets/process.json" "RUNBOOK_LOG_LEVEL" $root.Values.observability.logLevel -}}
{{- if hasPrefix "http://" $origin -}}
{{- $_ := set $env "RUNNER_INSECURE_CORE_HTTP" "true" -}}
{{- end -}}
{{- if has $role (list "api" "gateway" "sandbox-ctl" "vault") -}}
{{- $_ := set $env "RUNNER_RUNNERS" (toJson $registry) -}}
{{- else -}}
{{- $_ := set $env "RUNNER_ALLOWED_RUNNER_IDS" $native.runnerId -}}
{{- end -}}
{{- range $target := index $edges $role -}}
{{- if and (has $target $roles) (not (and (eq $role "api") (eq $target "gateway"))) -}}
{{- $key := printf "%s_URL" (upper (replace "-" "_" $target)) -}}
{{- $_ := set $env $key (include "runbook.url" (dict "root" $root "role" $target "port" (index $ports $target))) -}}
{{- end -}}
{{- end -}}
{{- if $root.Values.observability.otlp.endpoint -}}
{{- $_ := set $env "OTEL_EXPORTER_OTLP_ENDPOINT" $root.Values.observability.otlp.endpoint -}}
{{- end -}}
{{- if $runner.coreCA -}}
{{- $_ := set $env "NODE_EXTRA_CA_CERTS" "/runbook/core-ca/ca.crt" -}}
{{- end -}}
{{- if eq $role "api" -}}
{{- $_ := merge $env (dict
    "RUNNER_INTERNAL_LISTEN" "0.0.0.0:8094"
    "RUNNER_DECISION_GATEWAY_URL" (include "runbook.url" (dict "root" $root "role" "gateway" "port" 8092))
    "RUNNER_SANDBOX_IMAGE" $images.sandbox "RUNNER_SANDBOX_APPROVED_IMAGES" (join "," (include "runbook.sandboxImages" $root | fromJsonArray))
    "RUNNER_FUNCTION_IMAGES" (toJson (default (list) $images.functions))
    "RUNNER_RETENTION_LIVE_DAYS" (ternary $runner.retention.liveDays "off" $runner.retention.enabled)
    "RUNNER_RETENTION_ARCHIVE_DAYS" (ternary $runner.retention.archiveDays "off" $runner.retention.enabled)) -}}
{{- if $runner.retention.enabled -}}
{{- $_ := set $env "RUNNER_RETENTION_ARCHIVE_STORE" "/var/lib/runbook/runner-archives" -}}
{{- end -}}
{{- else if eq $role "worker" -}}
{{- $_ := merge $env (dict "RUNNER_ID" $native.runnerId "RUNNER_GROUP_ID" $native.groupId
    "RUNNER_CAPACITY" $native.capacity "RUNNER_SANDBOX_IMAGE" $images.sandbox) -}}
{{- else if eq $role "sandbox-ctl" -}}
{{- with include "runbook.sandboxClass" $root -}}
{{- $_ := set $env "RUNNER_SANDBOX_PRIORITY_CLASS" . -}}
{{- end -}}
{{- $_ := merge $env (dict "RUNNER_SANDBOX_IMAGE" $images.sandbox "RUNNER_SANDBOX_NAMESPACE" $runner.sandbox.namespace
    "RUNNER_SANDBOX_ISOLATION" (include "runbook.sandboxIsolation" $root)
    "RUNNER_SANDBOX_ADMISSION_POLICY" (include "runbook.policyName" $root)
    "RUNNER_SANDBOX_SERVICE_ACCOUNT" (printf "%s-sandbox" (include "runbook.fullname" $root))
    "RUNNER_SANDBOX_LABELS" (toJson (dict "app.kubernetes.io/instance" $root.Release.Name))) -}}
{{- if eq (include "runbook.sandboxIsolation" $root) "gvisor" -}}
{{- $_ := set $env "RUNNER_SANDBOX_RUNTIME_CLASS" $runner.sandbox.runtimeClass -}}
{{- else -}}
{{- with $runner.sandbox.nodeSelector -}}
{{- $_ := set $env "RUNNER_SANDBOX_NODE_SELECTOR" (toJson .) -}}
{{- end -}}
{{- with $runner.sandbox.tolerations -}}
{{- $_ := set $env "RUNNER_SANDBOX_TOLERATIONS" (toJson .) -}}
{{- end -}}
{{- end -}}
{{- else if eq $role "vault" -}}
{{- $_ := merge $env (dict "RUNNER_VAULT_CORE_URL" $vaultCore "RUNNER_KEK_PROVIDER" "local" "RUNNER_KEK_LOCAL_FILE" "/runbook/kek/kek.json") -}}
{{- with $root.Values.integrations.google -}}
{{- if and .enabled .vertexTargets -}}
{{- $_ := set $env "RUNNER_VERTEX_TARGETS" (toJson .vertexTargets) -}}
{{- end -}}
{{- if and .enabled .identityTargets -}}
{{- $_ := set $env "RUNNER_GOOGLE_IDENTITY_TARGETS" (toJson .identityTargets) -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- if has $role (list "anthropic" "anthropic-sandbox") -}}
{{- $_ := set $env "RUNNER_ANTHROPIC_PLATFORM" $runner.anthropic.platform -}}
{{- if eq $runner.anthropic.platform "google-cloud" -}}
{{- $_ := set $env "RUNNER_ANTHROPIC_GOOGLE_PROJECT" $runner.anthropic.googleProject -}}
{{- end -}}
{{- if eq $role "anthropic" -}}
{{- $_ := merge $env (dict "RUNNER_ID" $anthropic.runnerId "RUNNER_GROUP_ID" $anthropic.groupId
    "RUNNER_ANTHROPIC_CAPACITY" $anthropic.capacity "RUNNER_LISTEN" "0.0.0.0:8095" "RUNNER_SANDBOX_IMAGE" $images.sandbox) -}}
{{- end -}}
{{- end -}}
{{- if has $role (list "api" "vault") -}}
{{- $_ := merge $env (dict "RUNNER_DB_POOL_SIZE" $db.poolSize "RUNNER_DB_ROLE_PREFIX" $db.rolePrefix) -}}
{{- end -}}
{{- if has $role (list "worker" "sandbox-ctl" "gateway") -}}
{{- $_ := set $env "RUNNER_DRAIN_GRACE_SECONDS" (include "runbook.drainGraceSeconds" $runner) -}}
{{- end -}}
{{- range $key, $value := $env }}
- name: {{ $key }}
  value: {{ $value | quote }}
{{- end }}
{{- if eq $role "api" }}
{{ include "runbook.secretEnv" (dict "env" "RUNNER_DATABASE_URL" "ref" $db.apiUrl) }}
{{ include "runbook.secretEnv" (dict "env" "RUNNER_SCHEDULER_DATABASE_URL" "ref" $db.schedulerUrl) }}
{{- else if eq $role "vault" }}
{{ include "runbook.secretEnv" (dict "env" "RUNNER_DATABASE_URL" "ref" $db.vaultUrl) }}
{{- else if eq $role "gateway" }}
- name: GATEWAY_SANDBOX_HOST
  valueFrom:
    fieldRef: {fieldPath: status.podIP}
{{- else if and (eq $role "anthropic") (not .retention) }}
- name: RUNNER_ANTHROPIC_POD_IP
  valueFrom:
    fieldRef: {fieldPath: status.podIP}
- name: RUNNER_ANTHROPIC_OWNER
  value: '$(RUNNER_ANTHROPIC_POD_IP):8095'
{{- end }}
{{- end -}}

{{- define "runbook.runnerPod" -}}
{{- $root := .root -}}
{{- $role := .role -}}
{{- $runner := $root.Values.runner -}}
{{- $ports := include "runbook.ports" $root | fromJson -}}
{{- $dbCA := and (has $role (list "api" "vault")) $runner.database.ca -}}
{{- include "runbook.podDefaults" $root }}
serviceAccountName: {{ include "runbook.fullname" $root }}-{{ $role }}
automountServiceAccountToken: {{ eq $role "sandbox-ctl" }}
{{- if .retention }}
restartPolicy: Never
{{- else if has $role (list "worker" "sandbox-ctl" "gateway") }}
{{- /* The drain lets running steps finish; leave time for the final teardown. */}}
terminationGracePeriodSeconds: {{ add (include "runbook.drainGraceSeconds" $runner | int) 90 }}
{{- end }}
{{- if eq $role "vault" }}
initContainers:
  - name: copy-kek
    image: {{ $root.Values.global.images.runner | quote }}
    command: [node, --input-type=module, -e]
    args:
      - |
        import { copyFile, chmod, stat } from 'node:fs/promises';
        import { LocalKek } from '@runbook/runner-vault/kek/local';
        const source = '/runbook/kek-source/kek.json';
        const target = '/runbook/kek/kek.json';
        if ((await stat(source)).size > 1048576) throw new Error('vault keyring exceeds 1 MiB');
        process.umask(0o077);
        await copyFile(source, target);
        await chmod(target, 0o600);
        await LocalKek.open(target);
    securityContext:
      {{- include "runbook.containerSecurity" . | nindent 6 }}
    resources:
      {{- toYaml $runner.resources | nindent 6 }}
    volumeMounts:
      - {name: kek-projection, mountPath: /runbook/kek-source, readOnly: true}
      - {name: kek, mountPath: /runbook/kek}
{{- end }}
containers:
  - name: {{ $role }}
    image: {{ $root.Values.global.images.runner | quote }}
    securityContext:
      {{- include "runbook.containerSecurity" . | nindent 6 }}
    {{- if .retention }}
    args: [anthropic-retention]
    {{- else if hasKey $ports $role }}
    ports:
      - {name: peer, containerPort: {{ index $ports $role }}}
      {{- if eq $role "api" }}
      - {name: core, containerPort: 8090}
      {{- end }}
    readinessProbe:
      tcpSocket: {port: peer}
    {{- end }}
    env:
      {{- include "runbook.runnerEnv" . | nindent 6 }}
      {{- if .retention }}
      - name: RUNNER_RETENTION_LIVE_DAYS
        value: {{ $runner.retention.anthropicDays | quote }}
      {{- end }}
    resources:
      {{- toYaml $runner.resources | nindent 6 }}
    volumeMounts:
      - {name: process-secrets, mountPath: /runbook/secrets, readOnly: true}
      - {name: tmp, mountPath: /tmp}
      {{- if $dbCA }}
      {{- include "runbook.dbCaMount" . | nindent 6 }}
      {{- end }}
      {{- if $runner.coreCA }}
      - {name: core-ca, mountPath: /runbook/core-ca, readOnly: true}
      {{- end }}
      {{- if eq $role "vault" }}
      - {name: kek, mountPath: /runbook/kek, readOnly: true}
      {{- end }}
      {{- if and (eq $role "api") $runner.retention.enabled }}
      - {name: archives, mountPath: /var/lib/runbook/runner-archives}
      {{- end }}
volumes:
  - name: process-secrets
    secret:
      secretName: {{ index $runner.processSecrets $role | quote }}
      defaultMode: 288 # 0440, readable via fsGroup
      items: [{key: process.json, path: process.json}]
  - name: tmp
    emptyDir: {sizeLimit: 512Mi}
  {{- with $dbCA }}
  {{- include "runbook.dbCaVolume" . | nindent 2 }}
  {{- end }}
  {{- with $runner.coreCA }}
  - name: core-ca
    secret:
      secretName: {{ .name | quote }}
      items: [{key: {{ .key | quote }}, path: ca.crt}]
  {{- end }}
  {{- if eq $role "vault" }}
  - name: kek-projection
    secret:
      secretName: {{ $runner.vault.kek.name | quote }}
      defaultMode: 288 # 0440
      items: [{key: {{ $runner.vault.kek.key | quote }}, path: kek.json}]
  - name: kek
    emptyDir: {medium: Memory, sizeLimit: 2Mi}
  {{- end }}
  {{- if and (eq $role "api") $runner.retention.enabled }}
  - name: archives
    persistentVolumeClaim: {claimName: {{ $runner.retention.archivePVC | quote }}}
  {{- end }}
{{- end -}}
