variable "kubeconfig" {
  type        = string
  default     = "~/.kube/config"
  description = "Path to the kubeconfig for the target cluster."
}
variable "namespace" {
  type    = string
  default = "cavix"
}
variable "air_gapped" {
  type        = bool
  default     = true
  description = "Deny all egress; use the in-cluster self-hosted model only."
}
variable "image_registry" {
  type        = string
  default     = "registry.internal/cavix"
  description = "Private/offline registry holding the cosign-signed Cavix images."
}
variable "image_tag" {
  type    = string
  default = "0.3.0"
}
variable "served_model" {
  type    = string
  default = "llama-3.1-70b-instruct"
}
variable "license_file" {
  type        = string
  default     = ""
  description = "Path to the offline Ed25519-signed license JSON, if you have one."
}
variable "public_url" {
  type        = string
  default     = ""
  description = "The address people open, e.g. https://cavix.bank.local."
}
variable "extra_values" {
  type        = list(string)
  default     = []
  description = "YAML documents merged over the chart's values: ingress, scm hosts, sizes."
}
variable "secrets" {
  type        = map(string)
  sensitive   = true
  description = "DATABASE_URL, CAVIX_REDIS_URL, CAVIX_SESSION_SECRET, CAVIX_SECRET_KEY, CAVIX_INTERNAL_TOKEN, CAVIX_WEBHOOK_SECRET, and the optional keys listed in values.yaml."

  validation {
    condition = alltrue([
      for k in ["DATABASE_URL", "CAVIX_REDIS_URL", "CAVIX_SESSION_SECRET", "CAVIX_SECRET_KEY", "CAVIX_INTERNAL_TOKEN", "CAVIX_WEBHOOK_SECRET"] :
      try(length(var.secrets[k]) > 0, false)
    ])
    error_message = "secrets needs DATABASE_URL, CAVIX_REDIS_URL, CAVIX_SESSION_SECRET, CAVIX_SECRET_KEY, CAVIX_INTERNAL_TOKEN and CAVIX_WEBHOOK_SECRET."
  }
}
