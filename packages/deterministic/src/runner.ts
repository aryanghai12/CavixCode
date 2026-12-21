import type { Finding } from "@cavix/core";
import type { SourceFile } from "./types.ts";
import { SecretScanner } from "./secrets.ts";
import { BuiltinRuleScanner } from "./builtins.ts";
import {
  isAvailable,
  parseSarif,
  parseSemgrep,
  toolsForLanguages,
  type ToolSpec,
} from "./tools.ts";

const EXT_TAG: Record<string, string> = {
  js: "js", jsx: "js", mjs: "js", cjs: "js", ts: "ts", tsx: "ts",
  py: "py", go: "go", rb: "rb", php: "php", rs: "rust", c: "c", cc: "c", cpp: "c",
  sh: "sh", tf: "tf", kt: "kotlin", java: "java",
};

export function detectLanguages(files: SourceFile[]): Set<string> {
  const langs = new Set<string>();
  for (const f of files) {
    if (/(?:^|\/)(?:[\w.-]+\.)?Dockerfile(?:\.[\w-]+)?$/i.test(f.path)) langs.add("docker");
    const ext = f.path.slice(f.path.lastIndexOf(".") + 1).toLowerCase();
    const tag = EXT_TAG[ext];
    if (tag) langs.add(tag);
  }
  return langs;
}

export interface DeterministicOptions {
  files: SourceFile[];
  /** Cloned workspace dir for external tools (from the Stage 2 sandbox). */
  workspaceDir?: string;
  /** Run external linters/SAST if installed. Default false (hermetic). */
  enableExternalTools?: boolean;
  /** Injectable tool runner for tests; default spawns the real binary. */
  spawnTool?: (spec: ToolSpec, dir: string) => Promise<string>;
}

export interface DeterministicResult {
  findings: Finding[];
  toolsRun: string[];
  toolsSkipped: string[];
}

// Run the deterministic stage: always-on in-process scanners over file contents,
// plus any installed external tools over the workspace, all in parallel.
export async function runDeterministic(opts: DeterministicOptions): Promise<DeterministicResult> {
  const inProcess = [new SecretScanner(), new BuiltinRuleScanner()];
  const builtinFindings = (await Promise.all(inProcess.map((s) => s.run(opts.files)))).flat();

  // The two in-process scanners always run, on every deployment, with nothing
  // installed. They belong in toolsRun for the same reason the external ones do:
  // a caller reporting "N tools scanned this change" is stating what executed,
  // and leaving these out made that number 0 on every install without semgrep,
  // which reads as "we ran nothing".
  const toolsRun: string[] = inProcess.map((s) => s.id);
  const toolsSkipped: string[] = [];
  let toolFindings: Finding[] = [];

  if (opts.enableExternalTools && opts.workspaceDir) {
    const langs = detectLanguages(opts.files);
    const candidates = toolsForLanguages(langs);
    const runner = opts.spawnTool ?? defaultSpawn;
    const results = await Promise.all(
      candidates.map(async (spec) => {
        const available = opts.spawnTool ? true : await isAvailable(spec.bin);
        if (!available) {
          toolsSkipped.push(spec.id);
          return [] as Finding[];
        }
        try {
          const raw = await runner(spec, opts.workspaceDir!);
          // Parse BEFORE claiming it ran: output nobody can read is a skip.
          const parsed = spec.format === "semgrep" ? parseSemgrep(raw, opts.workspaceDir) : parseSarif(raw, spec.id, opts.workspaceDir);
          toolsRun.push(spec.id);
          return parsed;
        } catch {
          toolsSkipped.push(spec.id);
          return [] as Finding[];
        }
      }),
    );
    toolFindings = results.flat();
  }

  const findings = dedupe([...builtinFindings, ...toolFindings]);
  return { findings, toolsRun, toolsSkipped };
}

// Collapse exact duplicates (same path/line/ruleId) that multiple tools may emit.
function dedupe(findings: Finding[]): Finding[] {
  const seen = new Set<string>();
  const out: Finding[] = [];
  for (const f of findings) {
    const key = `${f.path}:${f.line}:${f.ruleId ?? f.title}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(f);
  }
  return out;
}

/**
 * How long one external tool may run. A linter that hangs (a lock file, a
 * prompt waiting on stdin, a network fetch) used to hold the whole review
 * open forever, because nothing above this ever gave up on it.
 */
const TOOL_TIMEOUT_MS = 120_000;

function defaultSpawn(spec: ToolSpec, dir: string): Promise<string> {
  return new Promise((resolve, reject) => {
    import("node:child_process")
      .then(({ spawn }) => {
        const p = spawn(spec.bin, spec.args(dir), { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
        let out = "";
        let err = "";
        // Decoded as a stream, so a character split across two chunks survives.
        p.stdout.setEncoding("utf8");
        p.stderr.setEncoding("utf8");
        const timer = setTimeout(() => {
          p.kill("SIGKILL");
          reject(new Error(`${spec.id} timed out after ${TOOL_TIMEOUT_MS / 1000}s`));
        }, TOOL_TIMEOUT_MS);
        p.stdout.on("data", (d) => (out += d));
        p.stderr.on("data", (d) => (err += d));
        p.on("error", (e) => {
          clearTimeout(timer);
          reject(e);
        });
        // Many linters exit non-zero when they find issues; rely on parseable output.
        p.on("close", () => {
          clearTimeout(timer);
          if (out.trim()) resolve(out);
          else reject(new Error(err || "no output"));
        });
      })
      .catch(reject);
  });
}
