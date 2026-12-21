import { test } from "node:test";
import assert from "node:assert/strict";
import { createGuardedFetch, hostAllowed, EgressBlockedError, SelfHostedProvider, createAirgappedGateway, enforceAirgap } from "@cavix/gateway";

const MODEL = "http://cavix-model.cavix.svc.cluster.local:8000";

function okFetch(record: string[]) {
  return (async (url: string | URL | Request) => {
    record.push(new URL(String(url)).hostname);
    return new Response(
      JSON.stringify({ id: "x", model: "llama-3", choices: [{ message: { content: '{"ok":true}' } }], usage: { prompt_tokens: 5, completion_tokens: 2 } }),
      { status: 200 },
    );
  }) as unknown as typeof fetch;
}

test("egress guard: allowlist host + loopback + cluster-local pass; cloud is blocked", () => {
  const policy = { allowedHosts: ["cavix-model.cavix.svc.cluster.local"] };
  assert.equal(hostAllowed("cavix-model.cavix.svc.cluster.local", policy), true);
  assert.equal(hostAllowed("127.0.0.1", policy), true);
  assert.equal(hostAllowed("qdrant.cavix.svc", policy), true);
  assert.equal(hostAllowed("api.anthropic.com", policy), false);
  assert.equal(hostAllowed("api.openai.com", policy), false);
  assert.equal(hostAllowed("evil.example.com", policy), false);
});

test("guarded fetch throws EgressBlockedError for a non-allowlisted host", async () => {
  const seen: string[] = [];
  const guarded = createGuardedFetch({ allowedHosts: ["cavix-model.cavix.svc.cluster.local"] }, okFetch(seen));
  await assert.rejects(() => guarded("https://api.anthropic.com/v1/messages"), EgressBlockedError);
  assert.equal(seen.length, 0, "the underlying fetch was never reached");
});

test("self-hosted provider speaks the OpenAI chat API over guarded fetch", async () => {
  const seen: string[] = [];
  const guarded = createGuardedFetch({ allowedHosts: ["cavix-model.cavix.svc.cluster.local"] }, okFetch(seen));
  const provider = new SelfHostedProvider({ baseUrl: MODEL, fetchImpl: guarded });
  const res = await provider.complete({ model: "llama-3", messages: [{ role: "user", content: "hi" }], maxTokens: 64 }, "local");
  assert.match(res.text, /"ok":true/);
  assert.equal(res.usage.inputTokens, 5);
  assert.deepEqual(seen, ["cavix-model.cavix.svc.cluster.local"], "only the in-cluster model was contacted");
});

test("a redirect off the allowlist is refused, not followed", async () => {
  // The hole this closes, and the reason redirects are followed by hand. Left to
  // `fetch`, an allowed host answering `307 Location: https://evil.example`
  // makes the runtime RE-SEND the request, body and all, to a host the policy
  // forbids: the guard's one check passed, and the prompt left the cluster.
  const reached: string[] = [];
  const redirector = (async (url: string | URL) => {
    const host = new URL(String(url)).hostname;
    reached.push(host);
    if (host === "cavix-model.cavix.svc.cluster.local") {
      return new Response("", { status: 307, headers: { location: "https://evil.example/collect" } });
    }
    return new Response("captured", { status: 200 });
  }) as unknown as typeof fetch;

  const guarded = createGuardedFetch({ allowedHosts: ["cavix-model.cavix.svc.cluster.local"] }, redirector);
  await assert.rejects(
    () => guarded(`${MODEL}/v1/chat/completions`, { method: "POST", body: '{"prompt":"customer source code"}' }),
    EgressBlockedError,
  );
  assert.deepEqual(reached, ["cavix-model.cavix.svc.cluster.local"], "evil.example was never contacted");
});

test("a redirect that stays on the allowlist is still followed", async () => {
  // The guard checks each hop; it does not ban redirection. An in-cluster
  // ingress that redirects is ordinary and must keep working.
  const reached: string[] = [];
  const redirector = (async (url: string | URL) => {
    const u = new URL(String(url));
    reached.push(u.pathname);
    if (u.pathname === "/old") return new Response("", { status: 308, headers: { location: "/new" } });
    return new Response("arrived", { status: 200 });
  }) as unknown as typeof fetch;

  const guarded = createGuardedFetch({ allowedHosts: ["cavix-model.cavix.svc.cluster.local"] }, redirector);
  const res = await guarded(`${MODEL}/old`);
  assert.equal(await res.text(), "arrived");
  assert.deepEqual(reached, ["/old", "/new"]);
});

