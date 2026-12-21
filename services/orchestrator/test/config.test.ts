import { test } from "node:test";
import assert from "node:assert/strict";
import { loadConfig, resolveRedis } from "../src/config.ts";
import { RestGitLabClient } from "@cavix/orchestrator";

// Compose files and hosting dashboards pass a variable nobody filled in as "",
// not as absent. Reading that as a value pointed GitLab at the empty string.

test("an empty variable means the default, not an empty value", () => {
  const cfg = loadConfig({ CAVIX_LLM_PROVIDER: "", CAVIX_LLM_MODEL: "", CAVIX_GITHUB_API: "", CAVIX_STREAM_KEY: "" });
  assert.equal(cfg.gateway.fallback?.provider, "anthropic");
  assert.notEqual(cfg.gateway.fallback?.model, "");
  assert.equal(cfg.github.baseUrl, "https://api.github.com");
  assert.equal(cfg.stream, "cavix:reviewjobs");
  const gitlab = new RestGitLabClient({ tokens: { token: async () => "t" }, baseUrl: "" });
  assert.equal(gitlab.webUrl, "https://gitlab.com");
});

test("redis is found under either service's spelling", () => {
  assert.deepEqual([resolveRedis({ CAVIX_REDIS_ADDR: "queue:6400" }).host, resolveRedis({ CAVIX_REDIS_ADDR: "queue:6400" }).port], ["queue", 6400]);
  assert.equal(resolveRedis({ CAVIX_REDIS_HOST: "a", CAVIX_REDIS_ADDR: "b:1" }).host, "a");
  assert.equal(resolveRedis({}).host, "127.0.0.1");
});

test("air-gapped, every workspace uses the operator's own model", () => {
  const cfg = loadConfig({ CAVIX_AIRGAPPED: "true", CAVIX_LLM_PROVIDER: "anthropic", CAVIX_LLM_MODEL: "llama-3.1-70b-instruct", ANTHROPIC_API_KEY: "sk-ant" });
  assert.deepEqual(cfg.gateway.fallback, { provider: "selfhosted", apiKey: "local", model: "llama-3.1-70b-instruct" });
});
