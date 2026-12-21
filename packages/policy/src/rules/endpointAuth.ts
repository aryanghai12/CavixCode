import type { PolicyContext, PolicyRule, PolicyViolation } from "../types.ts";

// Example governance rule: every HTTP endpoint handler must perform an auth
// check. This is the rule named in the Phase 1 brief. It is deliberately generic
// (an org compliance requirement), and it is cross-file aware: the auth check may
// be an imported helper — the call still appears in the handler body, and for
// named handlers defined in another file we resolve the body via the code graph.

const AUTH =
  // `auth` but not `author`: a handler that only reads `post.author` was being
  // passed as authenticated.
  /auth(?!or(?!i[sz]))|require[_-]?user|require[_-]?login|login_required|jwt_required|check[_-]?auth|validate[_-]?token|verify[_-]?(?:token|jwt)|current[_-]?user|ensure[_-]?logged|is[_-]?logged|permission|access[_-]?control/i;

const EXPRESS_ROUTE =
  /\b(?:app|router|r|api|server)\.(get|post|put|patch|delete|all)\s*\(\s*(["'`])[^"'`]+\2\s*,\s*([\s\S]*)$/;
// Flask's `.route(` and the verb decorators FastAPI and Flask 2 share.
const FLASK_ROUTE = /@\s*[\w.]+\.(?:route|get|post|put|patch|delete)\s*\(\s*[rf]?["']/;

export const endpointNeedsAuth: PolicyRule = {
  id: "endpoint-needs-auth",
  title: "Endpoint handler is missing an authentication check",
  severity: "high",
  category: "governance",
  evaluate(ctx: PolicyContext): PolicyViolation[] {
    const out: PolicyViolation[] = [];
    for (const file of ctx.files) {
      const lines = file.content.split("\n");
      if (/\.(js|jsx|mjs|cjs|ts|tsx)$/i.test(file.path)) {
        out.push(...evalExpress(file.path, lines, ctx));
      } else if (/\.py$/i.test(file.path)) {
        out.push(...evalFlask(file.path, lines));
      }
    }
    return out;
  },
};

function evalExpress(path: string, lines: string[], ctx: PolicyContext): PolicyViolation[] {
  const out: PolicyViolation[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = EXPRESS_ROUTE.exec(lines[i]);
    if (!m) continue;
    const rest = m[3].trim();
    // Middleware on the route itself: `app.get("/x", limiter, requireAuth, h)`.
    // Judging only the first argument reported a protected route as open, and
    // this gate's findings cannot be waved through.
    if (AUTH.test(rest.split("=>")[0].split("{")[0])) continue;
    let body: string | null = null;
    if (rest.startsWith("(") || rest.startsWith("async") || rest.startsWith("function")) {
      body = extractBraceBody(lines, i); // inline handler
    } else {
      const name = /^([A-Za-z_$][\w$]*)/.exec(rest)?.[1];
      if (name) body = resolveNamedHandlerBody(name, ctx);
    }
    if (body !== null && !AUTH.test(body)) {
      out.push({ path, line: i + 1, message: routeMessage(lines[i]) });
    }
  }
  return out;
}

function evalFlask(path: string, lines: string[]): PolicyViolation[] {
  const out: PolicyViolation[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!FLASK_ROUTE.test(lines[i])) continue;
    // The handler def is the next `def` after the (possibly stacked) decorators.
    let j = i + 1;
    while (j < lines.length && !/^\s*(?:async\s+)?def\s/.test(lines[j])) j++;
    if (j >= lines.length) continue;
    const sigEnd = signatureEnd(lines, j);
    const body = extractIndentBody(lines, j, sigEnd);
    // The decorators between the route and the function are where Flask puts
    // `@login_required`, and the signature is where FastAPI puts `Depends(...)`.
    // The route's own path is left out: "/authors" protects nothing.
    const routeArgs = lines[i].replace(/["'][^"']*["']/, "");
    if (!AUTH.test([routeArgs, ...lines.slice(i + 1, sigEnd + 1), body].join("\n"))) {
      out.push({ path, line: j + 1, message: routeMessage(lines[i]) });
    }
  }
  return out;
}

// Resolve a named express handler defined anywhere in the repo (cross-file) and
// return its body text, using the code graph to find the file+line.
function resolveNamedHandlerBody(name: string, ctx: PolicyContext): string | null {
  if (!ctx.index) return null;
  const syms = ctx.index.findByName(name);
  if (syms.length === 0) return null;
  // Every function of that name. With several there is no telling which one this
  // is, and a violation has to be certain, so one that checks is enough to pass.
  const bodies = syms.flatMap((sym) => {
    const file = ctx.files.find((f) => f.path === sym.path);
    return file ? [extractBraceBody(file.content.split("\n"), sym.line - 1)] : [];
  });
  return bodies.length > 0 ? bodies.join("\n") : null;
}

function routeMessage(routeLine: string): string {
  return `This endpoint handler does not call any authentication/authorization check. Org policy requires every endpoint to verify the caller. (route: ${routeLine.trim().slice(0, 80)})`;
}

// Extract a {...} body starting at/after line index `from`, brace-matched.
function extractBraceBody(lines: string[], from: number): string {
  let depth = 0;
  let started = false;
  const collected: string[] = [];
  for (let i = from; i < lines.length; i++) {
    const line = lines[i];
    collected.push(line);
    for (const ch of line) {
      if (ch === "{") {
        depth++;
        started = true;
      } else if (ch === "}") {
        depth--;
      }
    }
    if (started && depth <= 0) break;
  }
  return collected.join("\n");
}

/** Last line of a `def` signature, which formatters break over several. */
function signatureEnd(lines: string[], defLine: number): number {
  let depth = 0;
  for (let i = defLine; i < lines.length; i++) {
    for (const ch of lines[i]) {
      if (ch === "(" || ch === "[") depth++;
      else if (ch === ")" || ch === "]") depth--;
    }
    if (depth <= 0) return i;
  }
  return defLine;
}

// Extract a Python def body by indentation (lines more indented than the def).
function extractIndentBody(lines: string[], defLine: number, sigEnd = defLine): string {
  const defIndent = indentOf(lines[defLine]);
  const out: string[] = [];
  for (let i = sigEnd + 1; i < lines.length; i++) {
    if (lines[i].trim() === "") {
      out.push(lines[i]);
      continue;
    }
    if (indentOf(lines[i]) <= defIndent) break;
    out.push(lines[i]);
  }
  return out.join("\n");
}

function indentOf(line: string): number {
  const m = /^(\s*)/.exec(line);
  return m ? m[1].length : 0;
}
