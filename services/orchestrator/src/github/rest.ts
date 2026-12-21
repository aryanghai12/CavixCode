import { timedFetch } from "../http.ts";
import {
  CHECK_NAME,
  FULL_CAPABILITIES,
  INLINE_MARKER,
  REVIEW_MARKER,
  SUPERSEDED_MARKER,
  type AuthIdentity,
  type CheckRunInput,
  type DiffLimitation,
  type ReviewPlatform,
  type OwnInlineComment,
  type OwnReview,
  type PullRef,
  type PostedReview,
  type PullMeta,
  type ReactionContent,
  type ReviewSubmission,
  type WorkflowRun,
  type FixPullRequest,
  FixPrRefused,
  MAX_PLAUSIBLE_RUN_MS,
} from "./client.ts";

/**
 * How many pages of inline comments to read before giving up.
 *
 * A pull request with more than a thousand inline comments has bigger problems
 * than comment reconciliation, and reading forever would hold a review behind a
 * pathological page count.
 */
const MAX_COMMENT_PAGES = 10;

/** GitHub lists at most 3000 files of a pull request, whatever is asked for. */
const MAX_FILE_PAGES = 30;

function limitKey(ref: PullRef): string {
  return `${ref.owner}/${ref.repo}#${ref.number}@${ref.headSha}`;
}

// RestGitHubClient is the production GitHub transport. It uses fetch (no SDK) and
// obtains a token per call from a TokenProvider. Two providers ship:
//   • GitHubAppTokenProvider (appAuth.ts) — the real product path: mints a
//     short-lived installation token from the App id + private key.
//   • StaticTokenProvider — a PAT or pre-minted token, handy for local runs.

export interface TokenProvider {
  token(installationId: number): Promise<string>;
  /** Who these tokens post as, when the provider can say without an installation. */
  identity?(): Promise<AuthIdentity>;
}

export class StaticTokenProvider implements TokenProvider {
  private readonly value: string;
  constructor(value: string) {
    this.value = value;
  }
  async token(): Promise<string> {
    if (!this.value) throw new Error("github: static token is empty");
    return this.value;
  }
}

export interface RestGitHubOptions {
  tokens: TokenProvider;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  userAgent?: string;
}

export class RestGitHubClient implements ReviewPlatform {
  readonly platform = "github" as const;
  // GitHub is the platform the product was built against, so it is the one that
  // has all of it. Every other adapter is measured against this line.
  readonly capabilities = FULL_CAPABILITIES;
  readonly webUrl: string;
  private readonly tokens: TokenProvider;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly userAgent: string;
  /** Files left out of a diff, keyed by pull request: one client serves them all. */
  private readonly limits = new Map<string, DiffLimitation[]>();

  constructor(opts: RestGitHubOptions) {
    this.tokens = opts.tokens;
    this.baseUrl = opts.baseUrl ?? "https://api.github.com";
    this.webUrl = webRootFrom(this.baseUrl);
    this.fetchImpl = timedFetch(opts.fetchImpl ?? fetch);
    this.userAgent = opts.userAgent ?? "cavix-orchestrator";
  }

  private async headers(ref: PullRef, accept: string): Promise<Record<string, string>> {
    const token = await this.tokens.token(ref.installationId);
    return {
      authorization: `Bearer ${token}`,
      accept,
      "user-agent": this.userAgent,
      "x-github-api-version": "2022-11-28",
    };
  }

  async fetchPullDiff(ref: PullRef): Promise<string> {
    const url = `${this.baseUrl}/repos/${ref.owner}/${ref.repo}/pulls/${ref.number}`;
    const res = await this.fetchImpl(url, {
      headers: await this.headers(ref, "application/vnd.github.diff"),
    });
    // 406: past 300 files or 20,000 lines GitHub refuses the diff outright. That
    // is a large pull request, not an unreviewable one, and its files can still
    // be read one page at a time.
    if (res.status === 406) return this.diffFromFiles(ref);
    if (!res.ok) {
      throw new Error(`github: fetch diff HTTP ${res.status} ${res.statusText}`);
    }
    this.limits.delete(limitKey(ref));
    return res.text();
  }

