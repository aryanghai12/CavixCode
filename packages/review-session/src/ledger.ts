import { createHash } from "node:crypto";
import { parseUnifiedDiff, renameMap, SEVERITY_RANK, type Finding, type Severity } from "@cavix/core";

// The per-pull-request finding ledger: the memory that makes a re-review a
// CONTINUATION of the last one rather than a fresh opinion that replaces it.
//
// The bug this exists for is specific and it shipped for a long time. Every
// review computed its merge verdict from its own findings alone, so a pull
// request with three open findings, one of them fixed and pushed, was re-reviewed
// from scratch — and if the second pass did not happen to re-report the other
// two, the check went green and the merge button unlocked. Nothing anywhere
// remembered that those two had ever been raised.
//
// The re-review was never the problem. The diff has always been the whole pull
// request (`base...head`), not the pushed commit. The problem was that the
// VERDICT had no memory, and a language model is not a function: the same diff
// reviewed twice does not reliably produce the same set of findings. So the
// verdict cannot be "what did the model say this time". It has to be "what has
// been raised on this pull request and not since dealt with".
//
// Three rules, and the first is the one that makes the other two safe:
//
//   1. A finding is never cleared by silence. It is cleared when the CODE MOVED
//      and the reviewer then did not raise it again. If the file is byte-for-byte
//      what it was when the finding was raised, the finding cannot have been
//      fixed, and no amount of model silence is allowed to say otherwise.
//   2. What "the code moved" means is measured, not guessed: a digest of that
//      file's hunks in the unified diff. It needs no extra API call, no second
//      diff, and no line-shift arithmetic, and it works identically on all five
//      hosts because by this point every one of them has produced a unified diff.
//   3. Anything this module cannot measure stays OPEN. A finding carried forward
//      by mistake costs somebody a conversation; a finding cleared by mistake
//      costs them the defect it described.

/** How a ledger entry left the open set. */
export type Resolution =
  /** The file changed and the re-review no longer raised it. */
  | "fixed"
  /** The file left the pull request entirely (the change was reverted). */
  | "reverted"
  /** A human dismissed it, from the dashboard or "@cavixcode resolve". */
  | "dismissed"
  /**
   * Cavix took it back: the checks that raised it no longer do, or the grounding
   * judge re-read the current code and refuted it. A finding an older, buggier
   * version of Cavix raised (a demo placeholder flagged as a leaked key, say)
   * must not stay open forever just because nobody edited the file.
   */
  | "withdrawn";

export type EntryState = "open" | "resolved" | "dismissed";

/**
 * One finding, tracked across every review this pull request receives.
 *
 * The line number is recorded but is NOT part of the identity: a fix somewhere
 * else in the file shifts every line below it, and an identity that moved with
 * the line would have reported each shifted finding as brand new on every push.
 */
export interface LedgerEntry {
  /** Stable across reviews and across line shifts. See `fingerprintOf`. */
  fingerprint: string;
  path: string;
  /** Where it was last seen. A hint for the reader, never part of identity. */
  line: number;
  severity: string;
  category: string;
  title: string;
  /** The head commit this was first raised against. */
  firstSeenSha: string;
  firstSeenAt: string;
  /** The head commit of the most recent review that raised it. */
  lastSeenSha: string;
  lastSeenAt: string;
  /** How many reviews have raised it. A finding at 4 has survived three pushes. */
  timesReported: number;
  /**
   * Digest of this file's hunks in the diff, as of `lastSeenSha`.
   *
   * This is the whole resolution mechanism. Equal digest means the file's
   * changed content is byte-identical to when the finding was last raised, so
   * the finding is still there whatever the reviewer said this time.
   */
  fileDigest: string;
  /**
   * The named region (enclosing symbol) this finding sits in, when the diff
   * placed it in one.
   *
   * Absent on every entry written before regions existed, and absent whenever
   * git did not name the hunk. Both cases fall back to `fileDigest`, so an old
   * ledger keeps behaving exactly as it did.
   */
  regionKey?: string;
  /** Digest of that region as of `lastSeenSha`. Only meaningful with `regionKey`. */
  regionDigest?: string;
  /** The path this entry had before a rename moved it. Audit trail only. */
  renamedFrom?: string;
  /**
   * The rule that raised this, for deterministic findings.
   *
   * Stored because the fingerprint is built from it, and a rename has to rebuild
   * the fingerprint at the new path. Without it the identity of every rule-based
   * finding becomes unrecoverable the moment its file moves.
   */
  ruleId?: string;
  /**
   * What the finding said, trimmed. Kept so a later review can ask the model
   * "is THIS still true of the code now?" rather than guessing from digests.
   */
  body?: string;
  /**
   * The exact replacement for lines `line`..`endLine`, as last posted. What
   * "@cavixcode fix" applies, so it is kept only while it still matches the
   * head it was written against (see `lastSeenSha`).
   */
  suggestion?: string;
  endLine?: number;
  /** The sandbox ran this exact suggestion and watched it resolve the reproduction. */
  fixProven?: boolean;
  state: EntryState;
  resolvedAt?: string;
  resolvedSha?: string;
  resolution?: Resolution;
}

