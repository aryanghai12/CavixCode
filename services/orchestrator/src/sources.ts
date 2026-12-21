import { parseUnifiedDiff } from "@cavix/core";
import { CONVENTION_FILES, RULE_DIR } from "@cavix/context";
import type { ReviewPlatform, PullRef } from "./github/client.ts";

// Reading real source out of GitHub.
//
// Two consumers need it and neither can work from the diff alone: the sandbox
// has to run the code, and the pre-merge gate has to scan the file as it will
// exist after merge. A diff has no imports, no enclosing functions and no
// manifest — it is a description of a change, not a program.

export interface SourceFile {
  path: string;
  content: string;
}

/** Manifests worth fetching so a toolchain can be recognised. */
export const MANIFESTS = ["package.json", "go.mod", "pyproject.toml", "requirements.txt"];

/** Hard cap on files pulled per review — a wide PR must not become a crawl. */
export const MAX_SOURCE_FILES = 12;

/**
 * Fetch the given paths at the reviewed commit, skipping whatever cannot be
 * read. Unreadable files are an ordinary outcome (deleted in this PR, renamed,
 * binary, too large) and must never fail a review, so this never throws.
 */
export async function fetchSources(
  github: ReviewPlatform,
  ref: PullRef,
  paths: string[],
  max = MAX_SOURCE_FILES,
): Promise<SourceFile[]> {
  const wanted = [...new Set(paths)].slice(0, max);
  const fetched = await Promise.all(
    wanted.map(async (path) => {
      try {
        const content = await github.fetchFile(ref, path);
        return content === null ? null : { path, content };
      } catch {
        // One unreadable file must not sink the others.
        return null;
      }
    }),
  );
  return fetched.filter((f): f is SourceFile => f !== null);
}

/** Rule files read per review. A repository with more has a wiki, not rules. */
const MAX_RULE_FILES = 20;

/**
 * The team's own written rules: `.cavix/rules/*` and the convention files that
 * govern the changed paths.
 *
 * They are almost never among the files a pull request touches, so reading only
 * those meant a rule applied on the one pull request that edited it and on no
 * other. A CLAUDE.md counts when it sits at the root or in a directory above a
 * changed file. Where the host cannot list its tree, the root names are tried.
 */
export async function fetchRuleFiles(github: ReviewPlatform, ref: PullRef, changed: string[]): Promise<SourceFile[]> {
  let tree: string[] = [];
  try {
    tree = await github.listTree(ref);
  } catch {
    /* fall back to the well-known names */
  }
  if (tree.length === 0) return fetchSources(github, ref, [...CONVENTION_FILES], MAX_RULE_FILES);

  const above = new Set<string>([""]);
  for (const path of changed) {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) above.add(parts.slice(0, i).join("/"));
  }
  const conventions = new Set(CONVENTION_FILES.map((c) => c.toLowerCase()));
  const wanted = tree.filter((p) => {
    if (p.startsWith(RULE_DIR)) return /\.(?:md|mdc|markdown|txt)$/i.test(p);
    const cut = p.lastIndexOf("/");
    return conventions.has(p.slice(cut + 1).toLowerCase()) && above.has(cut === -1 ? "" : p.slice(0, cut));
  });
  // The team's explicit rules first, so the cap never costs one of those.
  wanted.sort((a, b) => Number(b.startsWith(RULE_DIR)) - Number(a.startsWith(RULE_DIR)) || a.localeCompare(b));
  return fetchSources(github, ref, wanted, MAX_RULE_FILES);
}

/**
 * The files this PR touches, as they exist at the head commit.
 *
 * Only ones with something to read: a binary or a mode change is part of the
 * pull request and has no text for any pass to work on.
 */
export function changedPaths(diff: string): string[] {
  return parseUnifiedDiff(diff)
    .filter((f) => !f.deleted && f.path !== "" && (f.hunks.length > 0 || f.renamedFrom !== undefined))
    .map((f) => f.path);
}