  private async diffFromFiles(ref: PullRef): Promise<string> {
    const files = await this.pages<{ filename: string; previous_filename?: string; status?: string; patch?: string; changes?: number }>(
      ref,
      `${this.baseUrl}/repos/${ref.owner}/${ref.repo}/pulls/${ref.number}/files`,
      MAX_FILE_PAGES,
    );
    if (files.length === 0) throw new Error("github: fetch diff HTTP 406 and the file list could not be read either");
    const out: string[] = [];
    const left: DiffLimitation[] = [];
    for (const f of files) {
      const old = f.previous_filename ?? f.filename;
      out.push(`diff --git a/${old} b/${f.filename}`);
      if (f.status === "added") out.push("new file mode 100644");
      if (f.status === "removed") out.push("deleted file mode 100644");
      if (old !== f.filename) out.push(`rename from ${old}`, `rename to ${f.filename}`);
      if (!f.patch) {
        if ((f.changes ?? 0) > 0) left.push({ path: f.filename, reason: "GitHub considers this file's diff too large and did not send it" });
        continue;
      }
      out.push(`--- ${f.status === "added" ? "/dev/null" : `a/${old}`}`, `+++ ${f.status === "removed" ? "/dev/null" : `b/${f.filename}`}`, f.patch);
    }
    this.limits.set(limitKey(ref), left);
    if (this.limits.size > 500) this.limits.delete(this.limits.keys().next().value!);
    return `${out.join("\n")}\n`;
  }

  /** Files GitHub would not send, which only happens on a very large pull request. */
  diffLimitations(ref: PullRef): DiffLimitation[] {
    return this.limits.get(limitKey(ref)) ?? [];
  }

  /** Every row of a paginated list. Stops, with what it has, at the first failure. */
  private async pages<T>(ref: PullRef, url: string, max = MAX_COMMENT_PAGES): Promise<T[]> {
    const out: T[] = [];
    for (let page = 1; page <= max; page++) {
      const res = await this.fetchImpl(`${url}?per_page=100&page=${page}`, {
        headers: await this.headers(ref, "application/vnd.github+json"),
      });
      if (!res.ok) break;
      const rows = (await res.json()) as T[];
      out.push(...rows);
      if (rows.length < 100) break;
    }
    return out;
  }

  async isAncestor(ref: PullRef, ancestor: string, descendant: string): Promise<boolean> {
    const url = `${this.baseUrl}/repos/${ref.owner}/${ref.repo}/compare/${encodeURIComponent(ancestor)}...${encodeURIComponent(descendant)}?per_page=1`;
    const res = await this.fetchImpl(url, { headers: await this.headers(ref, "application/vnd.github+json") });
    // Gone entirely, which is what a force-push eventually does to a commit.
    if (res.status === 404) return false;
    if (!res.ok) throw new Error(`github: compare HTTP ${res.status} ${res.statusText}`);
    const data = (await res.json()) as { status?: string };
    return data.status === "ahead" || data.status === "identical";
  }

  async getPull(ref: PullRef): Promise<PullMeta> {
    const url = `${this.baseUrl}/repos/${ref.owner}/${ref.repo}/pulls/${ref.number}`;
    const res = await this.fetchImpl(url, {
      headers: await this.headers(ref, "application/vnd.github+json"),
    });
    if (!res.ok) {
      throw new Error(`github: get pull HTTP ${res.status} ${res.statusText}`);
    }
    const data = (await res.json()) as {
      title?: string;
      body?: string | null;
      draft?: boolean;
      state?: string;
      head?: { sha?: string };
      base?: { sha?: string; ref?: string };
    };
    return {
      headSha: data.head?.sha ?? "",
      baseSha: data.base?.sha ?? "",
      baseRef: data.base?.ref ?? "main",
      title: data.title ?? "",
      draft: data.draft === true,
      state: data.state ?? "open",
      body: data.body ?? "",
    };
  }

  /**
   * Read a file at a commit via the contents API.
   *
   * Returns null rather than throwing on 404: asking for a path that isn't there
   * (deleted in this PR, renamed, generated) is an ordinary outcome of walking a
   * diff, and it must not fail a review. Binary and >1MB files also come back
   * null — the API omits `content` for those, and neither is runnable anyway.
   */
  async fetchFile(ref: PullRef, path: string, sha?: string): Promise<string | null> {
    const commit = sha ?? ref.headSha;
    const url =
      `${this.baseUrl}/repos/${ref.owner}/${ref.repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}` +
      (commit ? `?ref=${encodeURIComponent(commit)}` : "");
    const res = await this.fetchImpl(url, {
      headers: await this.headers(ref, "application/vnd.github+json"),
    });
    if (res.status === 404) return null;
    if (!res.ok) {
      throw new Error(`github: fetch file HTTP ${res.status} ${res.statusText}`);
    }
    const data = (await res.json()) as { content?: string; encoding?: string; type?: string };
    if (data.type !== "file" || typeof data.content !== "string") return null;
    // Over 1MB GitHub answers with encoding "none" and an empty body. Returning
    // "" there would hand the sandbox an empty file and let it "verify" against
    // nothing, so say plainly that we could not read it.
    if (data.encoding !== "base64") return null;
    return Buffer.from(data.content, "base64").toString("utf8");
  }

