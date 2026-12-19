import { test } from "node:test";
import assert from "node:assert/strict";
import { LocalSandboxBackend } from "../src/local.ts";

// The local backend runs untrusted pull-request code and model-written tests
// on the orchestrator's own host. It used to hand them a copy of the
// orchestrator's environment: the GitHub App key, every model key, the DB URL.

test("sandboxed code cannot read the host's secrets", async () => {
  process.env.CAVIX_TEST_SECRET = "ghp_should_never_leak";
  try {
    const sbx = await new LocalSandboxBackend().provision({ network: "none", limits: { timeoutMs: 10_000 } });
    try {
      await sbx.writeFile("probe.mjs", "console.log(JSON.stringify(process.env));");
      const r = await sbx.exec(process.execPath, ["probe.mjs"]);
      assert.equal(r.code, 0, r.stderr);
      const env = JSON.parse(r.stdout) as Record<string, string>;
      assert.equal(env.CAVIX_TEST_SECRET, undefined);
      assert.ok(env.PATH, "PATH is kept so tools can be found");
      assert.equal(env.HOME, sbx.workdir, "caches go inside the sandbox, not the host's home");
    } finally {
      await sbx.destroy();
    }
  } finally {
    delete process.env.CAVIX_TEST_SECRET;
  }
});

test("a timeout kills what the test started, not only the test", async () => {
  const sbx = await new LocalSandboxBackend().provision({ network: "none", limits: { timeoutMs: 1_000 } });
  try {
    await sbx.writeFile("hang.mjs", "setInterval(() => {}, 1000);");
    const r = await sbx.exec(process.execPath, ["hang.mjs"]);
    assert.equal(r.timedOut, true);
  } finally {
    await sbx.destroy();
  }
});
