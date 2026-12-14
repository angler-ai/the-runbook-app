{{- define "runbook.fullname" -}}
{{- $name := printf "%s-runbook" .Release.Name -}}
{{- if gt (len $name) 35 -}}
{{- printf "%s-%s" (trunc 26 $name | trimSuffix "-") (trunc 8 (sha256sum $name)) -}}
{{- else -}}
{{- $name -}}
{{- end -}}
{{- end -}}

{{- define "runbook.selector" -}}
app.kubernetes.io/name: runbook
app.kubernetes.io/instance: {{ .root.Release.Name | quote }}
runbook.dev/process: {{ .role | quote }}
{{- end -}}

{{- define "runbook.url" -}}
{{- printf "http://%s-%s.%s.svc.%s:%v" (include "runbook.fullname" .root) .role .root.Release.Namespace .root.Values.global.clusterDomain .port -}}
{{- end -}}

{{- define "runbook.podSecurity" -}}
runAsNonRoot: true
runAsUser: 10001
runAsGroup: 10001
fsGroup: 10001
seccompProfile:
  type: RuntimeDefault
{{- end -}}

{{- define "runbook.containerSecurity" -}}
allowPrivilegeEscalation: false
readOnlyRootFilesystem: true
capabilities:
  drop: [ALL]
{{- end -}}

{{- define "runbook.secretEnv" -}}
- name: {{ .env }}
  valueFrom:
    secretKeyRef:
      name: {{ .ref.name | quote }}
      key: {{ .ref.key | quote }}
{{- end -}}

{{- define "runbook.podDefaults" -}}
enableServiceLinks: false
securityContext:
  {{- include "runbook.podSecurity" . | nindent 2 }}
{{- with .Values.global.imagePullSecrets }}
imagePullSecrets:
  {{- range . }}
  - name: {{ . | quote }}
  {{- end }}
{{- end }}
{{- end -}}

{{- define "runbook.coreDbEnv" -}}
{{- $db := .root.Values.core.database -}}
{{- include "runbook.secretEnv" (dict "env" "DATABASE_URL" "ref" (ternary (default $db.url $db.directUrl) $db.url .migrate)) }}
{{- with (and (not .migrate) $db.directUrl) }}
{{ include "runbook.secretEnv" (dict "env" "DATABASE_URL_DIRECT" "ref" .) }}
{{- end }}
- name: RUNBOOK_ALLOW_NEWER_SCHEMA
  value: {{ .root.Values.core.allowNewerSchema | quote }}
- name: RUNBOOK_LOG_FORMAT
  value: json
- name: RUST_LOG
  value: {{ .root.Values.observability.logLevel | quote }}
{{- if $db.ca }}
- name: PGSSLROOTCERT
  value: /runbook/db-ca/ca.crt
{{- end }}
{{- end -}}

{{- define "runbook.dbCaVolume" -}}
- name: db-ca
  secret:
    secretName: {{ .name | quote }}
    items:
      - key: {{ .key | quote }}
        path: ca.crt
{{- end -}}

{{- define "runbook.dbCaMount" -}}
- name: db-ca
  mountPath: /runbook/db-ca
  readOnly: true
{{- end -}}

{{- define "runbook.originHost" -}}
{{- regexReplaceAll ":[0-9]+$" (regexReplaceAll "^https?://" . "") "" -}}
{{- end -}}

{{- define "runbook.peer" -}}
namespaceSelector:
  matchLabels:
    kubernetes.io/metadata.name: {{ .root.Release.Namespace | quote }}
podSelector:
  matchLabels:
    {{- include "runbook.selector" . | nindent 4 }}
{{- end -}}

{{- define "runbook.controlPlaneClass" -}}
{{- printf "%s-%s-control-%d" .Release.Namespace (include "runbook.fullname" .) (int .Values.global.controlPlanePriority) -}}
{{- if eq (default "Never" .Values.global.controlPlanePreemptionPolicy) "Never" }}-never{{ end -}}
{{- end -}}

{{- define "runbook.sandboxClass" -}}
{{- if .Values.global.sandboxPriorityClass -}}
{{- .Values.global.sandboxPriorityClass -}}
{{- else if gt (int .Values.global.controlPlanePriority) 0 -}}
{{- include "runbook.policyName" . -}}
{{- end -}}
{{- end -}}