  async updatePullBody(ref: PullRef, body: string): Promise<void> {
    const url = `${this.baseUrl}/repos/${ref.owner}/${ref.repo}/pulls/${ref.number}`;
    const res = await this.fetchImpl(url, {
      method: "PATCH",
      headers: {
        ...(await this.headers(ref, "application/vnd.github+json")),
        "content-type": "application/json",
      },
      body: JSON.stringify({ body }),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(
        `github: update pull body HTTP ${res.status} ${res.statusText}: ${detail.slice(0, 200)}`,
      );
    }
  }

  async addReaction(ref: PullRef, commentId: number, content: ReactionContent): Promise<void> {
    const url = `${this.baseUrl}/repos/${ref.owner}/${ref.repo}/issues/comments/${commentId}/reactions`;
    const res = await this.fetchImpl(url, {
      method: "POST",
      headers: {
        ...(await this.headers(ref, "application/vnd.github+json")),
        "content-type": "application/json",
      },
      body: JSON.stringify({ content }),
    });
    // 200 = reaction already existed, 201 = created. Anything else is a real error.
    if (res.status !== 200 && res.status !== 201) {
      const detail = await res.text().catch(() => "");
      throw new Error(
        `github: add reaction HTTP ${res.status} ${res.statusText}: ${detail.slice(0, 200)}`,
      );
    }
  }

  async createComment(ref: PullRef, body: string): Promise<{ id: number; htmlUrl: string }> {
    const url = `${this.baseUrl}/repos/${ref.owner}/${ref.repo}/issues/${ref.number}/comments`;
    const res = await this.fetchImpl(url, {
      method: "POST",
      headers: {
        ...(await this.headers(ref, "application/vnd.github+json")),
        "content-type": "application/json",
      },
      body: JSON.stringify({ body }),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(
        `github: create comment HTTP ${res.status} ${res.statusText}: ${detail.slice(0, 200)}`,
      );
    }
    const data = (await res.json()) as { id: number; html_url: string };
    return { id: data.id, htmlUrl: data.html_url };
  }

  /**
   * Find a comment of ours containing `marker` (a hidden HTML comment). This is
   * what lets a repeated status update EDIT one comment instead of posting a new
   * one each time — without it, three retries meant three identical comments.
   */
  async findComment(ref: PullRef, marker: string): Promise<{ id: number; body?: string } | null> {
    // Every page. GitHub lists comments oldest first and ignores a sort on this
    // endpoint, so on a pull request past a hundred comments the first page never
    // held ours, and each push added another walkthrough below the last.
    const data = await this.pages<{ id: number; body?: string }>(
      ref,
      `${this.baseUrl}/repos/${ref.owner}/${ref.repo}/issues/${ref.number}/comments`,
    );
    const found = [...data].reverse().find((c) => (c.body ?? "").includes(marker));
    return found ? { id: found.id, ...(found.body ? { body: found.body } : {}) } : null;
  }

  /** Delete one of our own conversation comments. A missing one is a success. */
  async deleteComment(ref: PullRef, commentId: number): Promise<void> {
    const url = `${this.baseUrl}/repos/${ref.owner}/${ref.repo}/issues/comments/${commentId}`;
    const res = await this.fetchImpl(url, {
      method: "DELETE",
      headers: await this.headers(ref, "application/vnd.github+json"),
    });
    if (res.status !== 204 && res.status !== 404) {
      throw new Error(`github: delete comment HTTP ${res.status} ${res.statusText}`);
    }
  }

  async updateComment(ref: PullRef, commentId: number, body: string): Promise<void> {
    const url = `${this.baseUrl}/repos/${ref.owner}/${ref.repo}/issues/comments/${commentId}`;
    const res = await this.fetchImpl(url, {
      method: "PATCH",
      headers: {
        ...(await this.headers(ref, "application/vnd.github+json")),
        "content-type": "application/json",
      },
      body: JSON.stringify({ body }),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`github: update comment HTTP ${res.status} ${res.statusText}: ${detail.slice(0, 200)}`);
    }
  }

  /**
   * The repository's file list at a commit, via the git trees API.
   *
   * `recursive=1` returns the whole tree in one request, which is the difference
   * between one API call and one per directory. GitHub truncates the response
   * past ~100k entries and says so; a truncated tree is still a usable map of
   * the repository, so it is returned rather than refused.
   */
  async listTree(ref: PullRef, sha?: string): Promise<string[]> {
    const commit = sha ?? ref.headSha;
    if (!commit) return [];
    const url = `${this.baseUrl}/repos/${ref.owner}/${ref.repo}/git/trees/${encodeURIComponent(commit)}?recursive=1`;
    const res = await this.fetchImpl(url, {
      headers: await this.headers(ref, "application/vnd.github+json"),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as { tree?: Array<{ path?: string; type?: string }> };
    return (data.tree ?? []).filter((t) => t.type === "blob" && t.path).map((t) => t.path!);
  }

  /**
   * Completed CI runs on a branch.
   *
   * `run_started_at` minus `updated_at` is the run's wall clock. GitHub does not
   * report a duration directly, and `created_at` is when the run was QUEUED, so
   * using it would fold however long the job waited for a runner into the build
   * time and report a regression every time the queue was busy.
   */
  async listWorkflowRuns(ref: PullRef, branch: string, limit = 60): Promise<WorkflowRun[]> {
    const url =
      `${this.baseUrl}/repos/${ref.owner}/${ref.repo}/actions/runs` +
      `?status=completed&per_page=${Math.min(100, limit)}&branch=${encodeURIComponent(branch)}`;
    const res = await this.fetchImpl(url, {
      headers: await this.headers(ref, "application/vnd.github+json"),
    });
    // Actions disabled, no permission, no CI: all ordinary, none worth an error.
    if (!res.ok) return [];
    const data = (await res.json()) as {
      workflow_runs?: Array<{
        id?: number;
        name?: string;
        head_sha?: string;
        head_branch?: string;
        conclusion?: string | null;
        run_started_at?: string;
        updated_at?: string;
      }>;
    };
    const out: WorkflowRun[] = [];
    let lookups = 0;
    for (const r of data.workflow_runs ?? []) {
      const start = Date.parse(r.run_started_at ?? "");
      if (!Number.isFinite(start)) continue;
      // A run object has no finish time. `updated_at` is one only while nothing
      // has touched the run since it finished; retention expiring its logs a few
      // months later moves it, and the run then appears to have lasted months.
      // When it is implausible, ask the run's jobs when they actually completed.
      let end = Date.parse(r.updated_at ?? "");
      if (!Number.isFinite(end) || end - start > MAX_PLAUSIBLE_RUN_MS) {
        end = NaN;
        if (r.id !== undefined && lookups < MAX_JOB_LOOKUPS) {
          lookups++;
          end = await this.runCompletedAt(ref, r.id).catch(() => NaN);
        }
      }
      if (!Number.isFinite(end) || end <= start || end - start > MAX_PLAUSIBLE_RUN_MS) continue;
      out.push({
        workflow: r.name ?? "workflow",
        commit: r.head_sha ?? "",
        branch: r.head_branch ?? branch,
        durationMs: end - start,
        conclusion: r.conclusion ?? "unknown",
        at: new Date(end).toISOString(),
        ...(r.id !== undefined ? { id: String(r.id) } : {}),
      });
    }
    return out;
  }

  /** When the last job of a run completed, or NaN when GitHub does not say. */
  private async runCompletedAt(ref: PullRef, runId: number): Promise<number> {
    const url = `${this.baseUrl}/repos/${ref.owner}/${ref.repo}/actions/runs/${runId}/jobs?per_page=100`;
    const res = await this.fetchImpl(url, { headers: await this.headers(ref, "application/vnd.github+json") });
    if (!res.ok) return NaN;
    const data = (await res.json()) as { jobs?: Array<{ completed_at?: string | null }> };
    const ends = (data.jobs ?? []).map((j) => Date.parse(j.completed_at ?? "")).filter(Number.isFinite);
    return ends.length > 0 ? Math.max(...ends) : NaN;
  }

  async listOwnReviews(ref: PullRef): Promise<OwnReview[]> {
    // Best-effort: `pages` returns what it could read and never fails a review.
    const data = await this.pages<{ id: number; state?: string; body?: string; commit_id?: string }>(
      ref,
      `${this.baseUrl}/repos/${ref.owner}/${ref.repo}/pulls/${ref.number}/reviews`,
    );
    return data
      .filter((r) => (r.body ?? "").includes(REVIEW_MARKER))
      .map((r) => ({
        id: r.id,
        state: r.state ?? "",
        ...(r.commit_id ? { commitId: r.commit_id } : {}),
        ...((r.body ?? "").includes(SUPERSEDED_MARKER) ? { superseded: true } : {}),
      }));
  }

  async updateReviewBody(ref: PullRef, reviewId: number, body: string): Promise<void> {
    const url = `${this.baseUrl}/repos/${ref.owner}/${ref.repo}/pulls/${ref.number}/reviews/${reviewId}`;
    const res = await this.fetchImpl(url, {
      method: "PUT",
      headers: {
        ...(await this.headers(ref, "application/vnd.github+json")),
        "content-type": "application/json",
      },
      body: JSON.stringify({ body }),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`github: update review HTTP ${res.status} ${res.statusText}: ${detail.slice(0, 200)}`);
    }
  }

  /**
   * Dismiss one of our own past reviews.
   *
   * A 422 here is the expected answer for a COMMENTED review, which GitHub will
   * not let anyone dismiss or delete. That is not a failure to report: it just
   * means there was nothing blocking to clear.
   */
  async dismissReview(ref: PullRef, reviewId: number, message: string): Promise<void> {
    const url = `${this.baseUrl}/repos/${ref.owner}/${ref.repo}/pulls/${ref.number}/reviews/${reviewId}/dismissals`;
    const res = await this.fetchImpl(url, {
      method: "PUT",
      headers: {
        ...(await this.headers(ref, "application/vnd.github+json")),
        "content-type": "application/json",
      },
      body: JSON.stringify({ message, event: "DISMISS" }),
    });
    if (res.status === 422 || res.status === 404 || res.status === 403) return;
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`github: dismiss review HTTP ${res.status} ${res.statusText}: ${detail.slice(0, 200)}`);
    }
  }

  async listReviewCommentIds(ref: PullRef, reviewIds: number[]): Promise<number[]> {
    if (reviewIds.length === 0) return [];
    const mine = new Set(reviewIds);
    const data = await this.pages<{ id: number; pull_request_review_id?: number }>(
      ref,
      `${this.baseUrl}/repos/${ref.owner}/${ref.repo}/pulls/${ref.number}/comments`,
    );
    return data.filter((c) => c.pull_request_review_id !== undefined && mine.has(c.pull_request_review_id)).map((c) => c.id);
  }

  /**
   * Cavix's own inline comments, with their bodies, so a re-review can tell what
   * is already on the page from what is new.
   *
   * Filtered by the hidden marker rather than by author, deliberately. A
   * deployment can run under a GitHub App, a bot account or somebody's personal
   * token, and matching on any of those means Cavix eventually deletes a human's
   * comment. The marker is written by exactly one thing.
   *
   * Returns an empty list on any failure, which degrades to the old behaviour:
   * post a fresh set. A duplicate comment is a far smaller failure than deleting
   * a conversation.
   */
  async listOwnInlineComments(ref: PullRef): Promise<OwnInlineComment[]> {
    const out: OwnInlineComment[] = [];
    for (let page = 1; page <= MAX_COMMENT_PAGES; page++) {
      const url = `${this.baseUrl}/repos/${ref.owner}/${ref.repo}/pulls/${ref.number}/comments?per_page=100&page=${page}`;
      const res = await this.fetchImpl(url, {
        headers: await this.headers(ref, "application/vnd.github+json"),
      });
      if (!res.ok) return out;
      const data = (await res.json()) as Array<{ id: number; body?: string; path?: string; line?: number }>;
      for (const c of data) {
        if (!c.body || !c.body.includes(INLINE_MARKER)) continue;
        out.push({
          id: c.id,
          body: c.body,
          ...(c.path ? { path: c.path } : {}),
          ...(typeof c.line === "number" ? { line: c.line } : {}),
        });
      }
      if (data.length < 100) break;
    }
    return out;
  }

  /**
   * The diff between two commits, for deciding what a re-review has to read
   * again. Never throws: the caller's fallback is to read everything, which is
   * always correct, so a failure here costs tokens rather than coverage.
   */
  async fetchCompareDiff(ref: PullRef, fromSha: string, toSha: string): Promise<string> {
    if (!fromSha || !toSha || fromSha === toSha) return "";
    try {
      const url = `${this.baseUrl}/repos/${ref.owner}/${ref.repo}/compare/${encodeURIComponent(fromSha)}...${encodeURIComponent(toSha)}`;
      const res = await this.fetchImpl(url, {
        headers: await this.headers(ref, "application/vnd.github.diff"),
      });
      // 404 is ordinary rather than exceptional: after a force-push the old
      // commit can be gone entirely, which is exactly a case where reading the
      // whole pull request again is the right answer.
      if (!res.ok) return "";
      return await res.text();
    } catch {
      return "";
    }
  }

  async updateReviewComment(ref: PullRef, commentId: number, body: string): Promise<void> {
    const url = `${this.baseUrl}/repos/${ref.owner}/${ref.repo}/pulls/comments/${commentId}`;
    const res = await this.fetchImpl(url, {
      method: "PATCH",
      headers: {
        ...(await this.headers(ref, "application/vnd.github+json")),
        "content-type": "application/json",
      },
      body: JSON.stringify({ body }),
    });
    if (res.ok) return;
    const detail = await res.text().catch(() => "");
    throw new Error(`github: update review comment HTTP ${res.status} ${res.statusText}: ${detail.slice(0, 200)}`);
  }

  async deleteReviewComment(ref: PullRef, commentId: number): Promise<void> {
    const url = `${this.baseUrl}/repos/${ref.owner}/${ref.repo}/pulls/comments/${commentId}`;
    const res = await this.fetchImpl(url, {
      method: "DELETE",
      headers: await this.headers(ref, "application/vnd.github+json"),
    });
    // Already gone is the outcome we wanted, so 404 is a success.
    if (res.status === 404 || res.ok) return;
    const detail = await res.text().catch(() => "");
    throw new Error(`github: delete review comment HTTP ${res.status} ${res.statusText}: ${detail.slice(0, 200)}`);
  }

  /**
   * Open the Cavix row in the PR's Checks box.
   *
   * Returns 0 instead of throwing when GitHub refuses. Two refusals are normal
   * and neither is a reason to fail a review: a 403 means the token is a PAT
   * (only a GitHub App may write check runs) or the installation never granted
   * `checks: write`, and a 422 means the head SHA is not a commit in this repo,
   * which happens on a cross-fork PR. In both cases the review is still posted;
   * all that is missing is the status row.
   */
  async createCheckRun(ref: PullRef, input: CheckRunInput): Promise<number> {
    if (!ref.headSha) return 0; // a check run is anchored to a commit
    const url = `${this.baseUrl}/repos/${ref.owner}/${ref.repo}/check-runs`;
    const res = await this.fetchImpl(url, {
      method: "POST",
      headers: {
        ...(await this.headers(ref, "application/vnd.github+json")),
        "content-type": "application/json",
      },
      body: JSON.stringify({ name: CHECK_NAME, head_sha: ref.headSha, ...checkPayload(input) }),
    });
    if (res.status === 403 || res.status === 404 || res.status === 422) return 0;
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`github: create check run HTTP ${res.status} ${res.statusText}: ${detail.slice(0, 200)}`);
    }
    const data = (await res.json()) as { id?: number };
    return data.id ?? 0;
  }