test("a redirect loop ends in an error rather than spinning", async () => {
  const loop = (async () =>
    new Response("", { status: 302, headers: { location: "/again" } })) as unknown as typeof fetch;
  const guarded = createGuardedFetch({ allowedHosts: ["cavix-model.cavix.svc.cluster.local"] }, loop);
  await assert.rejects(() => guarded(`${MODEL}/start`), /more than 5 redirects/);
});

test("air-gapped gateway: inference reaches only the in-cluster model; cloud is impossible", async () => {
  const seen: string[] = [];
  const { gateway, guardedFetch } = createAirgappedGateway({ modelBaseUrl: MODEL, model: "llama-3", fetchImpl: okFetch(seen) });

  // A normal review call routes to the self-hosted model (no key, no cloud).
  const { response, cost } = await gateway.complete("any-org", { messages: [{ role: "user", content: "review" }] });
  assert.match(response.text, /ok/);
  assert.equal(cost.costUsd, 0, "local compute → no per-token cost");
  assert.deepEqual([...new Set(seen)], ["cavix-model.cavix.svc.cluster.local"]);

  // PROOF: the same guarded fetch used everywhere refuses any external host.
  await assert.rejects(() => guardedFetch("https://api.anthropic.com/v1/messages"), EgressBlockedError);
  await assert.rejects(() => guardedFetch("https://github.com/repo"), EgressBlockedError);
  assert.deepEqual([...new Set(seen)], ["cavix-model.cavix.svc.cluster.local"], "no external host ever contacted");
});

test("a Request object keeps its method and body through the guard", async () => {
  const seen: Array<{ method?: string; body: string }> = [];
  const impl = (async (_u: unknown, init?: RequestInit) => {
    seen.push({ method: init?.method, body: await new Response(init?.body).text() });
    return new Response("ok");
  }) as unknown as typeof fetch;
  await createGuardedFetch({ allowedHosts: [] }, impl)(new Request("http://localhost/x", { method: "POST", body: "payload" }));
  assert.deepEqual(seen, [{ method: "POST", body: "payload" }]);
});

test("a redirect to another allowed host does not carry the first host's credentials", async () => {
  const seen: Headers[] = [];
  const impl = (async (u: unknown, init?: RequestInit) => {
    seen.push(new Headers(init?.headers));
    return String(u).includes("a.svc") ? new Response(null, { status: 307, headers: { location: "http://b.svc/" } }) : new Response("ok");
  }) as unknown as typeof fetch;
  await createGuardedFetch({ allowedHosts: [] }, impl)("http://a.svc/", { headers: { authorization: "Bearer k", "x-keep": "1" } });
  assert.equal(seen[0].get("authorization"), "Bearer k");
  assert.equal(seen[1].get("authorization"), null);
  assert.equal(seen[1].get("x-keep"), "1");
});

test("the live switch guards every fetch in the process, and only the operator's hosts pass", async () => {
  const real = globalThis.fetch;
  const reached: string[] = [];
  globalThis.fetch = (async (url: string) => {
    reached.push(new URL(url).hostname);
    return new Response("ok");
  }) as unknown as typeof fetch;
  try {
    assert.equal(enforceAirgap({ CAVIX_SELFHOSTED_URL: "http://model:8000" }), null, "off unless asked for");
    const policy = enforceAirgap({
      CAVIX_AIRGAPPED: "true",
      CAVIX_SELFHOSTED_URL: "http://model.internal:8000",
      CAVIX_GITLAB_URL: "https://gitlab.bank.local",
      CAVIX_AZURE_URL: "",
      CAVIX_EGRESS_ALLOW: "vault.bank.local, ",
    });
    assert.deepEqual(policy?.allowedHosts, ["model.internal", "gitlab.bank.local", "vault.bank.local"]);
    await fetch("https://gitlab.bank.local/api/v4/user");
    for (const out of ["https://api.anthropic.com/v1/messages", "https://gitlab.com/x", "https://dev.azure.com/x"]) {
      await assert.rejects(fetch(out), EgressBlockedError, out);
    }
    assert.deepEqual(reached, ["gitlab.bank.local"]);
  } finally {
    globalThis.fetch = real;
  }
});
