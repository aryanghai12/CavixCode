import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile, readFile, mkdir } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import {
  DEFAULT_LIMITS,
  type ExecOptions,
  type ExecResult,
  type Sandbox,
  type SandboxBackend,
  type SandboxSpec,
} from "./sandbox.ts";

// LocalSandbox runs commands in an ephemeral temp directory on the host. It
// enforces the WALL-CLOCK cap (kills the process) but does NOT provide kernel
// isolation or true egress control — it is a developer/test backend only. Use the
// Docker/Firecracker backends for untrusted code. This is logged loudly so it can
// never be mistaken for an isolating backend in production.

class LocalSandboxInstance implements Sandbox {
  readonly id: string;
  readonly backend = "local";
  readonly workdir: string;
  private readonly defaultTimeout: number;
  private destroyed = false;

  constructor(id: string, workdir: string, timeoutMs: number) {
    this.id = id;
    this.workdir = workdir;
    this.defaultTimeout = timeoutMs;
  }

  async writeFile(relPath: string, content: string): Promise<void> {
    const abs = this.resolve(relPath);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, content, "utf8");
  }

  async readFile(relPath: string): Promise<string> {
    return readFile(this.resolve(relPath), "utf8");
  }

  async removeFile(relPath: string): Promise<void> {
    await rm(this.resolve(relPath), { force: true });
  }

  exec(cmd: string, args: string[], opts: ExecOptions = {}): Promise<ExecResult> {
    const timeoutMs = opts.timeoutMs ?? this.defaultTimeout;
    const start = Date.now();
    return new Promise((resolve) => {
      const child = spawn(cmd, args, {
        cwd: opts.cwd ? this.resolve(opts.cwd) : this.workdir,
        env: cleanEnv(this.workdir, opts.env),
        shell: false,
        // Its own process group, so a timeout kills everything it started and
        // not only the top process: a test that forks a server would otherwise
        // leave it running on the host after the "sandbox" was destroyed.
        detached: process.platform !== "win32",
      });
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      const kill = () => {
        try {
          if (child.pid !== undefined && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
          else child.kill("SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      };
      const timer = setTimeout(() => {
        timedOut = true;
        kill();
      }, timeoutMs);

      // Bounded: a test that prints in a loop must not take the orchestrator's
      // memory with it. The tail is what matters for a transcript anyway.
      child.stdout?.setEncoding("utf8");
      child.stderr?.setEncoding("utf8");
      child.stdout?.on("data", (d: string) => (stdout = capped(stdout + d)));
      child.stderr?.on("data", (d: string) => (stderr = capped(stderr + d)));
      child.on("error", (err) => {
        clearTimeout(timer);
        resolve({ code: -1, stdout, stderr: stderr + String(err), timedOut, durationMs: Date.now() - start });
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code: code ?? -1, stdout, stderr, timedOut, durationMs: Date.now() - start });
      });
    });
  }

  async destroy(): Promise<void> {
    if (this.destroyed) return;
    this.destroyed = true;
    // Retried: Windows holds a killed process's files open for a moment, and a
    // workspace that survives teardown is a retention violation.
    await rm(this.workdir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  private resolve(relPath: string): string {
    // Confine paths to the workdir (defense in depth against path traversal).
    const abs = path.resolve(this.workdir, relPath);
    if (abs !== this.workdir && !abs.startsWith(this.workdir + path.sep)) {
      throw new Error(`path escapes sandbox workdir: ${relPath}`);
    }
    return abs;
  }
}

/** The most output kept per stream. */
const MAX_OUTPUT = 1_000_000;

function capped(s: string): string {
  return s.length > MAX_OUTPUT ? s.slice(s.length - MAX_OUTPUT) : s;
}

/** The only host variables a sandboxed process sees. */
const PASSED_THROUGH = ["PATH", "LANG", "LC_ALL", "TZ", "SYSTEMROOT", "PATHEXT"];

// The child gets an ALLOWLIST of the host's environment, never a copy of it.
//
// It used to be `{ ...process.env }` minus two test-runner variables. This
// process runs untrusted pull-request code and model-written tests, and in
// production the orchestrator's environment holds the GitHub App private key,
// every model API key and the database URL. A one-line test printing
// `process.env` would have put them in a sandbox transcript, or sent them
// anywhere this backend's absent egress control let it.
//
// HOME and TMPDIR point inside the workdir so tools that write caches do not
// write to the host's home. NODE_TEST_CONTEXT / NODE_OPTIONS are simply never
// copied, which also keeps a nested `node --test` from misreporting its exit.
function cleanEnv(workdir: string, extra?: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of PASSED_THROUGH) if (process.env[k] !== undefined) env[k] = process.env[k];
  env.HOME = workdir;
  env.TMPDIR = workdir;
  if (process.platform === "win32") env.TEMP = env.TMP = env.USERPROFILE = workdir;
  env.CI = "true";
  return { ...env, ...extra };
}

export class LocalSandboxBackend implements SandboxBackend {
  readonly name = "local";
  private readonly warn: (msg: string) => void;

  constructor(warn: (msg: string) => void = () => {}) {
    this.warn = warn;
  }

  async provision(spec: SandboxSpec): Promise<Sandbox> {
    this.warn(
      "LocalSandbox provides NO isolation or egress control — dev/test only. Use Docker/Firecracker for untrusted code.",
    );
    const id = `local-${randomUUID().slice(0, 8)}`;
    const dir = await mkdtemp(path.join(os.tmpdir(), "cavix-sbx-"));
    const timeoutMs = spec.limits?.timeoutMs ?? DEFAULT_LIMITS.timeoutMs;
    return new LocalSandboxInstance(id, dir, timeoutMs);
  }
}