/** Everything Cavix remembers about one pull request. */
export interface PrLedger {
  entries: LedgerEntry[];
  /**
   * Reviews actually POSTED on this pull request. The per-PR budget counts this,
   * not webhooks received: a review that failed before it reached the pull
   * request cost the customer nothing and must not cost them an allowance.
   */
  reviewsUsed: number;
  updatedAt?: string;
  /**
   * The head and base the last review folded into this ledger.
   *
   * Stored so the NEXT review can tell an ordinary push from a rebase without
   * asking the host a second question. Optional, so a ledger written before this
   * existed simply makes no claim about the history and reconciles exactly as it
   * always did.
   */
  lastHeadSha?: string;
  lastBaseSha?: string;
}

export const EMPTY_LEDGER: PrLedger = { entries: [], reviewsUsed: 0 };

/**
 * Cap on entries kept per pull request.
 *
 * The whole ledger rides in one snapshot row, so it cannot grow without bound.
 * Resolved entries are dropped first and oldest-first: they are history, while
 * an open entry is load-bearing for the verdict and is never dropped to make
 * room.
 */
export const MAX_ENTRIES = 400;

/**
 * The identity of a finding across reviews.
 *
 * Deliberately excludes the line number. Two reviews of the same unfixed defect
 * routinely disagree about its line by a few, because a fix earlier in the file
 * shifted it, and a line-sensitive identity reported that as a resolution plus a
 * new finding. It also excludes the body, which is model prose and differs on
 * every single run.
 *
 * `ruleId` is used where there is one (deterministic scanners and the policy
 * gate), because it is exactly this: a stable name for one defect. Model
 * findings have none, so the title is normalised down to its words instead.
 */
export function fingerprintOf(f: Finding): string {
  if (f.fingerprint && /^[0-9a-f]{6,64}$/.test(f.fingerprint)) return f.fingerprint;
  const identity = f.ruleId?.trim() ? `rule:${f.ruleId.trim()}` : `title:${normaliseTitle(f.title)}`;
  return createHash("sha1")
    .update(`${f.path}\u0000${f.category}\u0000${identity}`)
    .digest("hex")
    .slice(0, 16);
}

/**
 * Reduce a title to the words that carry it.
 *
 * Models rephrase. "Missing null check on `user`" and "Missing null check on
 * user" are the same finding, and punctuation, backticks, case and spacing are
 * the only things that separate them. Numbers are kept: "off by one at index 3"
 * and "off by one at index 7" are genuinely different.
 */
function normaliseTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/[`'"]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/**
 * A digest per file of that file's hunks in the diff.
 *
 * Hunk headers are included as well as the lines, so a change that only MOVES
 * code within a file still reads as a change. Context lines are included too:
 * an edit two hundred lines away introduces or resizes a hunk, and a file whose
 * hunks changed at all is a file where a fix could plausibly live.
 *
 * A path absent from the map has no hunks in this diff, which is a real and
 * different state from "unchanged" — see `reconcile`.
 */
export function fileDigests(diff: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const file of parseUnifiedDiff(diff)) {
    if (!file.path) continue;
    const h = createHash("sha1");
    h.update(file.deleted ? "deleted\n" : "present\n");
    for (const hunk of file.hunks) {
      h.update(`${hunk.header}\u0000${hunk.newStart}\u0000${hunk.newLines}\n`);
      for (const line of hunk.lines) h.update(`${line.kind}\u0000${line.content}\n`);
    }
    out.set(file.path, h.digest("hex").slice(0, 16));
  }
  return out;
}

/**
 * One file's changed content, measured in PIECES rather than whole.
 *
 * Sits alongside `fileDigests`, never replacing it. The whole-file digest is
 * what every stored ledger entry was written with, and recomputing it a new way
 * would make every one of them compare unequal on the first review after a
 * deploy, which is a mass false "fixed" across every open pull request. So the
 * coarse measurement is frozen and this is added next to it.
 *
 * What it fixes is precise. A finding at line 40; somebody edits line 900 of the
 * same file; the file digest changes; the reviewer does not re-raise the
 * finding; and a defect nobody touched is reported as fixed. The file moved. The
 * finding's code did not, and that was always the question being asked.
 */
export interface FileRegions {
  /**
   * Digest per named region, keyed by the enclosing symbol git wrote after the
   * `@@` marker. Only symbols git actually named appear here.
   */
  bySymbol: Record<string, string>;
  /** New-file line ranges, so a finding's line can be placed in a region. */
  ranges: Array<{ start: number; end: number; symbol: string }>;
}

/** The separator inside a digest. A byte that cannot occur in source text. */
const SEP = "\u0000";

/**
 * Digest each file's hunks per enclosing symbol.
 *
 * A symbol can own several hunks (a function edited in two places), and ALL of
 * them go into one hash: the region has moved only when the whole region has
 * moved. A hunk git could not name has no region, and the file digest decides
 * for anything inside it, which is exactly the behaviour that shipped.
 */
export function regionDigests(diff: string): Map<string, FileRegions> {
  const out = new Map<string, FileRegions>();
  for (const file of parseUnifiedDiff(diff)) {
    if (!file.path) continue;
    const perSymbol = new Map<string, ReturnType<typeof createHash>>();
    const ranges: FileRegions["ranges"] = [];

    for (const hunk of file.hunks) {
      const symbol = symbolFromHeader(hunk.header);
      if (symbol === "") continue;
      let h = perSymbol.get(symbol);
      if (!h) {
        h = createHash("sha1");
        perSymbol.set(symbol, h);
      }
      h.update([hunk.header, hunk.newStart, hunk.newLines].join(SEP) + "\n");
      for (const line of hunk.lines) h.update([line.kind, line.content].join(SEP) + "\n");
      ranges.push({
        start: hunk.newStart,
        // A hunk covering zero new lines (a pure deletion) still occupies the
        // position it deleted from, so give it one line of extent rather than an
        // empty range no finding could ever fall inside.
        end: hunk.newStart + Math.max(1, hunk.newLines) - 1,
        symbol,
      });
    }

    if (perSymbol.size === 0) continue;
    const bySymbol: Record<string, string> = {};
    for (const [name, h] of perSymbol) bySymbol[name] = h.digest("hex").slice(0, 16);
    out.set(file.path, { bySymbol, ranges });
  }
  return out;
}

/**
 * Pull the enclosing symbol out of a git hunk header.
 *
 * git's funcname heuristic put it there, so this only has to recognise the
 * common shapes. Anything it cannot read yields "", which means that hunk has no
 * region and the file digest decides. Guessing here would be worse than not
 * guessing: a wrong region name compares equal to nothing and would carry a
 * finding forever.
 */
function symbolFromHeader(header: string): string {
  const h = header.trim();
  if (h === "") return "";
  const declared =
    /(?:function|func|class|struct|interface|type|def|fn|impl|trait|module|namespace|enum)\s+([A-Za-z_$][\w$]*)/.exec(h);
  if (declared) return declared[1];
  const called = /([A-Za-z_$][\w$]*)\s*\(/.exec(h);
  if (called) return called[1];
  return "";
}

/**
 * The region a line falls in, or "" when it falls in none.
 *
 * Later ranges win, so where hunks overlap the tighter one decides.
 */
function regionAt(regions: FileRegions | undefined, line: number): string {
  if (!regions || line <= 0) return "";
  let found = "";
  for (const r of regions.ranges) {
    if (line >= r.start && line <= r.end) found = r.symbol;
  }
  return found;
}

export interface ReconcileInput {
  /** What Cavix remembered before this review. */
  prior: PrLedger;
  /** What this review found, AFTER verification has suppressed anything it disproved. */
  findings: Finding[];
  /** The diff this review read: the whole pull request, not the pushed commit. */
  diff: string;
  /** The head commit this review ran against. */
  headSha: string;
  /**
   * The merge base this diff was computed against.
   *
   * Optional, and its absence means "not measured" rather than "unchanged":
   * without it no claim is made about the history, and reconciliation behaves
   * exactly as it did before it existed.
   */
  baseSha?: string;
  /** The head the ledger was last written against. */
  priorHeadSha?: string;
  /** The base the ledger was last written against. */
  priorBaseSha?: string;
  /**
   * Is `headSha` a descendant of `priorHeadSha`?
   *
   * False means the branch was force-pushed. Undefined means nobody looked, and
   * an unasked question is not a "no": only an explicit false triggers the
   * conservative path.
   */
  linearHistory?: boolean;
  /**
   * Per-entry answers from re-reading the CURRENT code, keyed by fingerprint:
   * "fixed" when the code at the finding no longer has the problem, "open" when
   * it still does.
   *
   * This is what a re-review should decide resolution on. The digest rule below
   * only knows that a file changed, so editing line 300 used to "fix" a finding
   * on line 12. A verdict, when present, wins over the digest for any entry
   * whose file changed; an entry whose file is byte-identical stays open
   * whatever a verdict says, because nothing can have fixed it.
   */
  verdicts?: ReadonlyMap<string, "fixed" | "open">;
  /**
   * Open entries Cavix itself withdraws this review, by fingerprint.
   *
   * Withdrawal is not resolution by silence. It is a positive answer from a
   * check: the deterministic rule that raised the entry ran again over the
   * current file and did not raise it, or the grounding judge read the current
   * code and refuted it. It applies whatever the digests say, because a false
   * positive in byte-identical code is still a false positive.
   */
  withdrawn?: ReadonlySet<string>;
  /** Injected so tests need no clock. */
  now?: () => Date;
}

export interface ReconcileResult {
  /** The state to persist. Replaces the prior ledger wholesale. */
  ledger: PrLedger;
  /**
   * Still open, and NOT raised by this review.
   *
   * These are the reason this module exists. Each one was raised earlier, the
   * file it lives in has not changed since, and this review did not mention it.
   * They count towards the merge verdict exactly as if this review had raised
   * them, because as far as anything measurable goes, they are still there.
   */
  carried: LedgerEntry[];
  /** Raised earlier, and cleared by this review. Reported so the PR can say so. */
  resolved: LedgerEntry[];
  /** Raised for the first time by this review. */
  fresh: Finding[];
  /**
   * Raised again although a person dismissed it, in code that has not changed
   * since. The caller must not post these: "@cavixcode resolve" promises that
   * nothing comes back unless the code does.
   */
  muted: Finding[];
  /** Raised by this review and also raised before: the ones being ignored. */
  repeated: LedgerEntry[];
  /**
   * The history was rewritten (rebased or force-pushed), so NOTHING was cleared.
   *
   * The review has to say this. A reader who pushed a fix and sees it not
   * acknowledged deserves the reason, and the reason is that the evidence for
   * clearing anything was measured against a history that no longer exists.
   */
  historyRewritten: boolean;
  /** Entries whose file was renamed under them, carried across to the new path. */
  renamed: LedgerEntry[];
}

/**
 * Fold this review into the pull request's ledger.
 *
 * Pure, and deliberately so: it takes the prior state, this review's findings
 * and this review's diff, and returns the next state. Nothing here reads a
 * clock it was not given, talks to a network, or mutates its input, which is
 * what makes the resolution rule testable without infrastructure.
 */
export function reconcile(input: ReconcileInput): ReconcileResult {
  const at = (input.now ?? (() => new Date()))().toISOString();
  const digests = fileDigests(input.diff);
  const regions = regionDigests(input.diff);
  const sha = input.headSha;

  // Renames first, before a single digest is compared.
  //
  // git tells us `refund.ts` became `refunds.ts`. Nothing else here would: the
  // old path simply vanishes from the diff and the new one has never been seen,
  // so every finding in that file would be cleared as "reverted" AND re-raised
  // as brand new. The review would claim it fixed four things and found four
  // more, on a change that renamed a file.
  const renames = renameMap(parseUnifiedDiff(input.diff));
  const priorEntries = renames.size === 0 ? input.prior.entries : migrateRenames(input.prior.entries, renames);
  const renamed = renames.size === 0 ? [] : priorEntries.filter((e) => e.renamedFrom !== undefined && e.state === "open");

  // Was the history rewritten under us?
  //
  // After a rebase every file's hunks differ, because the base they are computed
  // against moved. Every open finding would see a changed digest, and every one
  // the reviewer did not happen to raise again would clear. A rebase could wipe
  // the ledger clean without a line of the author's code being fixed.
  //
  // Only an explicit measurement counts. A caller that passes neither base makes
  // no claim, and no claim is not a rewrite.
  //
  // Knowing that the new head descends from the old one settles it: nothing was
  // rewritten. Without that answer the base is the only hint there is, and it is
  // a poor one, because a host reports the TIP of the target branch, which moves
  // whenever anybody merges anything.
  const rebased =
    input.linearHistory === undefined && input.baseSha !== undefined && input.priorBaseSha !== undefined && input.baseSha !== input.priorBaseSha;
  const forced = input.linearHistory === false;
  const historyRewritten = rebased || forced;

  // This review's findings, by identity. Two findings can share a fingerprint
  // (the same defect reported by two agents that adjudication did not merge);
  // the first wins, and the duplicate is simply not a separate entry.
  const reported = new Map<string, Finding>();
  for (const f of input.findings) {
    const fp = fingerprintOf(f);
    if (!reported.has(fp)) reported.set(fp, f);
  }

  const next: LedgerEntry[] = [];
  const muted: Finding[] = [];
  const carried: LedgerEntry[] = [];
  const resolved: LedgerEntry[] = [];
  const repeated: LedgerEntry[] = [];

  for (const prev of priorEntries) {
    // History. Kept for the audit trail and for `MAX_ENTRIES` to trim, never
    // re-opened: a human who dismissed a finding does not want it back on the
    // next push, and a fix that was verified once stays fixed.
    if (prev.state !== "open") {
      const again = prev.state === "dismissed" ? reported.get(prev.fingerprint) : undefined;
      // A dismissal answers for the code as it was. The policy gate is the
      // owner's own rule and is not one person's to wave away.
      if (again && again.immutable !== true && (historyRewritten || !codeMoved(prev, digests, regions))) {
        muted.push(again);
        reported.delete(prev.fingerprint);
        // Re-stamped, so the comparison next time is against today's diff.
        next.push({ ...prev, fileDigest: digests.get(prev.path) ?? "", ...regionStamp(regions.get(prev.path), again.line) });
        continue;
      }
      next.push(prev);
      continue;
    }

    const hit = reported.get(prev.fingerprint);
    if (hit) {
      // Raised again. Still open, and now we know how long it has been ignored.
      const entry: LedgerEntry = {
        ...prev,
        line: hit.line,
        severity: hit.severity,
        title: hit.title,
        lastSeenSha: sha,
        lastSeenAt: at,
        timesReported: prev.timesReported + 1,
        ...(hit.body ? { body: trimBody(hit.body) } : {}),
        ...fixStamp(hit),
        fileDigest: digests.get(prev.path) ?? "",
        ...regionStamp(regions.get(prev.path), hit.line),
      };
      next.push(entry);
      repeated.push(entry);
      // Claimed by an existing entry, so it is not a new finding.
      reported.delete(prev.fingerprint);
      continue;
    }

    if (input.withdrawn?.has(prev.fingerprint)) {
      const entry: LedgerEntry = {
        ...prev,
        state: "resolved",
        resolution: "withdrawn",
        resolvedAt: at,
        resolvedSha: sha,
      };
      next.push(entry);
      resolved.push(entry);
      continue;
    }

    // Not raised this time. The ONLY question that matters is whether the code
    // it pointed at has moved since it was raised.
    const current = digests.get(prev.path);

    if (historyRewritten) {
      // The digests are not comparable across a rewritten history, so there is
      // nothing to measure and rule 3 applies: what cannot be measured stays
      // open. Re-stamp against the new diff so the NEXT push, which will be
      // ordinary, resolves normally.
      const region = regions.get(prev.path);
      const entry: LedgerEntry = {
        ...prev,
        fileDigest: current ?? prev.fileDigest,
        ...regionStamp(region, prev.line),
      };
      next.push(entry);
      carried.push(entry);
      continue;
    }

    if (current === undefined && prev.fileDigest !== "") {
      // The file had hunks when this was raised and has none now: it is no
      // longer part of this pull request at all. Nothing is left to fix.
      const entry: LedgerEntry = {
        ...prev,
        state: "resolved",
        resolution: "reverted",
        resolvedAt: at,
        resolvedSha: sha,
      };
      next.push(entry);
      resolved.push(entry);
      continue;
    }

    if ((current ?? "") === prev.fileDigest) {
      // Byte-identical. The reviewer went quiet about a defect in code nobody
      // has touched, which is a statement about the reviewer and not about the
      // code. Carry it, and let it hold the merge exactly as it did before.
      //
      // This is also where an OFF-DIFF finding lands, permanently: it never had
      // hunks, so its digest is "" on both sides and it stays open until the
      // file enters the pull request or a human dismisses it. That is correct.
      // Nothing about it has changed.
      const entry: LedgerEntry = { ...prev };
      next.push(entry);
      carried.push(entry);
      continue;
    }

    // The FILE moved. Before letting that clear the finding, ask the narrower
    // question: did the finding's own REGION move?
    //
    // This is the difference between "somebody edited this file" and "somebody
    // edited the code this finding is about". A fix at line 900 changes the file
    // digest and says nothing whatsoever about a defect at line 40. Clearing on
    // the file digest alone is a false "fixed" on a defect nobody touched, which
    // is the same class of failure as clearing on silence.
    const verdict = input.verdicts?.get(prev.fingerprint);
    if (verdict === "open") {
      const entry: LedgerEntry = { ...prev, fileDigest: current ?? "" };
      next.push(entry);
      carried.push(entry);
      continue;
    }
    if (verdict === "fixed") {
      const entry: LedgerEntry = {
        ...prev,
        state: "resolved",
        resolution: "fixed",
        resolvedAt: at,
        resolvedSha: sha,
      };
      next.push(entry);
      resolved.push(entry);
      continue;
    }

    const region = regions.get(prev.path);
    if (prev.regionKey && prev.regionDigest) {
      const now = region?.bySymbol[prev.regionKey];
      if (now !== undefined && now === prev.regionDigest) {
        // The region is byte-identical. The file moved elsewhere.
        const entry: LedgerEntry = { ...prev, fileDigest: current ?? "" };
        next.push(entry);
        carried.push(entry);
        continue;
      }
      // The region is gone from the diff entirely, which is not the same as
      // unchanged: the code it named may have been deleted, renamed, or simply
      // stopped being part of this pull request. Unmeasurable, so it stays open.
      if (now === undefined) {
        const entry: LedgerEntry = { ...prev, fileDigest: current ?? "" };
        next.push(entry);
        carried.push(entry);
        continue;
      }
    }

    // The code this finding points at changed and the re-review did not raise
    // it. This is the one path on which a finding is allowed to clear itself.
    const entry: LedgerEntry = {
      ...prev,
      state: "resolved",
      resolution: "fixed",
      resolvedAt: at,
      resolvedSha: sha,
    };
    next.push(entry);
    resolved.push(entry);
  }

  // Whatever is left in `reported` was not claimed by an existing entry.
  const fresh: Finding[] = [];
  for (const [fp, f] of reported) {
    fresh.push(f);
    next.push({
      fingerprint: fp,
      path: f.path,
      line: f.line,
      severity: f.severity,
      category: f.category,
      title: f.title,
      firstSeenSha: sha,
      firstSeenAt: at,
      lastSeenSha: sha,
      lastSeenAt: at,
      timesReported: 1,
      ...(f.body ? { body: trimBody(f.body) } : {}),
      ...fixStamp(f),
      fileDigest: digests.get(f.path) ?? "",
      ...regionStamp(regions.get(f.path), f.line),
      ...(f.ruleId && f.ruleId.trim() !== "" ? { ruleId: f.ruleId.trim() } : {}),
      state: "open",
    });
  }

  return {
    ledger: {
      entries: trim(next),
      reviewsUsed: input.prior.reviewsUsed + 1,
      updatedAt: at,
      lastHeadSha: sha,
      ...(input.baseSha ? { lastBaseSha: input.baseSha } : {}),
    },
    carried,
    resolved,
    fresh,
    muted,
    repeated,
    historyRewritten,
    renamed,
  };
}

/** Has the code this entry points at changed since it was last stamped? */
function codeMoved(e: LedgerEntry, digests: Map<string, string>, regions: Map<string, FileRegions>): boolean {
  if ((digests.get(e.path) ?? "") === e.fileDigest) return false;
  if (e.regionKey && e.regionDigest) return regions.get(e.path)?.bySymbol[e.regionKey] !== e.regionDigest;
  return true;
}

/** Enough of the body to ask "is this still true?", bounded because it is stored. */
function trimBody(body: string): string {
  const t = body.trim();
  return t.length > 800 ? `${t.slice(0, 797)}...` : t;
}

/**
 * The fix fields for an entry, from the finding as raised THIS time. Always all
 * three keys, so a re-raise without a suggestion clears a stale one rather than
 * leaving a fix written for older code to be applied to newer code.
 */
function fixStamp(f: Finding): Pick<LedgerEntry, "suggestion" | "endLine" | "fixProven"> {
  const suggestion = f.suggestion?.replace(/\n+$/, "");
  return {
    suggestion: suggestion && suggestion.trim() !== "" && suggestion.length <= 4000 ? suggestion : undefined,
    endLine: f.endLine !== undefined && f.endLine > f.line ? f.endLine : undefined,
    fixProven: f.verification?.fixSource === "suggestion" ? true : undefined,
  };
}

/**
 * The region fields for an entry at `line`, or nothing at all.
 *
 * Spread into an entry, so a finding git could not place in a named region gets
 * NO region fields rather than empty ones. The difference matters: an empty
 * string would compare equal to another empty string and start carrying
 * findings on the strength of two absent measurements.
 */
function regionStamp(regions: FileRegions | undefined, line: number): Partial<LedgerEntry> {
  const key = regionAt(regions, line);
  if (key === "" || !regions) return {};
  const digest = regions.bySymbol[key];
  return digest === undefined ? {} : { regionKey: key, regionDigest: digest };
}

/**
 * Move open entries onto the paths their files were renamed to.
 *
 * The fingerprint is path-derived, so it has to be recomputed, and the original
 * path is recorded: a finding whose identity changed under the reader's feet is
 * unexplainable without it. Entries already closed are left exactly as they are,
 * because they are history and history does not move.
 */
function migrateRenames(entries: LedgerEntry[], renames: Map<string, string>): LedgerEntry[] {
  return entries.map((e) => {
    const to = renames.get(e.path);
    if (!to || e.state !== "open") return e;
    const fp = refingerprint(e, to);
    return {
      ...e,
      path: to,
      // Null means the identity could not be recomputed exactly. Moving the
      // path without it still stops the entry being cleared as "reverted",
      // which is the damaging half; the worst that remains is that this
      // review's re-raise reads as a separate finding.
      ...(fp ? { fingerprint: fp } : {}),
      renamedFrom: e.renamedFrom ?? e.path,
    };
  });
}

/**
 * The fingerprint this entry would have had if it had been raised at the new
 * path, or null when that cannot be computed exactly.
 *
 * Exactness is the whole point. A recomputed identity that does not match what
 * this review's reviewer will produce is worse than no migration at all: it
 * mints an id that matches nothing, so the entry carries under one identity
 * while the same defect is raised fresh under another, and the pull request
 * shows the finding twice.
 */
function refingerprint(e: LedgerEntry, path: string): string | null {
  // Joined with SEP, exactly as `fingerprintOf` does. A separator that differs
  // by one byte produces an identity that matches nothing, which is the failure
  // this function exists to avoid.
  const hash = (at: string, identity: string): string =>
    createHash("sha1")
      .update([at, e.category, identity].join(SEP))
      .digest("hex")
      .slice(0, 16);
  if (e.ruleId && e.ruleId.trim() !== "") return hash(path, `rule:${e.ruleId.trim()}`);
  // Entries written before `ruleId` was stored do not say which recipe made
  // them. Prove it: recompute the title form at the OLD path, and if it matches
  // what is stored then the title form is what produced it and the same recipe
  // is safe at the new path. If it does not match, this entry came from a rule
  // id that is no longer recoverable, and guessing is not allowed.
  const title = `title:${normaliseTitle(e.title)}`;
  if (hash(e.path, title) !== e.fingerprint) return null;
  return hash(path, title);
}

/**
 * Hold the ledger under `MAX_ENTRIES`, dropping history before anything live.
 *
 * Open entries are never dropped. An open entry is part of the merge verdict,
 * so evicting one to save space would silently unblock a merge, which is the
 * exact failure this whole module exists to prevent. A pull request with more
 * than `MAX_ENTRIES` genuinely open findings has a bigger problem than storage.
 */
function trim(entries: LedgerEntry[]): LedgerEntry[] {
  if (entries.length <= MAX_ENTRIES) return entries;
  const open = entries.filter((e) => e.state === "open");
  const closed = entries.filter((e) => e.state !== "open");
  const room = Math.max(0, MAX_ENTRIES - open.length);
  // Newest history first, so what survives is what a reader might still be
  // looking for.
  closed.sort((a, b) => (b.resolvedAt ?? b.lastSeenAt).localeCompare(a.resolvedAt ?? a.lastSeenAt));
  return [...open, ...closed.slice(0, room)];
}

/** The open entries, worst first, for rendering and for the verdict. */
export function openEntries(ledger: PrLedger): LedgerEntry[] {
  const rank = (e: LedgerEntry) => SEVERITY_RANK[e.severity as Severity] ?? 0;
  return ledger.entries.filter((e) => e.state === "open").sort((a, b) => rank(b) - rank(a));
}

/**
 * Close entries a human dealt with by hand, from the dashboard or from
 * "@cavixcode resolve".
 *
 * Separate from `reconcile` because it is a different kind of event: a decision,
 * not a measurement. It takes effect immediately and survives every later
 * review, since `reconcile` never re-opens a closed entry.
 */
export function dismiss(ledger: PrLedger, fingerprints: string[], at = new Date().toISOString()): PrLedger {
  const wanted = new Set(fingerprints);
  return {
    ...ledger,
    entries: ledger.entries.map((e) =>
      e.state === "open" && wanted.has(e.fingerprint)
        ? { ...e, state: "dismissed" as const, resolution: "dismissed" as const, resolvedAt: at }
        : e,
    ),
    updatedAt: at,
  };
}

/** Dismiss every open entry. What "@cavixcode resolve" means. */
export function dismissAll(ledger: PrLedger, at = new Date().toISOString()): PrLedger {
  return dismiss(ledger, openEntries(ledger).map((e) => e.fingerprint), at);
}

/**
 * Narrow an untrusted ledger off the wire.
 *
 * The control-plane stores this and hands it back, and a malformed or truncated
 * payload must not be able to fabricate or erase an open finding. Anything that
 * is not a well-formed entry is DROPPED rather than repaired: a half-parsed
 * entry with a missing digest would compare equal to "" and carry forever.
 */
export function coerceLedger(value: unknown): PrLedger {
  const v = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
  const rawEntries = Array.isArray(v.entries) ? v.entries : [];
  const entries: LedgerEntry[] = [];
  for (const raw of rawEntries) {
    const e = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
    const fingerprint = str(e.fingerprint);
    const path = str(e.path);
    if (!fingerprint || !path) continue;
    const state = e.state === "resolved" || e.state === "dismissed" ? e.state : "open";
    entries.push({
      fingerprint,
      path,
      line: Number.isFinite(e.line) ? Number(e.line) : 0,
      severity: str(e.severity) || "info",
      category: str(e.category) || "correctness",
      title: str(e.title),
      firstSeenSha: str(e.firstSeenSha),
      firstSeenAt: str(e.firstSeenAt),
      lastSeenSha: str(e.lastSeenSha),
      lastSeenAt: str(e.lastSeenAt),
      timesReported: Number.isFinite(e.timesReported) ? Math.max(1, Number(e.timesReported)) : 1,
      fileDigest: str(e.fileDigest),
      // Region fields travel together or not at all. Half a pair is a
      // measurement with no counterpart, and a stored digest with no key would
      // be compared against nothing forever.
      ...(str(e.regionKey) && str(e.regionDigest)
        ? { regionKey: str(e.regionKey), regionDigest: str(e.regionDigest) }
        : {}),
      ...(str(e.renamedFrom) ? { renamedFrom: str(e.renamedFrom) } : {}),
      ...(str(e.body) ? { body: str(e.body) } : {}),
      ...(str(e.ruleId) ? { ruleId: str(e.ruleId) } : {}),
      ...(str(e.suggestion) ? { suggestion: str(e.suggestion).slice(0, 4000) } : {}),
      ...(Number.isInteger(e.endLine) && Number(e.endLine) > 0 ? { endLine: Number(e.endLine) } : {}),
      ...(e.fixProven === true ? { fixProven: true } : {}),
      state,
      ...(str(e.resolvedAt) ? { resolvedAt: str(e.resolvedAt) } : {}),
      ...(str(e.resolvedSha) ? { resolvedSha: str(e.resolvedSha) } : {}),
      ...(isResolution(e.resolution) ? { resolution: e.resolution } : {}),
    });
  }
  return {
    entries,
    reviewsUsed:
      Number.isFinite(v.reviewsUsed) && Number(v.reviewsUsed) > 0 ? Math.floor(Number(v.reviewsUsed)) : 0,
    ...(str(v.updatedAt) ? { updatedAt: str(v.updatedAt) } : {}),
    ...(str(v.lastHeadSha) ? { lastHeadSha: str(v.lastHeadSha) } : {}),
    ...(str(v.lastBaseSha) ? { lastBaseSha: str(v.lastBaseSha) } : {}),
  };
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function isResolution(v: unknown): v is Resolution {
  return v === "fixed" || v === "reverted" || v === "dismissed" || v === "withdrawn";
}
