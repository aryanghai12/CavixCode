import { parseSimpleYaml } from "./yaml.ts";

// Repo-level configuration: a `.cavix.yaml` (or `.cavix.json`) checked into the
// repo lets teams tune Cavix without a dashboard — auto-review on/off, which
// paths to review, which agents to run, whether @-commands are allowed, tone, and
// which severities block the merge (the required Check Run). Same idea as
// `.coderabbit.yaml` etc., but our defaults are safe and everything is optional.

export const TONES = ["concise", "detailed", "educational", "assertive", "chill"] as const;
export type RepoTone = (typeof TONES)[number];

export interface RepoConfig {
  autoReview: boolean;
  reviewDraftPRs: boolean;
  pathFilters: { include: string[]; exclude: string[] };
  agents: { disabled: string[] };
  commands: { enabled: boolean };
  policy: { enabled: boolean };
  tone: RepoTone;
  /** Severities that make the Cavix Check Run fail (blocks merge if required). */
  failOn: string[];
}

export const DEFAULT_CONFIG: RepoConfig = {
  autoReview: true,
  reviewDraftPRs: false,
  pathFilters: { include: [], exclude: ["**/node_modules/**", "**/dist/**", "**/*.min.js", "**/vendor/**", "**/*.lock"] },
  agents: { disabled: [] },
  commands: { enabled: true },
  policy: { enabled: false }, // the policy gate is opt-in
  tone: "concise",
  failOn: ["critical"],
};

const CONFIG_FILES = [".cavix.yaml", ".cavix.yml", ".cavix.json"];

export interface LoadResult {
  config: RepoConfig;
  source: string | null;
  warnings: string[];
}

/** Find and parse a repo config file; merge onto defaults. Missing → defaults. */
export function loadRepoConfig(files: Array<{ path: string; content: string }>): LoadResult {
  const warnings: string[] = [];
  const file = findConfigFile(files);
  if (!file) return { config: DEFAULT_CONFIG, source: null, warnings };

  let raw: unknown;
  try {
    raw = basename(file.path).endsWith(".json") ? JSON.parse(file.content) : parseSimpleYaml(file.content);
  } catch (err) {
    warnings.push(`failed to parse ${file.path}: ${(err as Error).message}; using defaults`);
    return { config: DEFAULT_CONFIG, source: file.path, warnings };
  }
  return { config: merge(DEFAULT_CONFIG, raw as Partial<RepoConfig>), source: file.path, warnings };
}

function merge(base: RepoConfig, o: Partial<RepoConfig> | null): RepoConfig {
  if (!o || typeof o !== "object") return base;
  const p = o as Record<string, unknown>;
  const pf = (p.pathFilters ?? {}) as Record<string, unknown>;
  return {
    autoReview: bool(p.autoReview, base.autoReview),
    reviewDraftPRs: bool(p.reviewDraftPRs, base.reviewDraftPRs),
    pathFilters: {
      include: strArr(pf.include, base.pathFilters.include),
      exclude: strArr(pf.exclude, base.pathFilters.exclude),
    },
    agents: { disabled: strArr((p.agents as Record<string, unknown>)?.disabled, base.agents.disabled) },
    commands: { enabled: bool((p.commands as Record<string, unknown>)?.enabled, base.commands.enabled) },
    policy: { enabled: bool((p.policy as Record<string, unknown>)?.enabled, base.policy.enabled) },
    tone: tone(p.tone) ?? base.tone,
    failOn: strArr(p.failOn, base.failOn),
  };
}

/**
 * Only what the file actually SAYS, for laying over settings from elsewhere.
 *
 * `loadRepoConfig` fills every gap with a default, which is right when the file
 * is the only source and wrong when a dashboard is the other one: a file that
 * only sets `tone` would silently reset everything the owner chose.
 */
export interface RepoOverrides {
  autoReview?: boolean;
  reviewDraftPRs?: boolean;
  tone?: RepoTone;
  failOn?: string[];
  pathFilters?: { include?: string[]; exclude?: string[] };
  disabledAgents?: string[];
  commandsEnabled?: boolean;
  preMergeChecks?: { enabled?: boolean; rules?: string[] };
}

