// A minimal, dependency-free YAML subset parser — enough for `.cavix.yaml`
// (nested maps, block and inline [a, b] lists of scalars, string/bool/number
// values, any consistent indentation, # comments on their own line or trailing). Not a full YAML implementation; `.cavix.json` is fully supported
// via JSON.parse for anything more complex.

export function parseSimpleYaml(text: string): unknown {
  const lines = text
    .split("\n")
    .map((raw) => ({ indent: /^ */.exec(raw)![0].length, content: stripComment(raw.trim()) }))
    .filter((l) => l.content !== "" && l.content !== "---");

  let i = 0;

  function parseBlock(indent: number): unknown {
    if (i < lines.length && lines[i].indent === indent && lines[i].content.startsWith("- ")) {
      const arr: unknown[] = [];
      while (i < lines.length && lines[i].indent === indent && lines[i].content.startsWith("- ")) {
        arr.push(coerce(lines[i].content.slice(2).trim()));
        i++;
      }
      return arr;
    }
    const obj: Record<string, unknown> = {};
    while (i < lines.length && lines[i].indent === indent) {
      const m = /^([^:]+):(?:\s+(.*))?$/.exec(lines[i].content);
      if (!m) {
        i++;
        continue;
      }
      const key = m[1].trim().replace(/^["']|["']$/g, "");
      const rest = (m[2] ?? "").trim();
      i++;
      if (rest === "") {
        // A list may sit at the same indentation as its key, and usually does in
        // hand-written YAML.
        const nested = i < lines.length && (lines[i].indent > indent || (lines[i].indent === indent && lines[i].content.startsWith("- ")));
        obj[key] = nested ? parseBlock(lines[i].indent) : null;
      } else {
        obj[key] = coerce(rest);
      }
    }
    return obj;
  }

  return lines.length ? parseBlock(lines[0].indent) : {};
}

/**
 * Drop a comment. `autoReview: false # while we migrate` used to parse as the
 * string "false # while we migrate", which is not a boolean, so the setting was
 * ignored and the default applied with no warning.
 */
function stripComment(s: string): string {
  if (s.startsWith("#")) return "";
  let quote = "";
  for (let i = 0; i < s.length; i++) {
    if (quote) {
      if (s[i] === quote) quote = "";
    } else if (s[i] === '"' || s[i] === "'") quote = s[i];
    else if (s[i] === "#" && /\s/.test(s[i - 1])) return s.slice(0, i).trimEnd();
  }
  return s;
}

function coerce(v: string): unknown {
  if (v.startsWith("[") && v.endsWith("]")) {
    const inner = v.slice(1, -1).trim();
    return inner === "" ? [] : (inner.match(/"[^"]*"|'[^']*'|[^,]+/g) ?? []).map((x) => coerce(x.trim()));
  }
  const s = v.replace(/^["']|["']$/g, "");
  if (v === "true") return true;
  if (v === "false") return false;
  if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v);
  return s;
}
