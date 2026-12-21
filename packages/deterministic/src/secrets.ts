import type { Finding } from "@cavix/core";
import { lineAt, type Scanner, type SourceFile } from "./types.ts";

// SecretScanner: regex detection of committed credentials. Deterministic and
// high-confidence — these become source="secret" findings the LLM cannot drop.
// Patterns are conservative (low false-positive) and easily extended via config.

interface SecretPattern {
  id: string;
  title: string;
  re: RegExp;
  severity: Finding["severity"];
}

const PATTERNS: SecretPattern[] = [
  { id: "aws-access-key-id", title: "AWS access key id committed", re: /\bAKIA[0-9A-Z]{16}\b/, severity: "high" },
  { id: "private-key", title: "Private key committed", re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----/, severity: "critical" },
  { id: "generic-api-key", title: "Hardcoded API key/secret", 
    // The name may be the tail of a longer one (DB_PASSWORD, clientSecret,
    // AWS_SECRET_ACCESS_KEY) and may itself be quoted, as every JSON key is.
    re: /(?<![A-Za-z0-9])[\w-]*(?:api[_-]?key|secret|token|passwd|password|access[_-]?key)["']?\s*[:=]\s*["'][^"'\s]{12,}["']/i, severity: "high" },
  { id: "slack-token", title: "Slack token committed", re: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/, severity: "high" },
  { id: "google-api-key", title: "Google API key committed", re: /\bAIza[0-9A-Za-z\-_]{35}\b/, severity: "high" },
  { id: "github-token", title: "GitHub token committed", re: /\b(?:gh[pousr]_[0-9A-Za-z]{36}|github_pat_[0-9A-Za-z_]{60,})\b/, severity: "high" },
  { id: "gitlab-token", title: "GitLab token committed", re: /\bglpat-[0-9A-Za-z_-]{20,}/, severity: "high" },
  { id: "anthropic-api-key", title: "Anthropic API key committed", re: /\bsk-ant-[0-9A-Za-z_-]{24,}/, severity: "high" },
  { id: "stripe-secret-key", title: "Stripe live secret key committed", re: /\b[rs]k_live_[0-9A-Za-z]{20,}\b/, severity: "critical" },
];

/**
 * The same patterns, global, so every occurrence is found rather than the first.
 *
 * Derived here rather than written with `/g` above so the literals stay readable
 * and nobody has to notice a one-character flag to understand the behaviour. The
 * originals are left non-global on purpose: a shared non-global RegExp carries
 * no `lastIndex`, so it cannot leak match position from one file into the next.
 */
const GLOBAL_PATTERNS: SecretPattern[] = PATTERNS.map((p) => ({
  ...p,
  re: p.re.flags.includes("g") ? p.re : new RegExp(p.re.source, `${p.re.flags}g`),
}));

/**
 * Matches reported per pattern per file.
 *
 * A cap rather than no cap because a fixture file, a rotated-key changelog or a
 * test vector can hold hundreds, and a review with three hundred inline comments
 * is a review nobody reads. It is high enough that a real leak is never the one
 * that gets cut.
 */
const MAX_MATCHES_PER_FILE = 20;

export class SecretScanner implements Scanner {
  readonly id = "secret-scanner";

  async run(files: SourceFile[]): Promise<Finding[]> {
    const out: Finding[] = [];
    for (const file of files) {
      for (const p of GLOBAL_PATTERNS) {
        // EVERY match, not just the first.
        //
        // This used to be a bare `exec`, which returns one match and stops. A
        // file committing an AWS key on line 12 and a second one on line 400
        // reported the first and said nothing about the second, so the one
        // nobody was told about is the one nobody rotates. For a secret
        // scanner that is the whole job, not a completeness nicety.
        //
        // `matchAll` operates on an internal clone of the pattern, so the
        // shared module-level RegExp objects never carry `lastIndex` state from
        // one file into the next.
        let seen = 0;
        for (const m of file.content.matchAll(p.re)) {
          if (m.index === undefined) continue;
          // The generic pattern matches any `apiKey: "..."`. Demo values, test
          // fixtures and env lookups are not leaks, and flagging one as a high
          // severity secret is the fastest way to teach a team to ignore the
          // scanner. Provider-shaped patterns (AKIA..., ghp_...) skip this.
          if (p.id === "generic-api-key" && !looksLikeRealSecret(m[0], file.path)) continue;
          if (++seen > MAX_MATCHES_PER_FILE) break;
          out.push({
            path: file.path,
            line: lineAt(file.content, m.index),
            severity: p.severity,
            category: "security",
            title: p.title,
            body: `A value matching a ${p.id} pattern is committed in source. Rotate it and load secrets from the environment or a secret manager instead.`,
            source: "secret",
            ruleId: `secret/${p.id}`,
            confidence: 0.95,
          });
        }
      }
    }
    return out;
  }
}

/** Words that mark a value as a stand-in rather than a credential. */
const PLACEHOLDER =
  /(?:demo|example|sample|dummy|fake|mock|test|fixture|placeholder|changeme|change[_-]?me|your[_-]|my[_-]?(?:api|secret|token)|xxx|redacted|todo|replace|insert|lorem|foo|bar|baz|qwerty|password123|secret123|not[_-]?a[_-]?real|<[^>]+>|\$\{|\{\{|process\.env|os\.environ|getenv)/i;

/** Paths that hold fixtures and examples, not deployed configuration. */
const FIXTURE_PATH = /(?:^|\/)(?:test|tests|__tests__|spec|specs|fixtures?|examples?|samples?|demo|docs?|mocks?)(?:\/|$)|\.(?:test|spec)\.[a-z]+$|(?:^|\/)demo\.[a-z]+$|\.md$/i;

/**
 * Does a generic `key = "value"` match look like a real credential?
 *
 * Real keys are long and random. Placeholders are words. So: reject anything
 * carrying a placeholder word, anything in a fixture path, and anything whose
 * value has too little entropy to be generated.
 */
export function looksLikeRealSecret(match: string, path: string): boolean {
  if (FIXTURE_PATH.test(path)) return false;
  // The LAST quoted run: in JSON the key is quoted too.
  const value = /["']([^"']+)["']\s*$/.exec(match)?.[1] ?? "";
  if (value.length < 16) return false;
  if (PLACEHOLDER.test(value)) return false;
  // `tokenEndpointSecret: "/oauth/v2/..."`: an address is not a credential.
  if (/^(?:[a-z][a-z0-9+.-]*:\/\/|\.{0,2}\/)/i.test(value)) return false;
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((re) => re.test(value)).length;
  if (classes < 2) return false;
  return shannon(value) >= 3.3;
}

function shannon(s: string): number {
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const n of counts.values()) {
    const p = n / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}
