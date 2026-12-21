export * from "./sandbox.ts";
export { LocalSandboxBackend } from "./local.ts";
export { FakeSandboxBackend, type ExecResponder } from "./fake.ts";
export { DockerSandboxBackend, dockerAvailable, containerPath } from "./docker.ts";
export { CloudflareSandboxBackend, type CloudflareSandboxOptions } from "./cloudflare.ts";
export { shallowClone, type ShallowCloneOptions } from "./clone.ts";

import type { SandboxBackend } from "./sandbox.ts";
import { LocalSandboxBackend } from "./local.ts";
import { DockerSandboxBackend } from "./docker.ts";

// Backend factory — config over hardcode. CAVIX_SANDBOX_BACKEND selects the
// implementation; the rest of Cavix only sees the SandboxBackend port.
export function selectBackend(
  name: string = process.env.CAVIX_SANDBOX_BACKEND ?? "docker",
  warn: (m: string) => void = () => {},
): SandboxBackend {
  switch (name) {
    case "local":
      return new LocalSandboxBackend(warn);
    case "docker":
      return new DockerSandboxBackend(warn);
    case "cloudflare":
      // It needs a Workers environment binding, which an environment variable
      // cannot carry, so it is constructed by the Worker that holds one.
      throw new Error("the cloudflare sandbox backend cannot be selected by name: construct CloudflareSandboxBackend({ env }) inside a Worker");
    default:
      throw new Error(`unknown sandbox backend "${name}" (use local|docker)`);
  }
}
