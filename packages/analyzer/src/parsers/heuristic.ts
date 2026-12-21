import {
  detectLanguage,
  type CallSite,
  type ImportRef,
  type RouteDef,
  type Language,
  type ParsedFile,
  type Parser,
  type SymbolDef,
} from "../parser.ts";

// HeuristicParser extracts definitions, call sites, and imports with line-based
// regexes. It is intentionally simple and language-tolerant: the goal is a useful
// call graph for blast radius and cross-file retrieval, not a compiler-grade AST.
// Anything it misses degrades retrieval gracefully (a missed edge = a missed
// caller), and a tree-sitter parser can replace it behind the Parser port.

// Tokens that look like calls but are control flow / keywords — never callees.
const NON_CALLEES = new Set([
  "if", "for", "while", "switch", "catch", "return", "function", "await",
  "typeof", "super", "constructor", "require", "import", "def", "func",
  "print", "len", "range", "new", "and", "or", "not", "in", "is",
]);

const CALL_RE = /(\b[A-Za-z_$][\w$]*)\s*\(/g;

/**
 * Words suggesting a route declaration line mentions authentication.
 *
 * A HINT, never a verdict. Middleware applied elsewhere is invisible to a
 * line parser, so the most this can honestly support is "this line mentions
 * auth". Reading the ABSENCE of these words as "this route is unprotected"
 * would be guessing about security, which is the worst place to guess.
 */
const AUTH_HINT =
  /\b(auth|authenticate|authorize|requireUser|requireAuth|isAuthenticated|ensureLoggedIn|jwt|passport|guard|protect|session|permission|verifyToken)\b/i;

export class HeuristicParser implements Parser {
  supports(language: Language): boolean {
    return language !== "unknown";
  }

  parse(path: string, source: string): ParsedFile {
    const language = detectLanguage(path);
    const lines = source.split("\n");
    const symbols: SymbolDef[] = [];
    const calls: CallSite[] = [];
    const imports: ImportRef[] = [];
    const routes: RouteDef[] = [];

    // An import list broken over several lines, joined back into one statement.
    // Formatters break any list past the line width, so reading line by line
    // lost the imports of exactly the files with the most of them.
    let pending: { text: string; line: number } | null = null;
    const js = language === "javascript" || language === "typescript";

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].replace(/\r$/, "");
      const lineNo = i + 1;
      if (pending) {
        pending.text += ` ${line.trim()}`;
        const closed = js ? /["']/.test(line) || line.includes(";") : line.includes(")");
        if (closed || lineNo - pending.line > 60) {
          this.collectImports(language, js ? pending.text : pending.text.replace(/[()]/g, " "), pending.line, imports);
          pending = null;
        }
        continue;
      }
      if (js ? /^\s*(?:import|export)\s+(?:type\s+)?(?:[\w$]+\s*,\s*)?\{[^}]*$/.test(line) && !/[=(]/.test(line) : language === "python" && /^\s*from\s+[\w.]+\s+import\s+\([^)]*$/.test(line)) {
        pending = { text: line, line: lineNo };
        continue;
      }
      this.collectDefs(language, line, lineNo, symbols);
      this.collectImports(language, line, lineNo, imports);
      this.collectCalls(line, lineNo, calls);
      this.collectRoutes(line, lineNo, routes);
    }
    return { path, language, symbols, calls, imports, ...(routes.length > 0 ? { routes } : {}) };
  }

  /**
   * HTTP entry points, across the shapes people actually write.
   *
   * Line-based and framework-agnostic on purpose: it recognises the SHAPE of a
   * route declaration rather than a list of libraries, so a framework nobody
   * here has heard of still registers as long as it looks like the others.
   *
   * Every miss costs a sentence on a review. Every false positive would claim a
   * route that does not exist, so the patterns require both a verb and a
   * string that starts with "/".
   */
  private collectRoutes(line: string, lineNo: number, out: RouteDef[]): void {
    const guarded = AUTH_HINT.test(line);
    const push = (method: string, route: string) => {
      if (route.startsWith("/")) out.push({ method: method.toUpperCase(), route, line: lineNo, guarded });
    };

    // An HTTP CLIENT call has the same shape as a route and is its opposite:
    // `axios.get("/api/users")` consumes an endpoint, it does not declare one.
    if (/\b(?:axios|\$?http|https|httpClient|apiClient|client|fetcher|requests?|got|ky|superagent|session|cache|storage|localStorage|sessionStorage|map|params|headers)\s*\.\s*(?:get|post|put|patch|delete|head|options)\s*\(/i.test(line)) return;

    // app.get("/x"), router.post('/x'), r.Get("/x"), srv.Delete(`/x`)
    let m = /\.\s*(get|post|put|patch|delete|head|options|all|use)\s*\(\s*["'`]([^"'`]+)["'`]/i.exec(line);
    if (m) {
      push(m[1].toLowerCase() === "all" || m[1].toLowerCase() === "use" ? "ANY" : m[1], m[2]);
      return;
    }
    // Go: mux.HandleFunc("/x", h), http.Handle("/x", h)
    m = /\.\s*Handle(?:Func)?\s*\(\s*"([^"]+)"/.exec(line);
    if (m) {
      push("ANY", m[1]);
      return;
    }
    // Python decorators: @app.route("/x", methods=["POST"]), @app.get("/x")
    m = /^\s*@\s*[\w.]+\.\s*(route|get|post|put|patch|delete)\s*\(\s*["']([^"']+)["']/i.exec(line);
    if (m) {
      const verb = m[1].toLowerCase() === "route" ? (/methods\s*=\s*\[\s*["'](\w+)/i.exec(line)?.[1] ?? "ANY") : m[1];
      push(verb, m[2]);
    }
  }

  private collectDefs(lang: Language, line: string, lineNo: number, out: SymbolDef[]): void {
    const push = (name: string, kind: string) => {
      if (name && !NON_CALLEES.has(name)) out.push({ name, line: lineNo, kind });
    };
    if (lang === "javascript" || lang === "typescript") {
      let m = /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/.exec(line);
      if (m) push(m[1], "function");
      m = /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)\s*(?::[^=]+)?=>|[A-Za-z_$][\w$]*\s*=>|function\b)/.exec(line);
      if (m) push(m[1], "function");
      m = /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/.exec(line);
      if (m) push(m[1], "class");
      // class method: "name(args) {" or "name(args): Type {", not preceded by a
      // keyword. The brace is required: without it every call statement in a
      // codebase that omits semicolons read as the definition of a method.
      m = /^\s*(?:public\s+|private\s+|protected\s+|static\s+|override\s+|readonly\s+|async\s+|get\s+|set\s+)*[*#]?\s*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\([^)]*\)\s*(?::[^{=]+)?\{(?:.*\}\s*;?)?\s*$/.exec(line);
      if (m && !/\b(function|if|for|while|switch|catch|return)\b/.test(line)) push(m[1], "method");
    } else if (lang === "python") {
      const m = /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/.exec(line);
      if (m) push(m[1], "function");
      const c = /^\s*class\s+([A-Za-z_]\w*)/.exec(line);
      if (c) push(c[1], "class");
    } else if (lang === "go") {
      // func Name( ... )  OR  func (recv T) Name( ... )
      let m = /^\s*func\s+([A-Za-z_]\w*)\s*\(/.exec(line);
      if (m) push(m[1], "function");
      m = /^\s*func\s*\([^)]*\)\s*([A-Za-z_]\w*)\s*\(/.exec(line);
      if (m) push(m[1], "method");
    }
  }

  private collectImports(lang: Language, line: string, lineNo: number, out: ImportRef[]): void {
    if (lang === "javascript" || lang === "typescript") {
      // Every form that names a module: side-effect, default, namespace, named,
      // `import type`, and re-exports, which are imports that also export.
      let m = /^\s*(?:import\s+(?:([^"']*?)\s*from\s*)?|export\s+([^"'=]*?)\s*from\s*)["']([^"']+)["']/.exec(line);
      if (m) {
        const clause = m[1] ?? m[2] ?? "";
        const named = /\{([^}]*)\}/.exec(clause)?.[1] ?? "";
        const names = named.split(",").map((s) => s.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0].trim()).filter(Boolean);
        const dflt = /^(?:type\s+)?([A-Za-z_$][\w$]*)\s*(?:,|$)/.exec(clause.trim())?.[1];
        if (dflt && dflt !== "type") names.push(dflt);
        out.push({ module: m[3], names, line: lineNo });
        return;
      }
      m = /\brequire\(\s*["']([^"']+)["']\s*\)/.exec(line);
      if (m) out.push({ module: m[1], names: [], line: lineNo });
    } else if (lang === "python") {
      let m = /^\s*from\s+([\w.]+)\s+import\s+(.+)$/.exec(line);
      if (m) {
        const names = m[2].split(",").map((s) => s.trim().split(/\s+as\s+/)[0].trim()).filter(Boolean);
        out.push({ module: m[1], names, line: lineNo });
        return;
      }
      m = /^\s*import\s+([\w.]+)/.exec(line);
      if (m) out.push({ module: m[1], names: [], line: lineNo });
    } else if (lang === "go") {
      const m = /^\s*(?:import\s+)?(?:[A-Za-z_.][\w]*\s+)?"([^"]+)"\s*(?:\/\/.*)?$/.exec(line);
      if (m) out.push({ module: m[1], names: [], line: lineNo });
    }
  }

  private collectCalls(line: string, lineNo: number, out: CallSite[]): void {
    // We scan every line, including definition lines: a def line like
    // `function refresh(t){ return validateToken(t); }` carries a real call
    // (validateToken) plus the def name itself (refresh). The def-name match
    // becomes a self-edge, which the indexer filters, so nothing is lost and
    // same-line calls are captured.
    CALL_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = CALL_RE.exec(line)) !== null) {
      const callee = m[1];
      if (!NON_CALLEES.has(callee)) out.push({ callee, line: lineNo });
    }
  }
}
