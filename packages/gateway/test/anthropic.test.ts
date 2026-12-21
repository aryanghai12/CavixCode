import { test } from "node:test";
import assert from "node:assert/strict";
import { AnthropicProvider } from "@cavix/gateway";

// Hermetic test of the real provider via an injected fetch — proves the wire
// contract (endpoint, BYOK header, body shape) and response parsing without a
// network call or a real key.

test("AnthropicProvider: sends BYOK key + parses Messages API response", async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];

  const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const body = {
      id: "msg_123",
      model: "claude-sonnet-4-6",
      content: [{ type: "text", text: "hello world" }],
      usage: { input_tokens: 11, output_tokens: 3 },
    };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;

  const provider = new AnthropicProvider({ fetchImpl: fakeFetch });
  const res = await provider.complete(
    { model: "claude-sonnet-4-6", messages: [{ role: "user", content: "hi" }], maxTokens: 64 },
    "sk-byok-key",
  );

  assert.equal(res.text, "hello world");
  assert.equal(res.usage.inputTokens, 11);
  assert.equal(res.usage.outputTokens, 3);
  assert.equal(res.providerRequestId, "msg_123");

  // Wire assertions
  assert.equal(calls.length, 1, "fetch was called once");
  const captured = calls[0];
  assert.match(captured.url, /\/v1\/messages$/);
  const headers = captured.init.headers as Record<string, string>;
  assert.equal(headers["x-api-key"], "sk-byok-key");
  assert.equal(headers["anthropic-version"], "2023-06-01");
  const sentBody = JSON.parse(captured.init.body as string);
  assert.equal(sentBody.model, "claude-sonnet-4-6");
  assert.equal(sentBody.max_tokens, 64);
});

test("AnthropicProvider: surfaces HTTP errors without leaking the key", async () => {
  const fakeFetch = (async () =>
    new Response("rate limited", { status: 429, statusText: "Too Many Requests" })) as unknown as typeof fetch;

  const provider = new AnthropicProvider({ fetchImpl: fakeFetch });
  await assert.rejects(
    () =>
      provider.complete(
        { model: "claude-sonnet-4-6", messages: [{ role: "user", content: "hi" }], maxTokens: 16 },
        "sk-should-not-leak",
      ),
    (err: Error) => {
      assert.match(err.message, /HTTP 429/);
      assert.ok(!err.message.includes("sk-should-not-leak"), "key must not appear in error");
      return true;
    },
  );
});

test("AnthropicProvider: empty key fails closed", async () => {
  const provider = new AnthropicProvider();
  await assert.rejects(
    () => provider.complete({ model: "m", messages: [{ role: "user", content: "x" }], maxTokens: 1 }, ""),
    /api key is empty/,
  );
});

function claudeReply(over: Record<string, unknown> = {}) {
  const bodies: any[] = [];
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(init!.body as string));
    return new Response(
      JSON.stringify({ id: "m", model: bodies.at(-1).model, content: [{ type: "text", text: "ok" }], usage: { input_tokens: 1, output_tokens: 1 }, ...over }),
      { status: 200 },
    );
  }) as unknown as typeof fetch;
  return { p: new AnthropicProvider({ fetchImpl }), bodies };
}
const ask = (model: string) => ({ model, messages: [{ role: "user" as const, content: "hi" }], maxTokens: 100, temperature: 0 });

// Opus 4.7 onwards answer `temperature` with a 400. Cavix's default model is one
// of them, so sending it "for determinism" failed every Claude review.
test("AnthropicProvider: never sends temperature to a model that rejects it", async () => {
  const { p, bodies } = claudeReply();
  for (const m of ["claude-opus-5", "claude-opus-5-5", "claude-sonnet-5", "claude-haiku-5-5", "claude-fable-5-2", "claude-opus-4-8", "claude-opus-4-7", "claude-something-9"]) {
    await p.complete(ask(m), "k");
    assert.ok(!("temperature" in bodies.at(-1)), m);
  }
  for (const m of ["claude-sonnet-4-6", "claude-haiku-4-5", "claude-haiku-4-5-20251001", "claude-opus-4-20250514"]) {
    await p.complete(ask(m), "k");
    assert.equal(bodies.at(-1).temperature, 0, m);
  }
});

test("AnthropicProvider: a model that thinks by default gets room to think AND answer", async () => {
  const { p, bodies } = claudeReply();
  await p.complete(ask("claude-opus-5"), "k");
  assert.ok(bodies.at(-1).max_tokens > 10_000);
  await p.complete(ask("claude-opus-4-8"), "k");
  assert.equal(bodies.at(-1).max_tokens, 100);
});

test("AnthropicProvider: a refusal is an error, not an empty review", async () => {
  const { p } = claudeReply({ content: [], stop_reason: "refusal", stop_details: { category: "cyber" } });
  await assert.rejects(() => p.complete(ask("claude-opus-5"), "k"), /declined this request \(cyber\)/);
});