  async updateCheckRun(ref: PullRef, checkRunId: number, input: CheckRunInput): Promise<void> {
    if (!checkRunId) return; // nothing was created, so there is nothing to move on
    const url = `${this.baseUrl}/repos/${ref.owner}/${ref.repo}/check-runs/${checkRunId}`;
    const res = await this.fetchImpl(url, {
      method: "PATCH",
      headers: {
        ...(await this.headers(ref, "application/vnd.github+json")),
        "content-type": "application/json",
      },
      body: JSON.stringify(checkPayload(input)),
    });
    if (res.status === 403 || res.status === 404) return;
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`github: update check run HTTP ${res.status} ${res.statusText}: ${detail.slice(0, 200)}`);
    }
  }

  /**
   * Always allowed, because the edge already decided.
   *
   * GitHub's issue_comment payload carries `author_association`, which the edge
   * checks against OWNER/MEMBER/COLLABORATOR before enqueuing anything. Asking
   * the API again here would be a second request per command to re-derive an
   * answer we were handed for free, and it would still be the same answer.
   */
  async commandsAllowed(): Promise<boolean> {
    return true;
  }

  /**
   * Identify the account behind the token. GET /app succeeds only for an App JWT
   * (so comments will appear as "<slug>[bot]" with the App's own avatar); GET
   * /user succeeds for a PAT, meaning Cavix would post under a HUMAN's name and
   * profile picture. Worth stating clearly at boot rather than leaving to guesswork.
   */
  async whoAmI(): Promise<AuthIdentity> {
    // An App has no installation to borrow a token from at boot, so asking /user
    // always failed and every correctly configured deployment was told at startup
    // that its GitHub credentials were broken.
    if (this.tokens.identity) return this.tokens.identity();
    const probe = { owner: "", repo: "", number: 0, headSha: "", installationId: 0 };
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/user`, {
        headers: await this.headers(probe, "application/vnd.github+json"),
      });
      if (res.ok) {
        const u = (await res.json()) as { login?: string; type?: string };
        if (u.login) {
          return { kind: u.type === "Bot" ? "app" : "user", login: u.login };
        }
      }
    } catch {
      /* fall through */
    }
    return { kind: "unknown", login: "" };
  }

  async openFixPullRequest(
    ref: PullRef,
    req: FixPullRequest,
  ): Promise<{ number: number; htmlUrl: string; updated: boolean }> {
    const repo = `${this.baseUrl}/repos/${ref.owner}/${ref.repo}`;
    const call = async <T>(method: string, url: string, body?: unknown): Promise<{ status: number; data: T }> => {
      const res = await this.fetchImpl(url, {
        method,
        headers: {
          ...(await this.headers(ref, "application/vnd.github+json")),
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const text = await res.text();
      return { status: res.status, data: (text ? JSON.parse(text) : {}) as T };
    };
    const must = <T>(r: { status: number; data: T }, what: string): T => {
      if (r.status === 403 || r.status === 404) {
        throw new FixPrRefused(
          `GitHub refused to ${what} (HTTP ${r.status}). The Cavix GitHub App needs **Contents: Read and write** and ` +
            "**Pull requests: Read and write** on this repository to open a fix pull request.",
        );
      }
      if (r.status < 200 || r.status >= 300) {
        throw new Error(`github: ${what} HTTP ${r.status}: ${JSON.stringify(r.data).slice(0, 200)}`);
      }
      return r.data;
    };

    const pull = must(
      await call<{ head?: { ref?: string; sha?: string; repo?: { full_name?: string } | null } }>("GET", `${repo}/pulls/${ref.number}`),
      "read the pull request",
    );
    const headRef = pull.head?.ref;
    const headSha = pull.head?.sha;
    if (!headRef || !headSha) throw new Error("github: the pull request has no head branch");
    if ((pull.head?.repo?.full_name ?? "").toLowerCase() !== `${ref.owner}/${ref.repo}`.toLowerCase()) {
      throw new FixPrRefused(
        "This pull request comes from a fork, and Cavix cannot open a branch in someone else's repository. " +
          "Apply the committable suggestions on the review instead.",
      );
    }

    // One commit on top of the pull request's head: blobs, a tree over the
    // head's tree, the commit, then the branch pointing at it.
    const base = must(await call<{ tree?: { sha?: string } }>("GET", `${repo}/git/commits/${headSha}`), "read the head commit");
    const tree: Array<{ path: string; mode: string; type: string; sha: string }> = [];
    for (const f of req.files) {
      const blob = must(await call<{ sha: string }>("POST", `${repo}/git/blobs`, { content: f.content, encoding: "utf-8" }), "write a file");
      tree.push({ path: f.path, mode: "100644", type: "blob", sha: blob.sha });
    }
    const newTree = must(await call<{ sha: string }>("POST", `${repo}/git/trees`, { base_tree: base.tree?.sha, tree }), "build the tree");
    const commit = must(
      await call<{ sha: string }>("POST", `${repo}/git/commits`, { message: req.commitMessage, tree: newTree.sha, parents: [headSha] }),
      "create the commit",
    );
    const created = await call("POST", `${repo}/git/refs`, { ref: `refs/heads/${req.branch}`, sha: commit.sha });
    if (created.status === 422) {
      // The branch is Cavix's own from an earlier "@cavixcode fix": move it.
      must(await call("PATCH", `${repo}/git/refs/heads/${encodeURI(req.branch)}`, { sha: commit.sha, force: true }), "update the fix branch");
    } else {
      must(created, "create the fix branch");
    }

    const opened = await call<{ number?: number; html_url?: string }>("POST", `${repo}/pulls`, {
      title: req.title,
      head: req.branch,
      base: headRef,
      body: req.body,
      draft: true,
    });
    if (opened.status === 422) {
      // One fix pull request per pull request: refresh the open one.
      const open = must(
        await call<Array<{ number: number; html_url: string }>>(
          "GET",
          `${repo}/pulls?state=open&head=${encodeURIComponent(`${ref.owner}:${req.branch}`)}`,
        ),
        "find the open fix pull request",
      );
      const existing = open[0];
      if (!existing) throw new Error(`github: could not open the fix pull request: ${JSON.stringify(opened.data).slice(0, 200)}`);
      must(await call("PATCH", `${repo}/pulls/${existing.number}`, { body: req.body, title: req.title }), "update the fix pull request");
      return { number: existing.number, htmlUrl: existing.html_url, updated: true };
    }
    const pr = must(opened, "open the fix pull request");
    return { number: pr.number ?? 0, htmlUrl: pr.html_url ?? "", updated: false };
  }

  async postReview(ref: PullRef, review: ReviewSubmission): Promise<PostedReview> {
    const url = `${this.baseUrl}/repos/${ref.owner}/${ref.repo}/pulls/${ref.number}/reviews`;
    const res = await this.fetchImpl(url, {
      method: "POST",
      headers: {
        ...(await this.headers(ref, "application/vnd.github+json")),
        "content-type": "application/json",
      },
      body: JSON.stringify({
        // Omit commit_id entirely when unknown — GitHub then reviews the PR's
        // latest commit. Sending "" is a 422.
        ...(ref.headSha ? { commit_id: ref.headSha } : {}),
        body: review.body,
        event: review.event,
        // GitHub anchors review comments on the RIGHT (new) side of the diff.
        comments: review.comments.map((c) => ({
          path: c.path,
          line: c.line,
          side: "RIGHT",
          // start_line marks a multi-line comment; GitHub requires it to be
          // strictly before `line` and on a side of its own.
          ...(c.startLine !== undefined && c.startLine < c.line
            ? { start_line: c.startLine, start_side: "RIGHT" }
            : {}),
          body: c.body,
        })),
      }),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`github: post review HTTP ${res.status} ${res.statusText}: ${detail.slice(0, 300)}`);
    }
    const data = (await res.json()) as { id: number; html_url: string };
    return { id: data.id, htmlUrl: data.html_url };
  }
}

/**
 * The browser root that matches an API root.
 *
 * GitHub.com splits the two across hosts (api.github.com vs github.com); GitHub
 * Enterprise puts both on one host and hangs the API off /api/v3. Getting this
 * wrong does not fail loudly, it just links every finding in every review at a
 * URL nobody can open, so both shapes are handled explicitly and anything
 * unrecognised keeps its own origin rather than being rewritten to github.com.
 */
export function webRootFrom(apiBaseUrl: string): string {
  const trimmed = apiBaseUrl.replace(/\/+$/, "");
  try {
    const u = new URL(trimmed);
    if (u.hostname === "api.github.com") return "https://github.com";
    // Enterprise: https://ghe.acme.com/api/v3 -> https://ghe.acme.com
    return `${u.origin}${u.pathname.replace(/\/api\/v3$/, "").replace(/\/+$/, "")}`;
  } catch {
    // A base URL that is not a URL is a misconfiguration the client will report
    // on its first call. Returning "" here means the review renders paths as
    // plain text, which is the honest outcome for "we do not know the host".
    return "";
  }
}

/**
 * Job lookups one history fetch may spend on runs whose `updated_at` cannot be
 * trusted. Bounded because the first fetch of an old repository can be all of
 * them; later fetches only see new runs, which never need one.
 */
const MAX_JOB_LOOKUPS = 30;

/** GitHub caps a check-run title at 255 characters and a summary at 65535. */
const MAX_CHECK_TITLE = 255;
const MAX_CHECK_SUMMARY = 65000;

/**
 * The wire body for a check run. `completed_at` is set explicitly on the final
 * update so the PR shows a real duration rather than "0s": GitHub only fills it
 * in itself when the conclusion arrives in the same call that created the run.
 */
function checkPayload(input: CheckRunInput): Record<string, unknown> {
  return {
    status: input.status,
    ...(input.conclusion ? { conclusion: input.conclusion } : {}),
    ...(input.status === "completed" ? { completed_at: new Date().toISOString() } : {}),
    ...(input.detailsUrl ? { details_url: input.detailsUrl } : {}),
    output: {
      title: input.title.slice(0, MAX_CHECK_TITLE),
      summary: input.summary.slice(0, MAX_CHECK_SUMMARY),
    },
  };
}
