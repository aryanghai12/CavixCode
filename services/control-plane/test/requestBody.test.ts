import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { createControlPlane, InMemoryStore } from "@cavix/control-plane";

// A body the client got wrong is answered as the client's error. It used to be
// a 500, and `null` as a body crashed the route reading `body.email` off it.

async function withServer(fn: (base: string) => Promise<void>) {
  const server = createControlPlane(new InMemoryStore());
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

const raw = (base: string, body: string) =>
  fetch(`${base}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body });

test("malformed JSON is a 400, not a 500", async () => {
  await withServer(async (base) => {
    const res = await raw(base, "{not json");
    assert.equal(res.status, 400);
    assert.match(((await res.json()) as { error: string }).error, /invalid JSON body/);
  });
});

test("a JSON body that is not an object is a 400, not a crash", async () => {
  await withServer(async (base) => {
    for (const body of ["null", "[1,2]", '"login"', "42"]) {
      const res = await raw(base, body);
      assert.equal(res.status, 400, body);
      assert.match(((await res.json()) as { error: string }).error, /must be a JSON object/);
    }
  });
});
