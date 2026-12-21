{{- define "cavix.labels" -}}
app.kubernetes.io/part-of: cavix
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ .Chart.Name }}-{{ .Chart.Version }}
{{- end -}}

{{/* Container hardening. Satisfies the "restricted" Pod Security Standard. */}}
{{- define "cavix.securityContext" -}}
runAsNonRoot: true
allowPrivilegeEscalation: false
readOnlyRootFilesystem: {{ .Values.podSecurity.readOnlyRootFilesystem }}
capabilities:
  drop: ["ALL"]
seccompProfile:
  type: {{ .Values.podSecurity.seccompProfile }}
{{- end -}}

{{- define "cavix.pullSecrets" -}}
{{- with .Values.image.pullSecret }}
imagePullSecrets:
  - name: {{ . }}
{{- end }}
{{- end -}}

{{/* One environment variable read from the shared secret.
     Call with (list . "NAME" true) for a required key, false for an optional one. */}}
{{- define "cavix.secretEnv" -}}
{{- $root := index . 0 -}}
- name: {{ index . 1 }}
  valueFrom:
    secretKeyRef:
      name: {{ $root.Values.secretName }}
      key: {{ index . 1 }}
      {{- if not (index . 2) }}
      optional: true
      {{- end }}
{{- end -}}

{{- define "cavix.modelUrl" -}}
{{- if .Values.model.url -}}
{{ .Values.model.url }}
{{- else -}}
http://{{ .Values.model.service }}.{{ .Release.Namespace }}.svc.cluster.local:{{ .Values.model.port }}
{{- end -}}
{{- end -}}

{{- define "cavix.controlPlaneUrl" -}}
http://cavix-control-plane.{{ .Release.Namespace }}.svc.cluster.local:{{ .Values.controlPlane.port }}
{{- end -}}

{{- define "cavix.publicUrl" -}}
{{- if .Values.publicUrl -}}
{{ .Values.publicUrl }}
{{- else if .Values.ingress.host -}}
{{ if .Values.ingress.tlsSecretName }}https{{ else }}http{{ end }}://{{ .Values.ingress.host }}
{{- end -}}
{{- end -}}
