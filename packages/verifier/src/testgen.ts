import type { Finding } from "@cavix/core";
import type { Gateway } from "@cavix/gateway";
import type { ProjectSetup } from "./setup.ts";
import { semanticsFor, type GeneratedTest, type VerifyContext } from "./types.ts";

// Generates the minimal reproduction (or PoC exploit) test for a finding. The
// model is asked for a SELF-CONTAINED test plus, when possible, a full-file fix —
// so the verifier can run repro → fix → re-run entirely in the sandbox.

export interface TestGenerator {
  /**
   * Write a reproduction for this finding, or return `generated: null` when
   * there is no executable repro for it (a naming or design finding, say). Null
   * leaves the finding unproven; it never disproves it.
   */
  generate(finding: Finding, ctx: VerifyContext, setup: ProjectSetup): Promise<{ generated: GeneratedTest | null; costUsd: number }>;
}

export class GatewayTestGenerator implements TestGenerator {
  private readonly gateway: Gateway;
  private readonly model?: string;
  constructor(opts: { gateway: Gateway; model?: string }) {
    this.gateway = opts.gateway;
    this.model = opts.model;
  }

  async generate(finding: Finding, ctx: VerifyContext, setup: ProjectSetup) {
    const semantics = semanticsFor(finding);
    const kind = semantics === "exploit-passes-on-vuln" ? "a proof-of-concept exploit test that PASSES while the vulnerability exists" : "a minimal failing test that FAILS because of the bug";
    const base = (finding.path.split("/").pop() ?? "case").replace(/\.[^.]+$/, "");
    const system = `You write ${setup.framework} tests for ${setup.language}. Produce ${kind}.
Rules:
- The test must import and exercise the REAL code under test from the repository files shown, using relative paths that resolve from the test file's location. Never re-implement or mock the function under test.
- It must be deterministic and need no network, no database and no environment variables.
- It must target exactly the behaviour the finding describes, at the location given, and nothing else.
- If the finding cannot be reproduced by executing code (style, naming, design, missing docs), return {"testCode":"","testPath":"","fix":null}.
- Also produce a full-file fix for the finding's file when you can; the fix must change only what the finding requires.
Respond ONLY with JSON: {"testCode":"...","testPath":"...","fix":{"path":"...","content":"..."}|null}.`;
    const filesBlock = ctx.files.map((f) => `// ${f.path}\n${f.content}`).join("\n\n");
    const user = `Finding: [${finding.severity}/${finding.category}] ${finding.title}\n${finding.body}\nLocation: ${finding.path}:${finding.line}\nSuggested fix: ${finding.suggestion ?? "(none)"}\n\nRepo files:\n${filesBlock}`;

    const { response, cost } = await this.gateway.complete(ctx.org, {
      model: this.model,
      // A test AND a full-file fix, as JSON. 1500 tokens cut almost every real
      // reply off mid-string, the JSON failed to parse, and the finding was
      // recorded as "could not write a reproduction": the sandbox never ran.
      // 8192 is the largest budget every supported model accepts.
      maxTokens: 8192,
      temperature: 0,
      system,
      messages: [{ role: "user", content: user }],
    });
    const parsed = JSON.parse(extractJson(response.text));
    return {
      generated: {
        testPath: typeof parsed.testPath === "string" && parsed.testPath.trim() !== "" ? parsed.testPath : setup.testPathFor(base),
        testCode: String(parsed.testCode ?? ""),
        fix: parsed.fix && typeof parsed.fix.path === "string" && typeof parsed.fix.content === "string" ? { path: String(parsed.fix.path), content: String(parsed.fix.content) } : undefined,
        semantics,
      },
      costUsd: cost.costUsd,
    };
  }
}

// FakeTestGenerator: canned tests keyed by finding ruleId/title — used by the
// real-sandbox demo and hermetic tests (stands in for the model's output).
export class FakeTestGenerator implements TestGenerator {
  private readonly fn: (finding: Finding, setup: ProjectSetup) => GeneratedTest | null;
  constructor(fn: (finding: Finding, setup: ProjectSetup) => GeneratedTest | null) {
    this.fn = fn;
  }
  async generate(finding: Finding, _ctx: VerifyContext, setup: ProjectSetup) {
    return { generated: this.fn(finding, setup), costUsd: 0 };
  }
}

function extractJson(text: string): string {
  const s = text.indexOf("{");
  const e = text.lastIndexOf("}");
  if (s === -1 || e === -1) throw new Error("test generator returned no JSON");
  return text.slice(s, e + 1);
}
