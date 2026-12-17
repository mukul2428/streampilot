{{/* Labels every object carries. */}}
{{- define "streampilot.labels" -}}
app.kubernetes.io/part-of: streampilot
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ .Chart.Name }}-{{ .Chart.Version }}
{{- end }}

{{/* Selector of one service's pods. Call with (dict "root" $ "name" $name). */}}
{{- define "streampilot.selector" -}}
app.kubernetes.io/instance: {{ .root.Release.Name }}
app.kubernetes.io/name: {{ .name }}
{{- end }}

{{/* "<registry>/streampilot/<name>:<tag>", or "streampilot/<name>:<tag>" for local images. */}}
{{- define "streampilot.image" -}}
{{- $image := .root.Values.image -}}
{{- if $image.registry -}}{{ $image.registry }}/{{- end -}}
streampilot/{{ .name }}:{{ $image.tag }}
{{- end }}

{{/*
Env entries from a map of plain values, then a map of env name -> Secret key. Empty and null
values are left out, so an override can drop a default with `KEY: null`.
Call with (dict "root" $ "env" $env "secretEnv" $secretEnv).
*/}}
{{- define "streampilot.env" -}}
{{- range $key, $value := .env }}
{{- if not (or (kindIs "invalid" $value) (eq (toString $value) "")) }}
- name: {{ $key }}
  value: {{ $value | toString | quote }}
{{- end }}
{{- end }}
{{- range $key, $secretKey := .secretEnv }}
- name: {{ $key }}
  valueFrom:
    secretKeyRef:
      name: {{ $.root.Values.secretName }}
      key: {{ $secretKey }}
{{- end }}
{{- end }}
