{{- define "runbook.dnsEgress" -}}
- to:
    {{- toYaml .Values.network.dns | nindent 4 }}
  ports: [{port: 53, protocol: UDP}, {port: 53, protocol: TCP}]
{{- end -}}

{{- define "runbook.dbEgress" -}}
- to:
    {{- toYaml .Values.network.database | nindent 4 }}
  ports: [{port: 5432, protocol: TCP}]
{{- end -}}

{{- define "runbook.dnsDbEgress" -}}
{{ include "runbook.dnsEgress" . }}
{{ include "runbook.dbEgress" . }}
{{- end -}}

{{- define "runbook.migrationPolicy" -}}
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: {{ include "runbook.fullname" .root }}-{{ .role }}
  namespace: {{ .root.Release.Namespace }}
  annotations:
    helm.sh/hook: {{ ternary "pre-install" "pre-install,pre-upgrade" (default false .installOnly) }}
    helm.sh/hook-weight: "-30"
    helm.sh/hook-delete-policy: before-hook-creation
spec:
  podSelector:
    matchLabels:
      {{- include "runbook.selector" . | nindent 6 }}
  policyTypes: [Ingress, Egress]
  egress:
    {{- include "runbook.dnsDbEgress" .root | nindent 4 }}
{{- end -}}

{{- define "runbook.otlpEgress" -}}
{{- with .Values.observability.otlp }}
{{- if .endpoint }}
- to:
    {{- toYaml .peers | nindent 4 }}
  ports: [{port: {{ .port }}, protocol: TCP}]
{{- end }}
{{- end }}
{{- end -}}

{{- define "runbook.listenerPorts" -}}
- {protocol: TCP, port: 20000, endPort: 29999}
{{- end -}}

{{- define "runbook.sandboxPeer" -}}
namespaceSelector:
  matchLabels:
    kubernetes.io/metadata.name: {{ .Values.runner.sandbox.namespace | quote }}
podSelector:
  matchLabels:
    runbook.dev/sandbox: "true"
    app.kubernetes.io/instance: {{ .Release.Name | quote }}
{{- end -}}