export function readRepoOverrides(files: Array<{ path: string; content: string }>): {
  overrides: RepoOverrides;
  source: string | null;
  warnings: string[];
} {
  const warnings: string[] = [];
  const file = findConfigFile(files);
  if (!file) return { overrides: {}, source: null, warnings };
  let raw: unknown;
  try {
    raw = basename(file.path).endsWith(".json") ? JSON.parse(file.content) : parseSimpleYaml(file.content);
  } catch (err) {
    warnings.push(`failed to parse ${file.path}: ${(err as Error).message}; ignoring it`);
    return { overrides: {}, source: file.path, warnings };
  }
  const obj = (v: unknown) => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
  const p = obj(raw);
  const out: RepoOverrides = {};
  const flag = (v: unknown, name: string): boolean | undefined => {
    if (v === undefined || v === null) return undefined;
    if (typeof v === "boolean") return v;
    warnings.push(`${name} must be true or false; ignoring "${String(v)}"`);
    return undefined;
  };
  const list = (v: unknown, name: string): string[] | undefined => {
    if (v === undefined || v === null) return undefined;
    if (Array.isArray(v)) return v.map(String).filter((s) => s.trim() !== "");
    warnings.push(`${name} must be a list; ignoring "${String(v)}"`);
    return undefined;
  };
  const set = <K extends keyof RepoOverrides>(k: K, v: RepoOverrides[K] | undefined) => {
    if (v !== undefined) out[k] = v;
  };
  set("autoReview", flag(p.autoReview, "autoReview"));
  set("reviewDraftPRs", flag(p.reviewDraftPRs, "reviewDraftPRs"));
  if (p.tone !== undefined && tone(p.tone) === undefined) warnings.push(`unknown tone "${String(p.tone)}"`);
  set("tone", tone(p.tone));
  const failOn = list(p.failOn, "failOn")?.map((s) => s.toLowerCase());
  const known = failOn?.filter((s) => ["critical", "high", "medium", "low", "info"].includes(s));
  if (failOn && known && known.length < failOn.length) warnings.push("failOn holds a severity Cavix does not know; ignoring it");
  // A list of nothing but typos must not read as "block on nothing".
  if (known && (known.length > 0 || failOn!.length === 0)) out.failOn = known;
  const pf = obj(p.pathFilters);
  const include = list(pf.include, "pathFilters.include");
  const exclude = list(pf.exclude, "pathFilters.exclude");
  if (include || exclude) out.pathFilters = { ...(include ? { include } : {}), ...(exclude ? { exclude } : {}) };
  set("disabledAgents", list(obj(p.agents).disabled, "agents.disabled"));
  set("commandsEnabled", flag(obj(p.commands).enabled, "commands.enabled"));
  // `policy.enabled` is the older name of the same gate.
  const gate = flag(obj(p.preMergeChecks).enabled, "preMergeChecks.enabled") ?? flag(obj(p.policy).enabled, "policy.enabled");
  const rules = list(obj(p.preMergeChecks).rules, "preMergeChecks.rules");
  if (gate !== undefined || rules) out.preMergeChecks = { ...(gate !== undefined ? { enabled: gate } : {}), ...(rules ? { rules } : {}) };
  return { overrides: out, source: file.path, warnings };
}

/** The one at the repository root wins over a copy in some package below it. */
function findConfigFile<T extends { path: string }>(files: T[]): T | undefined {
  const depth = (f: T) => f.path.split(/[\\/]/).length;
  return files.filter((f) => CONFIG_FILES.includes(basename(f.path))).sort((a, b) => depth(a) - depth(b))[0];
}

function tone(v: unknown): RepoTone | undefined {
  return TONES.find((t) => t === v);
}

/** Whether a changed file should be reviewed, per include/exclude globs. */
export function shouldReviewPath(path: string, config: RepoConfig): boolean {
  const { include, exclude } = config.pathFilters;
  if (exclude.some((g) => matchGlob(path, g))) return false;
  if (include.length > 0 && !include.some((g) => matchGlob(path, g))) return false;
  return true;
}

export function isAgentEnabled(agentId: string, config: RepoConfig): boolean {
  return !config.agents.disabled.includes(agentId);
}

// ── helpers ──────────────────────────────────────────────────────────────────

const REGEX_SPECIAL = new Set([".", "+", "^", "$", "{", "}", "(", ")", "|", "[", "]", "\\"]);

export function matchGlob(path: string, glob: string): boolean {
  return globToRegex(glob).test(path);
}

// Character scanner → regex. "**/" and "/**" may match zero path segments; "*"
// stays within a segment; "?" matches one non-slash char.
function globToRegex(glob: string): RegExp {
  let re = "^";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        if (glob[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else if (REGEX_SPECIAL.has(c)) {
      re += "\\" + c;
    } else {
      re += c;
    }
  }
  return new RegExp(re + "$");
}

function basename(p: string): string {
  const i = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
  return i === -1 ? p : p.slice(i + 1);
}

function bool(v: unknown, d: boolean): boolean {
  return typeof v === "boolean" ? v : d;
}

function strArr(v: unknown, d: string[]): string[] {
  return Array.isArray(v) ? v.map(String) : d;
}
