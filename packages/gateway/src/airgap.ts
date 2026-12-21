import { Gateway, type GatewayLogger } from "./gateway.ts";
import { createGuardedFetch, type EgressPolicy } from "./egress.ts";
import { SelfHostedProvider } from "./providers/selfhosted.ts";
import type { GatewayConfigData } from "./config.ts";

// Build a fully air-gapped gateway: the ONLY provider is the in-cluster
// self-hosted model, reached through an EgressGuard whose allowlist contains just
// that model host. Any code path that tries to reach a cloud LLM (or any other
// external host) throws EgressBlockedError. This is the gateway half of the
// air-gap guarantee; the NetworkPolicy is the kernel half.

export interface AirgapGatewayOptions {
  /** In-cluster model endpoint, e.g. http://cavix-model.cavix.svc.cluster.local:8000 */
  modelBaseUrl: string;
  model: string;
  /** Extra hosts to permit (e.g. an in-cluster Qdrant). Model host added automatically. */
  extraAllowedHosts?: string[];
  fetchImpl?: typeof fetch;
  logger?: GatewayLogger;
}

export interface AirgapGateway {
  gateway: Gateway;
  /** The guarded fetch — reuse it for every other outbound (platforms/SCM/embeddings). */
  guardedFetch: typeof fetch;
  policy: EgressPolicy;
}

export function createAirgappedGateway(opts: AirgapGatewayOptions): AirgapGateway {
  const host = new URL(opts.modelBaseUrl).hostname;
  const policy: EgressPolicy = { allowedHosts: [host, ...(opts.extraAllowedHosts ?? [])] };
  const guardedFetch = createGuardedFetch(policy, opts.fetchImpl);

  const provider = new SelfHostedProvider({ baseUrl: opts.modelBaseUrl, fetchImpl: guardedFetch });
  const config: GatewayConfigData = {
    orgs: {},
    fallback: { provider: "selfhosted", apiKey: process.env.CAVIX_LOCAL_MODEL_TOKEN ?? "local", model: opts.model },
  };
  const gateway = new Gateway({
    providers: new Map([["selfhosted", provider]]),
    config,
    pricing: { [opts.model]: { inputPerMTok: 0, outputPerMTok: 0 } }, // local compute, no per-token cost
    logger: opts.logger,
  });
  return { gateway, guardedFetch, policy };
}

/**
 * The hosts a deployment may reach, read from its own configuration.
 *
 * Every host here is one an operator typed: the model, the control-plane, their
 * own GitHub Enterprise, GitLab, Bitbucket or Azure DevOps Server. The public
 * defaults are NOT added when a variable is unset, because "unset means
 * gitlab.com" is exactly what an air-gapped install must not do.
 */
export function airgapPolicyFromEnv(env: Record<string, string | undefined> = process.env): EgressPolicy {
  const hosts = new Set<string>();
  for (const name of [
    "CAVIX_SELFHOSTED_URL",
    "CAVIX_CONTROL_PLANE_URL",
    "CAVIX_GITHUB_API",
    "CAVIX_GITLAB_URL",
    "CAVIX_BITBUCKET_SERVER_URL",
    "CAVIX_AZURE_URL",
  ]) {
    const value = env[name];
    if (!value) continue;
    try {
      hosts.add(new URL(value).hostname);
    } catch {
      throw new Error(`${name} is not a URL`);
    }
  }
  for (const h of (env.CAVIX_EGRESS_ALLOW ?? "").split(",")) if (h.trim()) hosts.add(h.trim());
  return { allowedHosts: [...hosts] };
}

/**
 * Put the guard in front of every request this process makes.
 *
 * `CAVIX_AIRGAPPED=true` is the switch, and null means it is off. The global
 * `fetch` itself is replaced, before anything is constructed, rather than a
 * guarded copy being handed to each client: a client added next year that
 * reaches for `fetch` is then guarded too, instead of being the one that was
 * forgotten. An allowlist naming a public host is the operator's own choice and
 * is reported at startup, so it is a line in the log rather than a surprise.
 */
export function enforceAirgap(env: Record<string, string | undefined> = process.env): EgressPolicy | null {
  if (env.CAVIX_AIRGAPPED !== "true") return null;
  const policy = airgapPolicyFromEnv(env);
  globalThis.fetch = createGuardedFetch(policy, globalThis.fetch);
  return policy;
}
