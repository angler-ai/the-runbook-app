{{- define "runbook.coreEnv" -}}
{{- $core := .Values.core -}}
{{ include "runbook.coreDbEnv" (dict "root" . "migrate" false) }}
- {name: RUNBOOK_LISTEN_ADDR, value: '0.0.0.0:8080'}
- {name: RUNBOOK_ORIGIN, value: {{ $core.origin | quote }}}
- {name: RUNBOOK_MIGRATE_ON_START, value: "false"}
{{- if $core.enableV06Formats }}
- {name: RUNBOOK_ENABLE_V06_FORMATS, value: "1"}
{{- end }}
{{- if $core.enableV07Formats }}
- {name: RUNBOOK_ENABLE_V07_FORMATS, value: "1"}
{{- end }}
{{- with .Values.observability.otlp.endpoint }}
- {name: OTEL_EXPORTER_OTLP_ENDPOINT, value: {{ . | quote }}}
{{- end }}
- {name: RUNBOOK_AUTH_CLI_LINKS, value: {{ $core.auth.cliLinks | quote }}}
- {name: RUNBOOK_AUTH_METHODS, value: {{ $core.auth.methods | quote }}}
- {name: RUNBOOK_AUTH_ALLOWED_DOMAINS, value: {{ $core.auth.allowedDomains | quote }}}
- {name: RUNBOOK_TRUSTED_PROXIES, value: {{ $core.trustedProxies | quote }}}
- {name: RUNBOOK_DATABASE_POOL_SIZE, value: {{ $core.databasePoolSize | quote }}}
- {name: RUNBOOK_AUTH_DATABASE_POOL_SIZE, value: {{ $core.authDatabasePoolSize | quote }}}
- {name: RUNBOOK_SHUTDOWN_TIMEOUT_SECS, value: {{ $core.shutdownTimeoutSeconds | quote }}}
{{- range $key := list "RUNBOOK_AUTH_SECRET" "RUNBOOK_WEBHOOK_SECRET_KEY" }}
{{ include "runbook.secretEnv" (dict "env" $key "ref" (dict "name" $core.keysSecret "key" $key)) }}
{{- end }}
{{- with $core.auth.smtp }}
{{ include "runbook.secretEnv" (dict "env" "RUNBOOK_SMTP_URL" "ref" .url) }}
- {name: RUNBOOK_SMTP_FROM, value: {{ .from | quote }}}
{{- end }}
{{- with $core.userContentOrigin }}
- {name: RUNBOOK_USERCONTENT_ORIGIN, value: {{ . | quote }}}
- {name: RUNBOOK_USERCONTENT_LISTEN_ADDR, value: '0.0.0.0:8081'}
{{ include "runbook.secretEnv" (dict "env" "RUNBOOK_UPLOAD_SIGNING_KEY" "ref" (dict "name" $core.keysSecret "key" "RUNBOOK_UPLOAD_SIGNING_KEY")) }}
{{- end }}
{{- if .Values.runner.enabled }}
- {name: RUNBOOK_RUNNER_PRIVATE_NETWORKS, value: "true"}
- {name: RUNBOOK_RUNNER_PRIVATE_URL, value: {{ include "runbook.url" (dict "root" . "role" "api" "port" 8090) | quote }}}
{{- end }}
{{- end -}}
