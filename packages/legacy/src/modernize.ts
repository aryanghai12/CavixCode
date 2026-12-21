import type { Finding } from "@cavix/core";
import type { Verifier, VerificationResult, VerifyContext } from "@cavix/verifier";

// Modernization mode: propose a concrete migration for a legacy finding, then run
// the migrated code through the SAME Stage 10 verification before suggesting it.
// Cavix never proposes a migration it hasn't confirmed preserves behavior.

export interface Migration {
  path: string;
  title: string;
  rationale: string;
  targetLanguage: string;
  before: string;
  after: string;
}

export interface ModernizationProposal {
  finding: Finding;
  migration: Migration;
}

// Pattern-based migration proposals keyed by the legacy rule id.
export function proposeModernization(finding: Finding, fileContent: string): ModernizationProposal | null {
  const line = fileContent.split("\n")[finding.line - 1] ?? "";
  switch (finding.ruleId) {
    case "cpp/unsafe-string": {
      const m = /\bstrcpy\s*\(\s*([^,()]+?)\s*,\s*([^()]+?)\s*\)/.exec(line);
      if (!m) return null;
      const [call, dst, src] = m;
      // `sizeof` on a pointer is the size of the POINTER. Bounding a copy by it
      // would truncate every string to seven characters, so without a visible
      // array there is no size to use and nothing honest to propose.
      if (new RegExp(`\\*\\s*(?:const\\s+)?${dst.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(fileContent)) return null;
      return mk(finding, {
        title: "strcpy → strncpy (bounded copy)",
        rationale: "Replace the unbounded strcpy with strncpy bounded by the destination size, and terminate the result, to remove the overflow.",
        targetLanguage: "c",
        before: line.trim(),
        // One expression in place of one call: whatever else is on the line stays,
        // and an unbraced \`if\` still guards all of it.
        after: line.trim().replace(call, () => `(strncpy(${dst}, ${src}, sizeof(${dst}) - 1), ${dst}[sizeof(${dst}) - 1] = '\\0')`),
      });
    }
    case "plsql/dynamic-sql-concat": {
      const after = bindVariables(line.trim());
      if (!after) return null;
      return mk(finding, {
        title: "Concatenated dynamic SQL → bind variables",
        rationale: "Use EXECUTE IMMEDIATE ... USING with bind variables to eliminate the injection.",
        targetLanguage: "plsql",
        before: line.trim(),
        after,
      });
    }
    case "cobol/goto": {
      return mk(finding, {
        title: "GO TO → PERFORM",
        rationale: "Replace GO TO with a PERFORM of the target paragraph to restore structured flow.",
        targetLanguage: "cobol",
        before: line.trim(),
        after: line.replace(/\bGO\s+TO\b/i, "PERFORM").trim(),
      });
    }
    default:
      return null;
  }
}

/**
 * `'... id = ' || p_id;` as `'... id = :1' USING p_id;`, or null when the
 * statement has a shape this cannot rewrite exactly.
 *
 * Refusing matters more than covering: a rewrite that drops a variable still
 * looks like SQL, and it is somebody's production database.
 */
function bindVariables(statement: string): string | null {
  const m = /^(EXECUTE\s+IMMEDIATE\s+)([\s\S]*?)\s*;$/i.exec(statement);
  if (!m || /\b(?:USING|INTO)\b/i.test(m[2].replace(/'(?:[^']|'')*'/g, ""))) return null;
  const parts = m[2].split(/\s*\|\|\s*/);
  const vars: string[] = [];
  let sql = "";
  for (const part of parts) {
    if (/^'(?:[^']|'')*'$/.test(part)) sql += part.slice(1, -1);
    else if (/^[A-Za-z_][\w.$#]*$/.test(part)) sql += `:${vars.push(part)}`;
    else return null;
  }
  if (vars.length === 0) return null;
  // A value that was quoted by hand must lose its quotes: a bind variable is
  // already a value, and `':1'` is the literal text ":1".
  sql = sql.replace(/''(:\d+)''/g, "$1");
  return `${m[1]}'${sql}' USING ${vars.join(", ")};`;
}

function mk(finding: Finding, m: Omit<Migration, "path">): ModernizationProposal {
  return { finding, migration: { path: finding.path, ...m } };
}

export interface VerifiedModernization {
  proposal: ModernizationProposal;
  result: VerificationResult;
  /** Only true when Stage 10 confirmed the migration preserves behavior. */
  suggest: boolean;
}

// Run the migration through Stage 10. The verifier writes the MODERNIZED files,
// generates a behavior/equivalence test (semantics: passes-on-correct), and runs
// it; we suggest the migration only if it VERIFIES.
export async function verifyModernization(
  proposal: ModernizationProposal,
  verifier: Verifier,
  ctx: VerifyContext,
): Promise<VerifiedModernization> {
  const finding: Finding = {
    path: proposal.migration.path,
    line: proposal.finding.line,
    severity: "info",
    category: "security", // equivalence test passes-on-correct (exploit-passes semantics)
    title: `Modernization: ${proposal.migration.title}`,
    body: proposal.migration.rationale,
    source: "llm",
    confidence: 0.9,
  };
  const result = await verifier.verify(finding, ctx);
  return { proposal, result, suggest: result.status === "VERIFIED" };
}
