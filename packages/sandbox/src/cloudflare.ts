import { DEFAULT_LIMITS, type ExecOptions, type ExecResult, type Sandbox, type SandboxBackend, type SandboxSpec } from "./sandbox.ts";
import { containerPath } from "./docker.ts";

// CloudflareSandboxBackend: the managed-cloud alternate to Docker/Firecracker.
// It maps the Sandbox port onto the Cloudflare Sandbox SDK, loaded lazily through
// a non-literal specifier so the type checker and minimal/air-gapped installs do
// not require the SDK. If the SDK is absent it fails with a clear, actionable
// error rather than a build break. (Runtime-untested here — no SDK/network in this
// environment — but wired so the backend is a config switch.)

const SDK = "@cloudflare/sandbox";

interface CfSdk {
  getSandbox(env: unknown, id: string): CfSandboxHandle;
}
interface CfSandboxHandle {
  writeFile(path: string, content: string): Promise<void>;
  readFile(path: string): Promise<{ content: string }>;
  exec(cmd: string): Promise<{ exitCode: number; stdout: string; stderr: string }>;
  destroy?(): Promise<void>;
}

export interface CloudflareSandboxOptions {
  /** The Workers env binding that exposes the Sandbox Durable Object. */
  env: unknown;
}

class CloudflareSandboxInstance implements Sandbox {
  readonly id: string;
  readonly backend = "cloudflare";
  readonly workdir = "/workspace";
  private readonly handle: CfSandboxHandle;

  private readonly defaultTimeout: number;

  constructor(id: string, handle: CfSandboxHandle, timeoutMs: number) {
    this.id = id;
    this.handle = handle;
    this.defaultTimeout = timeoutMs;
  }

  async writeFile(relPath: string, content: string): Promise<void> {
    await this.handle.writeFile(containerPath(this.workdir, relPath), content);
  }
  async readFile(relPath: string): Promise<string> {
    return (await this.handle.readFile(containerPath(this.workdir, relPath))).content;
  }
  async removeFile(relPath: string): Promise<void> {
    // The SDK has no delete primitive, so go through the shell it does expose —
    // which means the path has to be quoted. Paths come from a model-written
    // test filename, so spaces and shell metacharacters are entirely possible.
    await this.handle.exec(`rm -f ${shellQuote(containerPath(this.workdir, relPath))}`);
  }
  async exec(cmd: string, args: string[], opts: ExecOptions = {}): Promise<ExecResult> {
    const start = Date.now();
    // The SDK takes one shell string, so every argument is quoted: a path with a
    // space or a `;` in it is data here, exactly as it is on the other backends.
    const bin = cmd === process.execPath ? "node" : cmd;
    const cwd = opts.cwd ? containerPath(this.workdir, opts.cwd) : this.workdir;
    const env = Object.entries(opts.env ?? {}).map(([k, v]) => shellQuote(`${k}=${v}`));
    const seconds = Math.max(1, Math.ceil((opts.timeoutMs ?? this.defaultTimeout) / 1000));
    const command = ["env", ...env, "timeout", "-s", "KILL", String(seconds), shellQuote(bin), ...args.map(shellQuote)].join(" ");
    const r = await this.handle.exec(`cd ${shellQuote(cwd)} && ${command}`);
    // `timeout -s KILL` reports 137, or 124 where it reports the timeout itself.
    const timedOut = r.exitCode === 124 || r.exitCode === 137;
    return { code: r.exitCode, stdout: r.stdout, stderr: r.stderr, timedOut, durationMs: Date.now() - start };
  }
  async destroy(): Promise<void> {
    await this.handle.destroy?.();
  }
}

export class CloudflareSandboxBackend implements SandboxBackend {
  readonly name = "cloudflare";
  private readonly env: unknown;
  private seq = 0;

  constructor(opts: CloudflareSandboxOptions) {
    this.env = opts.env;
  }

  async provision(spec: SandboxSpec): Promise<Sandbox> {
    let sdk: CfSdk;
    try {
      sdk = (await import(SDK)) as unknown as CfSdk;
    } catch {
      throw new Error(
        "CloudflareSandboxBackend requires '@cloudflare/sandbox'. Install it, or use the Docker/local backend.",
      );
    }
    const id = `cf-${++this.seq}-${Date.now()}`;
    const handle = sdk.getSandbox(this.env, id);
    return new CloudflareSandboxInstance(id, handle, spec.limits?.timeoutMs ?? DEFAULT_LIMITS.timeoutMs);
  }
}

/** POSIX single-quoting: safe for spaces and shell metacharacters alike. */
function shellQuote(s: string): string {
  // A quote inside single quotes must close, escape, and reopen: '\''
  return "'" + s.split("'").join("'\\''") + "'";
}
