import { test } from "node:test";
import assert from "node:assert/strict";
import { SecretScanner } from "../src/secrets.ts";
import { looksLikeRealSecret } from "../src/secrets.ts";

// The generic key pattern matched `apiKey: "byok-acme-DEMO"` in a demo file and
// Cavix posted it as a high-severity leaked secret on a pull request that never
// touched that line. Placeholders, fixtures and env lookups are not leaks.

test("placeholders, demo values and fixture paths are not reported as secrets", async () => {
  const files = [
    { path: "services/orchestrator/src/demo.ts", content: 'const c = { apiKey: "byok-acme-DEMO-0000" };\n' },
    { path: "src/config.ts", content: 'const token = "your-api-token-here-please";\n' },
    { path: "src/config.ts", content: 'const secret = "changeme-changeme-changeme";\n' },
    { path: "test/fixtures/keys.ts", content: 'const api_key = "q8Z1kP0xV7rT3mN9bW2c";\n' },
    { path: "src/env.ts", content: 'const password = "${process.env.DB_PASSWORD}";\n' },
  ];
  const out = await new SecretScanner().run(files);
  assert.deepEqual(out, []);
});

test("a random-looking credential in application code is still reported", async () => {
  const out = await new SecretScanner().run([
    { path: "src/billing/client.ts", content: 'const api_key = "q8Z1kP0xV7rT3mN9bW2cL5aY";\n' },
  ]);
  assert.equal(out.length, 1);
  assert.equal(out[0].ruleId, "secret/generic-api-key");
});

test("provider-shaped keys are reported whatever the path, because their shape is the proof", async () => {
  const out = await new SecretScanner().run([
    { path: "docs/example.md", content: "AKIAABCDEFGHIJKLMNOP\n" },
  ]);
  assert.equal(out.length, 1);
  assert.equal(out[0].ruleId, "secret/aws-access-key-id");
});

test("looksLikeRealSecret needs length, variety and entropy", () => {
  assert.equal(looksLikeRealSecret('token = "aaaaaaaaaaaaaaaaaaaa"', "src/a.ts"), false);
  assert.equal(looksLikeRealSecret('token = "short1A"', "src/a.ts"), false);
  assert.equal(looksLikeRealSecret('token = "Zx9q-Lm2P-vB7k-Wt4r"', "src/a.ts"), true);
});
