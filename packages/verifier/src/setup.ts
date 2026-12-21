// Detect a project's build/test setup from its files so the verifier knows how to
// install deps and run a single test + the suite. Best-effort across the common
// ecosystems; returns null when nothing is recognized (→ INCONCLUSIVE).

export interface Command {
  cmd: string;
  args: string[];
}

export interface ProjectSetup {
  language: string;
  framework: string;
  install?: Command;
  /**
   * Container image that has this toolchain. A sandbox on the default (Node)
   * image has no `go` and no `python`, so nothing there could ever run.
   */
  image?: string;
  /** Run one test file. `code` lets a runner that selects by name narrow to it. */
  runTest(testPath: string, code?: string): Command;
  /** Run the existing suite. */
  runSuite(): Command;
  /** Where to put a generated test for a given base name. */
  testPathFor(base: string): string;
}

/**
 * `focus` is the file the finding is about, and it decides first: a repository
 * with a `go.mod` at the root and a Python service beside it is not a Go project
 * to somebody reproducing a bug in the Python.
 */
export function detectSetup(all: Array<{ path: string }>, focus?: string): ProjectSetup | null {
  const family = focus ? familyOf(focus) : null;
  const files = family ? all.filter((f) => familyOf(f.path) === family) : all;

  const set = new Set(files.map((f) => f.path));
  const has = (p: string) => set.has(p);
  const anyExt = (ext: string) => files.some((f) => f.path.endsWith(ext));

  if (has("go.mod") || anyExt(".go")) {
    return {
      language: "go",
      framework: "go test",
      image: "golang:1.26-alpine",
      // Only the generated tests. `-run .` ran the whole package, so any test
      // that was already red "reproduced" whatever the finding claimed.
      runTest: (t, code) => ({ cmd: "go", args: ["test", "-run", goTestPattern(code), "-v", "./" + dir(t)] }),
      runSuite: () => ({ cmd: "go", args: ["test", "./..."] }),
      testPathFor: (base) => `${base}_repro_test.go`,
    };
  }
  if (has("package.json") || anyExt(".mjs") || anyExt(".js") || anyExt(".ts")) {
    // Node's built-in test runner — no install needed for a self-contained test.
    return {
      language: "javascript",
      framework: "node:test",
      runTest: (t) => ({ cmd: process.execPath, args: ["--test", t] }),
      runSuite: () => ({ cmd: process.execPath, args: ["--test"] }),
      testPathFor: (base) => `${base}.repro.test.mjs`,
    };
  }
  if (has("requirements.txt") || has("pyproject.toml") || anyExt(".py")) {
    return {
      language: "python",
      framework: "pytest",
      image: "python:3.13-alpine",
      install: has("requirements.txt") ? { cmd: "pip", args: ["install", "-r", "requirements.txt"] } : undefined,
      runTest: (t) => ({ cmd: "python", args: ["-m", "pytest", "-q", t] }),
      runSuite: () => ({ cmd: "python", args: ["-m", "pytest", "-q"] }),
      testPathFor: (base) => `test_${base}_repro.py`,
    };
  }
  return null;
}

function familyOf(path: string): "go" | "js" | "py" | null {
  if (/\.go$|(?:^|\/)go\.(?:mod|sum)$/.test(path)) return "go";
  if (/\.[mc]?[jt]sx?$|(?:^|\/)package\.json$/.test(path)) return "js";
  if (/\.py$|(?:^|\/)(?:requirements\.txt|pyproject\.toml)$/.test(path)) return "py";
  return null;
}

function goTestPattern(code = ""): string {
  const names = [...code.matchAll(/^func\s+(Test\w+)\s*\(/gm)].map((m) => m[1]);
  return names.length > 0 ? `^(${names.join("|")})$` : ".";
}

function dir(p: string): string {
  const i = p.lastIndexOf("/");
  return i === -1 ? "." : p.slice(0, i);
}
