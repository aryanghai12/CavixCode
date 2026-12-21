import { httpId, type ProvidedInterface } from "./types.ts";

// Extract the interfaces a repo PROVIDES from its contract/metadata files:
// OpenAPI (JSON), protobuf services, GraphQL SDL, and the published package name.

export interface RepoFile {
  path: string;
  content: string;
}

export function extractProviders(repo: string, file: RepoFile): ProvidedInterface[] {
  const p = file.path.toLowerCase();
  // Check specific filenames before the generic .json (package.json is also .json).
  if (p.endsWith("package.json")) return packageProviders(repo, file);
  if (p.endsWith("go.mod")) return goModProviders(repo, file);
  if (p.endsWith(".json")) return openApiProviders(repo, file);
  if (p.endsWith(".proto")) return protoProviders(repo, file);
  if (p.endsWith(".graphql") || p.endsWith(".gql")) return graphqlProviders(repo, file);
  return [];
}

const HTTP_METHODS = new Set(["get", "post", "put", "patch", "delete", "head", "options"]);

function openApiProviders(repo: string, file: RepoFile): ProvidedInterface[] {
  let spec: { openapi?: string; swagger?: string; paths?: Record<string, Record<string, unknown>>; name?: string };
  try {
    spec = JSON.parse(file.content);
  } catch {
    return [];
  }
  if (!spec.paths || (!spec.openapi && !spec.swagger)) return [];
  const out: ProvidedInterface[] = [];
  for (const [path, item] of Object.entries(spec.paths)) {
    for (const method of Object.keys(item ?? {})) {
      if (HTTP_METHODS.has(method.toLowerCase())) {
        out.push({ repo, kind: "http", id: httpId(method, path), sourceFile: file.path });
      }
    }
  }
  return out;
}

function protoProviders(repo: string, file: RepoFile): ProvidedInterface[] {
  const pkg = /^\s*package\s+([\w.]+)\s*;/m.exec(file.content)?.[1];
  const out: ProvidedInterface[] = [];
  const text = file.content.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  const svcRe = /\bservice\s+(\w+)\s*\{/g;
  let m: RegExpExecArray | null;
  while ((m = svcRe.exec(text)) !== null) {
    const service = m[1];
    // Brace-matched: an rpc may carry an `{ option ... }` block of its own, and
    // stopping at the first `}` lost every rpc declared after it.
    const body = blockFrom(text, svcRe.lastIndex);
    const rpcRe = /rpc\s+(\w+)\s*\(/g;
    let r: RegExpExecArray | null;
    while ((r = rpcRe.exec(body)) !== null) {
      const id = `${pkg ? pkg + "." : ""}${service}/${r[1]}`;
      out.push({ repo, kind: "grpc", id, sourceFile: file.path });
    }
  }
  return out;
}

function graphqlProviders(repo: string, file: RepoFile): ProvidedInterface[] {
  const out: ProvidedInterface[] = [];
  for (const root of ["Query", "Mutation", "Subscription"]) {
    // Every block, including `extend type Query`, which is how a schema split
    // across files declares nearly all of its fields.
    for (const m of file.content.matchAll(new RegExp(`\\btype\\s+${root}\\b[^{]*\\{`, "g"))) {
      for (const line of blockFrom(file.content, m.index + m[0].length).split("\n")) {
        const field = /^\s*(\w+)\s*[(:]/.exec(line)?.[1];
        if (field) out.push({ repo, kind: "graphql", id: `${root}.${field}`, sourceFile: file.path });
      }
    }
  }
  return out;
}

/** The text from `start` to the brace that closes the one just before it. */
function blockFrom(text: string, start: number): string {
  let depth = 1;
  for (let i = start; i < text.length; i++) {
    if (text[i] === "{") depth++;
    else if (text[i] === "}" && --depth === 0) return text.slice(start, i);
  }
  return text.slice(start);
}

function packageProviders(repo: string, file: RepoFile): ProvidedInterface[] {
  try {
    const pkg = JSON.parse(file.content) as { name?: string };
    if (pkg.name) return [{ repo, kind: "package", id: pkg.name, sourceFile: file.path }];
  } catch {
    /* ignore */
  }
  return [];
}

function goModProviders(repo: string, file: RepoFile): ProvidedInterface[] {
  const mod = /^\s*module\s+(\S+)/m.exec(file.content)?.[1];
  return mod ? [{ repo, kind: "package", id: mod, sourceFile: file.path }] : [];
}
