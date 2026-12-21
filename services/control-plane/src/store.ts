import { randomBytes, randomUUID } from "node:crypto";
import type { Finding, Severity } from "@cavix/core";
import { OrgGraph } from "@cavix/orggraph";
import { computeOrgRollup, InMemoryAnalyticsStore, type ReviewEvent } from "@cavix/analytics";
import { calibrate, type DecisionRecord, type OrgCalibration } from "@cavix/learning";
import {
  beginPosting,
  coerceLedger,
  decideClaim,
  finishRun,
  isActive,
  reviewBudget,
  type Budget,
  type ClaimOutcome,
  type ClaimRequest,
  type PrLedger,
  type ReviewRun,
} from "@cavix/review-session";
import type { RetentionAttestation } from "@cavix/zero-retention";
import { hashPassword, verifyPassword, encryptSecret, decryptSecret, fingerprint } from "./auth.ts";

// The control-plane store. In-memory for Phase 1; the same port backs Postgres in
// production. It records orgs, repos, reviews, per-finding accept/reject DECISIONS
// (the learning-loop signal), plus the things a real dashboard needs: user accounts,
// team membership, and per-org BYOK / review settings.

export type DecisionState = "accepted" | "rejected";

export type Role = "owner" | "admin" | "reviewer" | "member";

export const ROLES: readonly Role[] = ["owner", "admin", "reviewer", "member"];

/**
 * A link that lets somebody into a workspace.
 *
 * Joining used to need nothing but the workspace's NAME: sign up, type "acme",
 * and you were a member of acme, reading the findings on its private
 * repositories. A name is not a secret, so joining takes something that is.
 */
export interface Invite {
  code: string;
  org: string;
  createdBy: string;
  createdAt: string;
  expiresAt: string;
}

/** How long an invite link works. Long enough for a holiday, short of forever. */
export const INVITE_TTL_MS = 14 * 24 * 3600_000;

/** What an invited teammate can do on arrival. An owner can change it. */
export const INVITED_ROLE: Role = "reviewer";

/**
 * Names a workspace may have. A slash is excluded because names are joined with
 * repository names in URLs and logs, and control characters because they are how
 * two different names are made to look the same.
 */
const ORG_NAME = /^[\p{L}\p{N}][\p{L}\p{N} ._&'-]{0,63}$/u;

export function isValidOrgName(name: string): boolean {
  return ORG_NAME.test(name);
}

export interface User {
  id: string;
  email: string;
  name: string;
  org: string;
  role: Role;
  passwordHash: string;
  createdAt: string;
  provider?: "password" | "github" | "gitlab";
  githubLogin?: string;
  /** GitHub's numeric account id. A login and an email can both change; this cannot. */
  githubId?: number;
  /** Sessions issued before this moment are refused. ISO timestamp. */
  sessionsValidAfter?: string;
}

/** What the API returns for a user — never the password hash. */
export interface PublicUser {
  id: string;
  email: string;
  name: string;
  org: string;
  role: Role;
  createdAt: string;
  provider?: "password" | "github" | "gitlab";
  githubLogin?: string;
}

export type Tone = "concise" | "detailed" | "educational" | "assertive" | "chill";

/** Per-org BYOK + review configuration, editable from the dashboard Settings page. */
export interface OrgSettings {
  llmProvider: string;   // anthropic | openai | google | selfhosted
  llmModel: string;
  autoReview: boolean;
  reviewDraftPRs: boolean;
  tone: Tone;
  failOn: string[];      // severities that fail the check run
  policyEnabled: boolean;
  airgapped: boolean;
  /**
   * Stage 10. When on (the default), a finding is reproduced in a sandbox before
   * it is posted and dropped if it cannot be. Owners can turn it off to trade
   * proof for speed and cost.
   */
  verifyFindings: boolean;
  /** Write the summary + walkthrough into the PR description instead of the comment. */
  summaryInDescription: boolean;
  /**
   * Escalate the review from a comment to REQUEST_CHANGES when `failOn`
   * severities are found or a pre-merge rule fails. OFF by default — blocking a
   * team's merges is never something a tool should switch on for them.
   */
  requestChangesOnFail: boolean;
  /** Optional path filters (like .cavix.yaml). Empty include = review everything. */
  pathFilters: { include: string[]; exclude: string[] };
  /** Optional pre-merge gate (OFF by default). Owner writes plain-English rules. */
  preMergeChecks: { enabled: boolean; rules: string[] };
  /**
   * How many reviews one pull request may receive before Cavix stops.
   *
   * A PAID setting, and the store enforces that rather than trusting the caller:
   * on the free tier the limit is a fixed property of the tier, and one a
   * maintainer could raise would not be a limit. `effectiveReviewsPerPr` ignores
   * this field entirely for a free workspace, so a value left behind by a
   * downgrade cannot keep working.
   *
   * Absent means the tier default.
   */
  reviewsPerPullRequest?: number;
  /** Which sections the posted PR review comment includes (structure control). */
  reviewSections: {
    summary: boolean;
    changedFiles: boolean;
    sequenceDiagram: boolean;
    reviewEffort: boolean;
    relatedIssues: boolean;
    inlineFindings: boolean;
    proof: boolean;
  };
  /** Set once a BYOK key is stored. The raw key is AES-GCM encrypted and never returned. */
  apiKeyFingerprint?: string;
  apiKeySetAt?: string;
}

/**
 * A provider sign-in credential. GitHub App user tokens expire after 8 hours and
 * come with a refresh token, so the refresh half has to be stored or the user is
 * signed out of their own repositories every working day.
 */
export interface OAuthTokens {
  accessToken: string;
  refreshToken?: string;
  /** Epoch ms. Absent means the token does not expire (classic OAuth App). */
  expiresAt?: number;
}

export interface Decision {
  state: DecisionState;
  user: string;
  at: string;
}

export interface StoredFinding {
  id: string;
  reviewId: string;
  path: string;
  line: number;
  severity: string;
  category: string;
  title: string;
  source: string;
  /**
   * The confidence this finding carried when it was posted.
   *
   * The orchestrator has always sent it and this row always threw it away, which
   * broke Stage 12 in a way nothing surfaced: a confidence threshold learned
   * from decisions is only derivable if you know what confidence each decided
   * finding had. Optional because rows written before this existed do not carry
   * one, and a decision with no confidence informs the accept rates and nothing
   * else. See `calibration()`.
   */
  confidence?: number;
  immutable: boolean;
  agent?: string;
  /** Execution-verified (Stage 10) — eligible for the public proven-catches feed. */
  verified: boolean;
  decision?: Decision;
}

export type OrgTier = "free" | "paid";

/**
 * Hosts a workspace connects with a token it pasted.
 *
 * GitHub is absent on purpose: a GitHub App mints its own short-lived
 * installation token per repository, so there is no secret to hold. Every other
 * host has no equivalent, and its token is held per WORKSPACE rather than per
 * deployment, because one shared token would read every customer's repositories.
 */
export type TokenPlatform = "gitlab" | "bitbucket" | "bitbucket-server" | "azure";

/** The set above, for narrowing an untrusted path segment. */
export const TOKEN_PLATFORMS: readonly TokenPlatform[] = [
  "gitlab",
  "bitbucket",
  "bitbucket-server",
  "azure",
];

export function isTokenPlatform(v: string): v is TokenPlatform {
  return (TOKEN_PLATFORMS as readonly string[]).includes(v);
}

export interface Org {
  id: string;
  name: string;
  tier: OrgTier;
  /** Opt-in to publish VERIFIED findings on public repos to the proven feed. */
  provenFeedOptIn: boolean;
  createdAt: string;
  /** ISO date a paid trial ends; while active the org gets paid-tier limits. */
  trialEndsAt?: string;
  /** Founder override of reviews/day for this specific org (beats the tier default). */
  reviewsPerDayOverride?: number;
  /** When true, reviews are blocked (limit 0) — used to pause abusive/expired orgs. */
  suspended?: boolean;
}

/** An org plus computed operator fields, for the founder/admin console. */
export interface OrgAdminView extends Org {
  members: number;
  repos: number;
  reviews: number;
  effectiveReviewsPerDay: number;
  trialActive: boolean;
  /** Days until the trial ends; negative once expired, undefined with no trial. */
  trialDaysLeft?: number;
  /** Reviews in the last 24h, and that as a percentage of the daily limit. */
  reviewsToday: number;
  usagePct: number;
  /** When this org last had a review — the honest "are they actually using it" signal. */
  lastActivityAt?: string;
  /** Has a BYOK key been saved? Without one, every review fails — the #1 support case. */
  apiKeySet: boolean;
  /** Are findings being proven before posting for this org? */
  verifyFindings: boolean;
}

/**
 * Platform-wide numbers for the founder console: who is signed up, who is
 * actually using it, whose trial is about to end, and what that is worth.
 */
export interface PlatformStats {
  generatedAt: string;
  users: { total: number; new7d: number; new30d: number; withGithub: number };
  orgs: {
    total: number;
    free: number;
    paid: number;
    trialActive: number;
    trialExpiring7d: number;
    trialExpired: number;
    suspended: number;
    new7d: number;
    activeLast7d: number;
    withApiKey: number;
  };
  repos: { total: number; enabled: number; public: number; private: number };
  reviews: { total: number; last24h: number; last7d: number; perDay14: number[] };
  findings: { total: number; verified: number; accepted: number; rejected: number; bySeverity: Record<string, number> };
  /**
   * Estimated, not billed. Seats are members of paid orgs at the configured
   * per-seat price; trial seats are the same sum for orgs still in trial, which
   * is the pipeline if they convert. Labelled as an estimate everywhere it shows.
   */
  revenue: { pricePerSeat: number; paidSeats: number; estimatedMrr: number; trialSeats: number; pipelineMrr: number };
}

export interface Repo {
  id: string;
  org: string;
  name: string;
  visibility: "public" | "private";
  /** Whether Cavix reviews this repo. The execution gatekeeper reviews only if true. */
  enabled: boolean;
  /** Which host it lives on. Absent on rows written before this was recorded. */
  platform?: string;
}

export interface ProvenCatch {
  org: string;
  repo: string;
  title: string;
  category: string;
  severity: string;
  at: string;
}

export interface ReviewRecord {
  id: string;
  org: string;
  repo: string;
  pr: number;
  title: string;
  /** Link to the posted review. */
  url?: string;
  /** Link to the pull request itself. */
  prUrl?: string;
  createdAt: string;
  findings: StoredFinding[];
  /**
   * What this review cost and how it ran. The orchestrator has known all of it
   * since Phase 0 and simply never sent it, so the dashboard could show what
   * Cavix found and never what it cost to find, which is half of the question
   * anyone renewing a budget is actually asking.
   */
  costUsd?: number;
  model?: string;
  durationMs?: number;
  /** Findings reproduced in the sandbox before posting. */
  verifiedCount?: number;
  /** Findings the sandbox DISPROVED, which were never posted. */
  suppressedCount?: number;
  /**
   * Stage 13. Proof that every sandbox this review provisioned was destroyed.
   *
   * Retained deliberately and for a long time: a regulated buyer's auditor asks
   * about a review from four months ago, and a proof that expires with the
   * dashboard's default retention is a proof they cannot use. It is safe to keep
   * because it names no code, no path and no commit.
   */
  retention?: RetentionAttestation;
}

export interface SaveReviewInput {
  org: string;
  repo: string;
  pr: number;
  title: string;
  url?: string;
  prUrl?: string;
  findings: Array<Finding & { verified?: boolean }>;
  costUsd?: number;
  model?: string;
  durationMs?: number;
  verifiedCount?: number;
  suppressedCount?: number;
  retention?: RetentionAttestation;
}

/**
 * A workspace turning Cavix off, in whole or in part.
 *
 * The roadmap calls this "your single most important leading indicator of
 * churn", and nothing was recording it. A repo toggled off, or a pull request
 * paused, is the moment a customer starts leaving, and it is invisible in a
 * findings table.
 */
export interface MuteEvent {
  org: string;
  /** "repo" (toggled off in the dashboard) or "pr" ("@cavixcode pause"). */
  scope: "repo" | "pr";
  target: string;
  /** True when Cavix was turned back on. */
  restored: boolean;
  at: string;
}

/** One day of the trend series. Dates are YYYY-MM-DD in UTC. */
export interface DayPoint {
  date: string;
  reviews: number;
  findings: number;
  verified: number;
  accepted: number;
  rejected: number;
  costUsd: number;
}

/** One repository's contribution, for the per-repo rollup. */
export interface RepoRollup {
  repo: string;
  reviews: number;
  findings: number;
  verified: number;
  actionRate: number;
  hoursSaved: number;
  costUsd: number;
}

/**
 * Everything the Reports page needs, computed once.
 *
 * The ROI numbers come from `@cavix/analytics`, not from a second model written
 * here: the package already owns an explicit, tunable minutes-per-severity model
 * and having two of them is how a dashboard and a sales deck end up quoting
 * different hours for the same month.
 */
export interface OrgAnalytics {
  days: DayPoint[];
  repos: RepoRollup[];
  totalFindings: number;
  actionRate: number;
  defectsCaught: number;
  reviewerHoursSaved: number;
  /** Mean cost of a review over the window, in USD. 0 when nothing reported it. */
  costPerReview: number;
  totalCostUsd: number;
  /** Verified findings as a share of all findings posted. */
  verifiedShare: number;
  /** Cavix switched off somewhere in the window. The churn signal. */
  muteEvents: MuteEvent[];
  /**
   * Action rate over the first half of the window versus the second, as a
   * percentage-point change. Negative means the team is acting on fewer of
   * Cavix's comments than it was, which is the earliest sign of a workspace on
   * its way out.
   */
  actionRateTrend: number;
}

/** Aggregate numbers for the dashboard Overview page. */
export interface OrgStats {
  reviews: number;
  findings: number;
  verified: number;
  accepted: number;
  rejected: number;
  actionRate: number;      // accepted / (accepted+rejected)
  falsePositiveRate: number;
  reposConnected: number;
  bySeverity: Record<string, number>;
  reviewsLast7Days: number[]; // oldest → newest
  hoursSaved: number;
}

export interface Store {
  createOrg(name: string, opts?: { tier?: OrgTier; provenFeedOptIn?: boolean }): Org;
  createRepo(org: string, name: string, opts?: { visibility?: "public" | "private"; enabled?: boolean; platform?: string }): Repo;
  getOrg(name: string): Org | undefined;
  setProvenFeedOptIn(org: string, optIn: boolean): void;
  listOrgs(): Org[];
  listRepos(org: string): Repo[];
  removeRepo(org: string, name: string): boolean;
  /** Enable/disable Cavix for a repo (upserts on enable; no-op create on disable). */
  setRepoEnabled(org: string, name: string, enabled: boolean, visibility?: "public" | "private"): Repo | null;
  /** Gatekeeper: is this "owner/name" repo enabled in any workspace? */
  isRepoEnabled(fullName: string): boolean;
  /** Gatekeeper detail: the enabled row plus the workspace that owns it (for BYOK). */
  lookupRepo(fullName: string, platform?: string): { org: string; repo: Repo } | null;
  /** This workspace's own row for a repository, switched on or not. */
  getRepo(org: string, name: string): Repo | undefined;
  saveReview(input: SaveReviewInput): ReviewRecord;
  listReviews(org?: string, limit?: number): ReviewRecord[];
  getReview(id: string): ReviewRecord | undefined;
  reviewCountSince(org: string, sinceMs: number): number;
  /**
   * What Cavix remembers about one pull request: every finding raised on it and
   * how many reviews it has spent. Empty for a pull request nobody has reviewed,
   * which is an ordinary state and not an error.
   */
  prLedger(org: string, repo: string, pr: number): PrLedger;
  /** Replace it. The ORCHESTRATOR decides what is open; this only stores it. */
  savePrLedger(org: string, repo: string, pr: number, ledger: unknown): PrLedger;
  /** This pull request's review allowance: used, limit, and whether it is raisable. */
  prBudget(org: string, repo: string, pr: number): Budget;
  /** Record Cavix being switched off (or back on) somewhere. See MuteEvent. */
  recordMute(e: Omit<MuteEvent, "at">): void;
  listMutes(org: string, sinceMs?: number): MuteEvent[];
  /** Stage 5's contract graph for a workspace, or null before anything indexed it. */
  orgGraph(org: string): StoredOrgGraph | null;
  /** Replace the graph and mark `repo` as indexed now. */
  saveOrgGraph(org: string, repo: string, graph: unknown): StoredOrgGraph;
  /** Stage 6's CI run history for a workspace. Empty before anything ingested it. */
  ciHistory(org: string): StoredCiHistory;
  /** Replace one repository's runs and mark it fetched now. */
  saveCiHistory(org: string, repo: string, runs: unknown[]): StoredCiHistory;
  /** Trends, ROI and the per-repo rollup for the Reports page. */
  analytics(org: string, days?: number): OrgAnalytics;
  getFinding(id: string): StoredFinding | undefined;
  recordDecision(findingId: string, state: DecisionState, user: string): StoredFinding;
  listDecisions(): Array<{ findingId: string; reviewId: string; state: DecisionState; user: string; at: string; source: string }>;
  /** Stage 12. The confidence bars this workspace's own decisions have earned. */
  calibration(org: string): OrgCalibration;
  provenFeed(limit?: number): ProvenCatch[];

  // --- accounts & team ---
  createUser(input: { email: string; name: string; password: string; org: string; role?: Role }): PublicUser;
  getUserByEmail(email: string): User | undefined;
  getUser(id: string): User | undefined;
  verifyLogin(email: string, password: string): PublicUser | null;
  listTeam(org: string): PublicUser[];
  setRole(org: string, userId: string, role: Role): PublicUser;
  /** Take somebody out of a workspace. Their sessions end with it. */
  removeUser(org: string, userId: string): void;
  /** A fresh invite link for a workspace. Replaces the previous one. */
  createInvite(org: string, createdBy: string): Invite;
  /** The workspace's current link, if one is live. */
  inviteFor(org: string): Invite | undefined;
  revokeInvite(org: string): void;
  /** Look a code up. Undefined when it never existed, was replaced, or expired. */
  getInvite(code: string): Invite | undefined;
  /** Move an existing account into the workspace an invite names. Throws when it may not. */
  acceptInvite(userId: string, code: string): PublicUser;
  /** Create or update a user signed in via an OAuth provider (GitHub/GitLab). */
  upsertOAuthUser(input: OAuthUserInput): PublicUser;
  /** The same, saying whether it opened a new workspace. */
  signInOAuth(input: OAuthUserInput): { user: PublicUser; newWorkspace: boolean };
  setOAuthToken(userId: string, tokens: OAuthTokens): void;
  getOAuthToken(userId: string): OAuthTokens | null;
  /** Forget a dead credential, so the UI stops pretending the user is connected. */
  clearOAuthToken(userId: string): void;

  // --- GitHub App: pending round trips and installations ---
  /** Remember a round trip we are about to send someone on. */
  putOAuthState(rec: OAuthStateRecord): void;
  /** Take it back, once. A replayed state must not authenticate a second time. */
  takeOAuthState(state: string): OAuthStateRecord | null;
  /** Record or update an installation. Older payloads are discarded. */
  saveInstallation(install: Installation): Installation | null;
  listInstallations(org: string): Installation[];
  getInstallation(id: number): Installation | undefined;
  /** Forget one, on `installation.deleted`. */
  removeInstallation(id: number): void;
  /** The workspace opened by the person with this GitHub login. */
  orgOfGitHubLogin(login: string): string | undefined;
  /** A GitHub account was renamed: rewrite "old/repo" to "new/repo" everywhere. */
  renameOwner(from: string, to: string): void;
  // --- review runs: at most one review of a pull request in flight ---
  /**
   * Ask to run a review. Returns what the caller should do.
   *
   * The single-in-flight rule lives here rather than in whoever happens to call,
   * so there is one place to be right about it.
   */
  claimReviewRun(org: string, repo: string, pr: number, req: ClaimRequest): ClaimOutcome;
  /** What holds the slot right now, if anything. */
  getReviewRun(org: string, repo: string, pr: number): ReviewRun | undefined;
  /** Keep a long review's claim alive, and learn whether it still holds it. */
  touchReviewRun(org: string, repo: string, pr: number, runId: string): ReviewRun | undefined;
  /** Move into the state nothing may interrupt. */
  beginPostingRun(org: string, repo: string, pr: number, runId: string): ReviewRun | undefined;
  /** Release the slot. */
  finishReviewRun(
    org: string,
    repo: string,
    pr: number,
    runId: string,
    status: "completed" | "failed" | "cancelled",
    reason?: string,
  ): ReviewRun | undefined;
  /**
   * Release the slot for a given COMMIT rather than a given run id.
   *
   * For the failure path, which has lost the run id by the time it runs. Keyed
   * on the head SHA so it cannot release a NEWER review that superseded this
   * one: that run holds a different commit, and freeing its slot would let a
   * third push start a second concurrent review of the same pull request.
   */
  failReviewRunForHead(org: string, repo: string, pr: number, headSha: string, reason?: string): ReviewRun | undefined;

  /** Apply an `installation_repositories` delta. */
  updateInstallationRepos(
    id: number,
    added: Array<{ id: number; fullName: string; private: boolean }>,
    removed: number[],
    at: string,
  ): Installation | undefined;

  // --- BYOK / settings ---
  getSettings(org: string): OrgSettings;
  updateSettings(org: string, patch: Partial<OrgSettings>): OrgSettings;
  setApiKey(org: string, rawKey: string): OrgSettings;
  /** Decrypts and returns the stored BYOK key for the orchestrator to use. */
  getApiKey(org: string): string | null;
  /**
   * Store this workspace's GitLab access token, encrypted.
   *
   * GitHub needs nothing here: an App mints its own short-lived token per
   * install. GitLab has no equivalent, so a bot authenticates with a token
   * somebody pasted, and it is held per workspace rather than per deployment
   * because one shared token would read every customer's repositories.
   */
  setGitLabToken(org: string, rawToken: string): void;
  getGitLabToken(org: string): string | null;
  /** Forget it, so the dashboard offers "Connect" again. */
  clearGitLabToken(org: string): void;
  /** The same, for Bitbucket Cloud. Same reasoning: no per-install token exists. */
  setBitbucketToken(org: string, rawToken: string): void;
  getBitbucketToken(org: string): string | null;
  clearBitbucketToken(org: string): void;
  /**
   * The same again, for any host with no per-install credential.
   *
   * GitLab and Bitbucket Cloud keep their own named methods because their
   * storage predates this and is already in every persisted snapshot; this
   * routes to them so there is ONE code path and one encryption call site, and
   * a fifth platform costs a string rather than three more methods.
   */
  setPlatformToken(platform: TokenPlatform, org: string, rawToken: string): void;
  getPlatformToken(platform: TokenPlatform, org: string): string | null;
  clearPlatformToken(platform: TokenPlatform, org: string): void;

  // --- dashboard ---
  stats(org: string): OrgStats;

  // --- founder / platform admin ---
  /** The effective reviews/day for an org (suspended→0, override, trial→paid, else tier). */
  effectiveReviewsPerDay(org: string): number;
  /** The effective reviews-per-PULL-REQUEST for an org. Fixed on free. */
  effectiveReviewsPerPr(org: string): number;
  setTier(org: string, tier: OrgTier): Org;
  startTrial(org: string, days: number): Org;
  endTrial(org: string): Org;
  setReviewLimitOverride(org: string, reviewsPerDay: number | null): Org;
  setSuspended(org: string, suspended: boolean): Org;
  /** Every org with computed operator fields (members, repos, reviews, effective limit). */
  listOrgsAdmin(): OrgAdminView[];
  /** Platform-wide totals for the founder console. */
  platformStats(): PlatformStats;
}

export interface OAuthUserInput {
  email: string;
  name: string;
  /** The workspace name to open for somebody new. Adjusted if it is taken. */
  org: string;
  provider: "github" | "gitlab";
  login: string;
  providerId?: number;
  /** The provider vouched for this address. False for demo sign-in. */
  verified?: boolean;
  /** Join the workspace this invite names instead of opening one. */
  invite?: string;
}

function defaultSettings(): OrgSettings {
  return {
    llmProvider: process.env.CAVIX_AIRGAPPED === "true" ? "selfhosted" : process.env.CAVIX_LLM_PROVIDER || "anthropic",
    llmModel: process.env.CAVIX_LLM_MODEL || "claude-opus-5",
    autoReview: true,
    reviewDraftPRs: false,
    tone: "concise",
    failOn: ["critical"],
    policyEnabled: false,
    airgapped: process.env.CAVIX_AIRGAPPED === "true",
    verifyFindings: true,
    summaryInDescription: true,
    requestChangesOnFail: false,
    pathFilters: { include: [], exclude: ["**/*.min.js", "**/generated/**", "**/vendor/**"] },
    preMergeChecks: { enabled: false, rules: [] },
    reviewSections: { summary: true, changedFiles: true, sequenceDiagram: true, reviewEffort: true, relatedIssues: true, inlineFindings: true, proof: true },
  };
}

/** A full serializable dump of the store, used to persist to Postgres and reload. */
export interface StoreSnapshot {
  v: 1;
  orgs: Org[];
  repos: Repo[];
  reviews: ReviewRecord[];
  feed: ProvenCatch[];
  users: User[];
  settings: Array<[string, OrgSettings]>;
  apiKeys: Array<[string, string]>;
  oauthTokens: Array<[string, string]>;
  /** Optional so a snapshot written before GitLab support still restores. */
  gitlabTokens?: Array<[string, string]>;
  bitbucketTokens?: Array<[string, string]>;
  /** "platform:org" -> blob, for hosts added after those two. See platformTokens. */
  platformTokens?: Array<[string, string]>;
  /** Optional so a snapshot written before these existed still restores. */
  mutes?: MuteEvent[];
  /** Stage 5's cross-repo contract graph, per workspace. See `orgGraph`. */
  orgGraphs?: Array<[org: string, graph: StoredOrgGraph]>;
  /** Stage 6’s CI run history, per workspace. */
  ciRuns?: Array<[org: string, history: StoredCiHistory]>;
  /**
   * The per-pull-request finding ledgers, keyed "org repo pr".
   *
   * Optional so a snapshot written before this existed still restores. A
   * deployment that restores one starts every open pull request from an empty
   * ledger, which costs one review to rebuild and nothing else: the first review
   * after the upgrade raises the open findings again and they are tracked from
   * there.
   */
  prLedgers?: Array<[key: string, ledger: PrLedger]>;
  /**
   * GitHub App installations, keyed by GitHub's installation id.
   *
   * Persisted because it is the only record of WHAT Cavix may read. Before this
   * existed the answer was recomputed from a live API call every time somebody
   * opened the Repositories page, so between two page loads the store and GitHub
   * could disagree with nothing anywhere noticing.
   */
  installations?: Installation[];
  /** Live invite links. Optional so an older snapshot still restores. */
  invites?: Invite[];
}

/**
 * One GitHub App installation, as Cavix stores it.
 *
 * Repositories are keyed by GitHub's numeric id, not by `owner/name`. Renames
 * happen, and a repository keyed by name is orphaned the moment it is renamed:
 * the old row goes stale and a new one appears with no history, no settings and
 * no ledger. The numeric id is stable for the repository's lifetime.
 */
export interface Installation {
  id: number;
  org: string;
  accountLogin: string;
  accountId: number;
  accountType: "User" | "Organization";
  /** "all" means repositories added in future are automatically in scope. */
  repositorySelection: "all" | "selected";
  htmlUrl: string;
  suspended: boolean;
  repos: Array<{ id: number; fullName: string; private: boolean }>;
  /**
   * The payload timestamp this row was last written from.
   *
   * Webhook deliveries arrive out of order and are redelivered. An older
   * delivery applied on top of a newer one silently reverts the repository set,
   * so anything older than what is stored is discarded rather than applied.
   */
  updatedAt: string;
}

/**
 * A pending OAuth or install round trip.
 *
 * Held server-side as well as in a cookie, because the cookie does not always
 * survive the hop back from GitHub, and a callback that cannot prove which
 * session it belongs to must be rejected rather than guessed at.
 */
export interface OAuthStateRecord {
  state: string;
  /** The session that started it. Null when an anonymous visitor installed first. */
  uid: string | null;
  kind: "install" | "signin";
  /** PKCE verifier, kept out of the browser entirely. */
  codeVerifier?: string;
  /** Account login the user asked to install onto. */
  target?: string;
  /** Where to send them afterwards. Validated before it is stored. */
  next?: string;
  /** The invite they arrived with, checked again when they come back. */
  invite?: string;
  createdAt: number;
}

/** How long a pending round trip stays valid. GitHub round trips take seconds. */
export const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

/**
 * A workspace's contract graph as stored: the JSON the orggraph package
 * serialises, plus when each repository was last indexed.
 *
 * The per-repo timestamps are what make indexing incremental. Without them the
 * only options are re-indexing an entire organisation on every push or never
 * refreshing at all, and the second one is how a graph quietly starts describing
 * a codebase that no longer exists.
 */
export interface StoredOrgGraph {
  graph: unknown;
  indexedAt: Record<string, string>;
}

/**
 * A workspace's CI run history, and when each repository was last refreshed.
 *
 * Capped per repository, oldest out first. A build time from four months ago is
 * not evidence about a pipeline that has been rewritten twice since, and an
 * append-only list on a busy repository grows until the process dies.
 */
export interface StoredCiHistory {
  runs: unknown[];
  fetchedAt: Record<string, string>;
}

/** CI runs kept per repository. Roughly a month on a busy pipeline. */
const MAX_CI_RUNS_PER_REPO = 400;

/**
 * Pull-request ledgers kept, across every workspace.
 *
 * Generous, because evicting one costs correctness on a live pull request: it
 * forgets the open findings on it. Bounded all the same, because every merged
 * pull request would otherwise leave one in the snapshot row forever.
 */
const MAX_PR_LEDGERS = 20_000;

/**
 * Cap on remembered review runs.
 *
 * Only FINISHED rows are ever dropped. An active row is what stops a second
 * review of that pull request, and evicting one would produce exactly the
 * duplicate the whole mechanism exists to prevent.
 */
const MAX_REVIEW_RUNS = 20_000;

/** Public feed entries and mute events kept. Both only ever show their newest. */
const MAX_FEED = 1_000;
const MAX_MUTES = 20_000;

const PROVIDERS = ["anthropic", "openai", "google", "selfhosted"];
const TONES: readonly Tone[] = ["concise", "detailed", "educational", "assertive", "chill"];
const FAIL_ON = ["critical", "high", "medium", "low", "info"];

/**
 * A settings change off the wire, checked field by field.
 *
 * What is stored here is what the orchestrator runs on every pull request. A
 * `failOn` that arrived as a string, or a `rules` list holding an object, used to
 * be saved as sent and then broke every review in the workspace until somebody
 * worked out which setting it was. So a value of the wrong shape is refused, by
 * name, at the moment somebody can still fix it.
 *
 * Unknown keys are dropped: a page from an older or newer build is not an error.
 */
export function coerceSettingsPatch(body: Record<string, unknown>): Partial<OrgSettings> {
  const out: Record<string, unknown> = {};
  const bad = (key: string, want: string): never => {
    throw new Error(`${key} must be ${want}`);
  };
  const has = (o: Record<string, unknown>, k: string) => o[k] !== undefined;
  const object = (key: string): Record<string, unknown> => {
    const v = body[key];
    if (typeof v !== "object" || v === null || Array.isArray(v)) bad(key, "an object");
    return v as Record<string, unknown>;
  };
  const strings = (key: string, v: unknown, max: number, length: number): string[] => {
    if (!Array.isArray(v) || v.some((s) => typeof s !== "string")) bad(key, "a list of text");
    const list = [...new Set((v as string[]).map((s) => s.trim()).filter(Boolean))];
    if (list.length > max || list.some((s) => s.length > length)) {
      bad(key, `at most ${max} entries of ${length} characters`);
    }
    return list;
  };

  for (const k of ["autoReview", "reviewDraftPRs", "policyEnabled", "verifyFindings", "summaryInDescription", "requestChangesOnFail"]) {
    if (!has(body, k)) continue;
    if (typeof body[k] !== "boolean") bad(k, "true or false");
    out[k] = body[k];
  }
  if (has(body, "llmProvider")) {
    if (!PROVIDERS.includes(body.llmProvider as string)) bad("llmProvider", `one of ${PROVIDERS.join(", ")}`);
    out.llmProvider = body.llmProvider;
  }
  if (has(body, "llmModel")) {
    const model = typeof body.llmModel === "string" ? body.llmModel.trim() : "";
    if (!model || model.length > 200) bad("llmModel", "a model id");
    out.llmModel = model;
  }
  if (has(body, "tone")) {
    if (!TONES.includes(body.tone as Tone)) bad("tone", `one of ${TONES.join(", ")}`);
    out.tone = body.tone;
  }
  if (has(body, "failOn")) {
    const list = strings("failOn", body.failOn, FAIL_ON.length, 20);
    if (list.some((s) => !FAIL_ON.includes(s))) bad("failOn", `a list of ${FAIL_ON.join(", ")}`);
    out.failOn = list;
  }
  if (has(body, "pathFilters")) {
    const pf = object("pathFilters");
    out.pathFilters = {
      ...(has(pf, "include") ? { include: strings("pathFilters.include", pf.include, 200, 300) } : {}),
      ...(has(pf, "exclude") ? { exclude: strings("pathFilters.exclude", pf.exclude, 200, 300) } : {}),
    };
  }
  if (has(body, "preMergeChecks")) {
    const pm = object("preMergeChecks");
    if (has(pm, "enabled") && typeof pm.enabled !== "boolean") bad("preMergeChecks.enabled", "true or false");
    out.preMergeChecks = {
      ...(has(pm, "enabled") ? { enabled: pm.enabled } : {}),
      ...(has(pm, "rules") ? { rules: strings("preMergeChecks.rules", pm.rules, 100, 500) } : {}),
    };
  }
  if (has(body, "reviewSections")) {
    const rs = object("reviewSections");
    const known = Object.keys(defaultSettings().reviewSections);
    const sections: Record<string, boolean> = {};
    for (const k of known) {
      if (!has(rs, k)) continue;
      if (typeof rs[k] !== "boolean") bad(`reviewSections.${k}`, "true or false");
      sections[k] = rs[k] as boolean;
    }
    out.reviewSections = sections;
  }
  if (typeof body.reviewsPerPullRequest === "number") out.reviewsPerPullRequest = body.reviewsPerPullRequest;
  return out as Partial<OrgSettings>;
}

export class InMemoryStore implements Store {
  private orgs = new Map<string, Org>();
  private repos = new Map<string, Repo>();
  private reviews: ReviewRecord[] = [];
  private findings = new Map<string, StoredFinding>();
  private feed: ProvenCatch[] = [];
  private users = new Map<string, User>();      // by id
  private usersByEmail = new Map<string, User>();
  private settings = new Map<string, OrgSettings>();
  /** "org repo pr" → what Cavix remembers about that pull request. See prLedger. */
  private prLedgers = new Map<string, PrLedger>();
  private apiKeys = new Map<string, string>();  // org → encrypted key blob
  /** org → encrypted GitLab access token. See setGitLabToken. */
  private gitlabTokens = new Map<string, string>();
  /** org -> encrypted Bitbucket access token. See setBitbucketToken. */
  private bitbucketTokens = new Map<string, string>();
  /**
   * "platform:org" -> encrypted access token, for every host added after the two
   * above. Keyed rather than one map per platform, so the next one costs a
   * string. GitLab and Bitbucket Cloud keep their own maps because those are
   * already in every persisted snapshot and a migration would silently
   * disconnect every workspace that had connected one.
   */
  private platformTokens = new Map<string, string>();
  private oauthTokens = new Map<string, string>(); // userId → encrypted provider token
  private installations = new Map<number, Installation>();
  /** "org repo pr" -> whichever review holds the single in-flight slot. */
  private reviewRuns = new Map<string, ReviewRun>();
  /**
   * Pending round trips. Deliberately NOT in the snapshot: they live ten
   * minutes, and a restart losing one costs somebody a second click, while
   * persisting them would put a PKCE verifier in the database for no benefit.
   */
  private oauthStates = new Map<string, OAuthStateRecord>();
  private invites = new Map<string, Invite>();
  private mutes: MuteEvent[] = [];
  private orgGraphs = new Map<string, StoredOrgGraph>();
  private ciRuns = new Map<string, StoredCiHistory>();
  /**
   * Stage 12's derived thresholds, per workspace. Never persisted: it is a pure
   * function of the decisions, so a snapshot of it could only ever disagree with
   * them, and recomputing costs one pass over a workspace's decided findings.
   */
  private calibrations = new Map<string, OrgCalibration>();

  createOrg(name: string, opts: { tier?: OrgTier; provenFeedOptIn?: boolean } = {}): Org {
    const org: Org = { id: id8("org"), name, tier: opts.tier ?? "paid", provenFeedOptIn: opts.provenFeedOptIn ?? false, createdAt: new Date().toISOString() };
    this.orgs.set(name, org);
    if (!this.settings.has(name)) this.settings.set(name, defaultSettings());
    return org;
  }
  getOrg(name: string): Org | undefined {
    return this.orgs.get(name);
  }
  setProvenFeedOptIn(org: string, optIn: boolean): void {
    const o = this.orgs.get(org);
    if (!o) throw new Error(`no such org: ${org}`);
    o.provenFeedOptIn = optIn;
  }
  getRepo(org: string, name: string): Repo | undefined {
    return this.repos.get(repoKey(org, name));
  }
  createRepo(org: string, name: string, opts: { visibility?: "public" | "private"; enabled?: boolean; platform?: string } = {}): Repo {
    const visibility = opts.visibility ?? "private";
    const o = this.orgs.get(org);
    // Free tier onboards PUBLIC repos only — paid (or an active trial) unlocks private.
    const onTrial = !!o?.trialEndsAt && Date.parse(o.trialEndsAt) > Date.now();
    if (o?.tier === "free" && !onTrial && visibility !== "public") {
      throw new Error("free tier supports public repositories only; upgrade or start a trial for private repos");
    }
    const repo: Repo = {
      id: id8("repo"),
      org,
      name,
      visibility,
      enabled: opts.enabled ?? true,
      ...(opts.platform ? { platform: opts.platform } : {}),
    };
    this.repos.set(repoKey(org, name), repo);
    return repo;
  }
  setRepoEnabled(org: string, name: string, enabled: boolean, visibility: "public" | "private" = "private"): Repo | null {
    if (enabled) {
      // One repository, one workspace. A second one switching it on used to look
      // like it worked while every review went on landing in the first.
      const owner = this.lookupRepo(name, "github");
      if (owner && owner.org !== org) {
        throw new Error(`${name} is already being reviewed by another Cavix workspace. Switch it off there first.`);
      }
      // Always through createRepo, so the tier rule is asked every time and the
      // visibility follows GitHub if the repository was made public or private.
      const prior = this.getRepo(org, name);
      const repo = this.createRepo(org, name, { visibility, enabled: true, platform: "github" });
      if (prior) repo.id = prior.id;
      return repo;
    }
    const repo = this.getRepo(org, name);
    if (!repo) return null; // switching off a repo we never tracked is a no-op
    repo.enabled = false;
    return repo;
  }
  isRepoEnabled(fullName: string): boolean {
    return this.lookupRepo(fullName) !== null;
  }
  /**
   * Find the enabled row for "owner/name" and the workspace that owns it.
   * The orchestrator needs the owning org to load that workspace's BYOK key —
   * the GitHub owner login is a different name and must not be used for it.
   */
  lookupRepo(fullName: string, platform?: string): { org: string; repo: Repo } | null {
    for (const r of this.repos.values()) {
      if (r.name !== fullName || r.enabled === false) continue;
      // "acme/api" on GitLab is not "acme/api" on GitHub. Rows written before
      // the platform was recorded match any, as they always did.
      if (platform && r.platform && r.platform !== platform) continue;
      return { org: r.org, repo: r };
    }
    return null;
  }
  listOrgs(): Org[] {
    return [...this.orgs.values()];
  }
  listRepos(org: string): Repo[] {
    return [...this.repos.values()].filter((r) => r.org === org);
  }
  removeRepo(org: string, name: string): boolean {
    return this.repos.delete(repoKey(org, name));
  }

  /**
   * A repository or its owner was renamed on GitHub.
   *
   * Webhooks carry the new name from that moment, so a row still under the old
   * one reads as "not switched on" and reviews stop with nothing to explain it.
   * The open findings are filed by name too and move with it.
   */
  private renameRepo(from: string, to: string): void {
    if (from === to) return;
    for (const repo of [...this.repos.values()]) {
      if (repo.name !== from || (repo.platform && repo.platform !== "github")) continue;
      this.repos.delete(repoKey(repo.org, from));
      repo.name = to;
      if (!this.getRepo(repo.org, to)) this.repos.set(repoKey(repo.org, to), repo);
      for (const [key, ledger] of [...this.prLedgers]) {
        const [org, name, pr] = key.split("\u001f");
        if (org !== repo.org || name !== from) continue;
        this.prLedgers.delete(key);
        this.prLedgers.set(this.prKey(org, to, Number(pr)), ledger);
      }
    }
  }

  reviewCountSince(org: string, sinceMs: number): number {
    const cutoff = Date.now() - sinceMs;
    return this.reviews.filter((r) => r.org === org && Date.parse(r.createdAt) >= cutoff).length;
  }

  // ---------- the per-pull-request ledger ----------
  //
  // The control-plane STORES this and the orchestrator DECIDES it, the same
  // split as Stage 5's contract graph and for the same reason: only the
  // orchestrator holds the diff, and reconciling a finding against the code it
  // pointed at is not something this service can do or should try to.
  //
  // It lives here rather than in the orchestrator's memory because the
  // orchestrator is a restartable, horizontally scaled worker. A ledger held
  // there would be lost on the next deploy and invisible to its siblings, which
  // means a redeploy mid-pull-request would silently clear every open finding —
  // the exact failure this whole feature exists to prevent.

  /**
   * The map key, and the separator is deliberate.
   *
   * A workspace name is free text a customer typed, spaces and slashes
   * included, so joining on any character a name may legally contain lets two
   * different pull requests collide on one key: workspace "acme eng" with repo
   * "a/b" and workspace "acme" with repo "eng a/b" produce the same string, and
   * one customer would then read the other's open findings. The ASCII unit
   * separator cannot appear in an org name, a repository name or a number.
   */
  private prKey(org: string, repo: string, pr: number): string {
    return [org, repo, String(pr)].join("\u001f");
  }

  prLedger(org: string, repo: string, pr: number): PrLedger {
    return this.prLedgers.get(this.prKey(org, repo, pr)) ?? { entries: [], reviewsUsed: 0 };
  }

  savePrLedger(org: string, repo: string, pr: number, ledger: unknown): PrLedger {
    // Narrowed on the way IN, not on the way out. This is the boundary an
    // untrusted payload crosses, and a malformed entry stored now is one that
    // every later review reads back and trusts.
    const clean = coerceLedger(ledger);
    this.prLedgers.set(this.prKey(org, repo, pr), clean);
    this.trimLedgers();
    return clean;
  }

  prBudget(org: string, repo: string, pr: number): Budget {
    const o = this.orgs.get(org);
    const onTrial = !!o?.trialEndsAt && Date.parse(o.trialEndsAt) > Date.now();
    // A workspace nobody has heard of is treated as paid, matching
    // `effectiveReviewsPerDay`: a deployment running without a control-plane
    // record must not have its reviews silently rationed.
    const tier = onTrial ? "paid" : (o?.tier ?? "paid");
    const settings = this.settings.get(org);
    return reviewBudget({
      tier,
      used: this.prLedger(org, repo, pr).reviewsUsed,
      ...(typeof settings?.reviewsPerPullRequest === "number"
        ? { override: settings.reviewsPerPullRequest }
        : {}),
      ...(process.env.CAVIX_FREE_REVIEWS_PER_PR
        ? { freeDefault: Number(process.env.CAVIX_FREE_REVIEWS_PER_PR) }
        : {}),
      ...(process.env.CAVIX_PAID_REVIEWS_PER_PR
        ? { paidDefault: Number(process.env.CAVIX_PAID_REVIEWS_PER_PR) }
        : {}),
    });
  }

  /**
   * Hold the ledger map to a bounded size.
   *
   * Every merged pull request leaves one behind forever otherwise, and the whole
   * map rides in a single snapshot row. Oldest-updated out first: a pull request
   * nobody has touched in months is either merged or abandoned, and either way
   * its ledger is history. If it comes back to life it starts from empty, which
   * costs a re-review and no correctness.
   */
  private trimLedgers(): void {
    if (this.prLedgers.size <= MAX_PR_LEDGERS) return;
    const byAge = [...this.prLedgers.entries()].sort((a, b) =>
      (a[1].updatedAt ?? "").localeCompare(b[1].updatedAt ?? ""),
    );
    for (const [key] of byAge.slice(0, this.prLedgers.size - MAX_PR_LEDGERS)) {
      this.prLedgers.delete(key);
    }
  }

  saveReview(input: SaveReviewInput): ReviewRecord {
    const reviewId = id8("rev");
    const findings: StoredFinding[] = input.findings.map((f) => {
      const sf: StoredFinding = {
        id: id8("f"),
        reviewId,
        path: f.path,
        line: f.line,
        severity: f.severity,
        category: f.category,
        title: f.title,
        source: f.source,
        ...(typeof f.confidence === "number" && Number.isFinite(f.confidence)
          ? { confidence: f.confidence }
          : {}),
        immutable: f.immutable === true,
        agent: f.agent,
        verified: f.verified === true,
      };
      this.findings.set(sf.id, sf);
      return sf;
    });
    const record: ReviewRecord = {
      id: reviewId,
      org: input.org,
      repo: input.repo,
      pr: input.pr,
      title: input.title,
      ...(input.url ? { url: input.url } : {}),
      ...(input.prUrl ? { prUrl: input.prUrl } : {}),
      createdAt: new Date().toISOString(),
      findings,
      ...(typeof input.costUsd === "number" ? { costUsd: input.costUsd } : {}),
      ...(input.model ? { model: input.model } : {}),
      ...(typeof input.durationMs === "number" ? { durationMs: input.durationMs } : {}),
      ...(typeof input.verifiedCount === "number" ? { verifiedCount: input.verifiedCount } : {}),
      ...(typeof input.suppressedCount === "number" ? { suppressedCount: input.suppressedCount } : {}),
      // Stamped with the review id we just minted. The orchestrator cannot send
      // one: its only candidate would be "owner/repo#12@sha", which puts a
      // repository name inside the artefact built to carry nothing about the
      // customer's code.
      ...(input.retention ? { retention: { ...input.retention, reviewId } } : {}),
    };
    this.reviews.unshift(record); // newest first

    // Proven-catches feed: only VERIFIED findings, only if the org opted in AND
    // the repo is public. Never leak private-repo data.
    const org = this.orgs.get(input.org);
    const repo = this.getRepo(input.org, input.repo);
    if (org?.provenFeedOptIn && repo?.visibility === "public") {
      for (const f of findings) {
        if (f.verified) this.feed.unshift({ org: input.org, repo: input.repo, title: f.title, category: f.category, severity: f.severity, at: record.createdAt });
      }
      this.feed.length = Math.min(this.feed.length, MAX_FEED);
    }
    return record;
  }

  provenFeed(limit = 100): ProvenCatch[] {
    return this.feed.slice(0, limit);
  }

  listReviews(org?: string, limit = 50): ReviewRecord[] {
    const filtered = org ? this.reviews.filter((r) => r.org === org) : this.reviews;
    return filtered.slice(0, limit);
  }
  getReview(id: string): ReviewRecord | undefined {
    return this.reviews.find((r) => r.id === id);
  }

  getFinding(id: string): StoredFinding | undefined {
    return this.findings.get(id);
  }

  recordDecision(findingId: string, state: DecisionState, user: string): StoredFinding {
    const f = this.findings.get(findingId);
    if (!f) throw new Error(`no such finding: ${findingId}`);
    // Immutable policy findings can be acknowledged but their PRESENCE is a fact;
    // we still record the human decision (signal for the org), but the finding is
    // never removed from the review by it.
    f.decision = { state, user, at: new Date().toISOString() };
    // This is the one event that changes a workspace's calibration, so it is the
    // one place the cache has to be dropped. Clicking Accept and then seeing the
    // Learnings page report the old bar for thirty seconds is exactly the kind of
    // thing that makes a customer stop believing the page.
    this.calibrations.delete(this.orgOfReview(f.reviewId));
    return f;
  }

  /** Which workspace a review belongs to, or "" if it has been dropped. */
  private orgOfReview(reviewId: string): string {
    return this.reviews.find((r) => r.id === reviewId)?.org ?? "";
  }

  listDecisions() {
    // Carries what the decision was ABOUT, not just its id.
    //
    // This used to return the finding id and nothing else, so the Learnings page
    // rendered a column of hashes. The page exists to show a customer that Cavix
    // is being tuned to their bar, and "f_3b91c204 · rejected" demonstrates
    // nothing to anyone.
    const out: Array<{
      findingId: string;
      reviewId: string;
      state: DecisionState;
      user: string;
      at: string;
      source: string;
      title: string;
      path: string;
      line: number;
      severity: string;
      category: string;
      verified: boolean;
      repo: string;
      // The two fields Stage 12's calibration is derived from. Both were sent by
      // the orchestrator and dropped here, so the learning package's inputs were
      // unreachable from the only real source of decisions in the product.
      confidence?: number;
      agent?: string;
    }> = [];
    const repoOf = new Map(this.reviews.map((r) => [r.id, r.repo]));
    for (const f of this.findings.values()) {
      if (!f.decision) continue;
      out.push({
        findingId: f.id,
        reviewId: f.reviewId,
        state: f.decision.state,
        user: f.decision.user,
        at: f.decision.at,
        source: f.source,
        title: f.title,
        path: f.path,
        line: f.line,
        severity: f.severity,
        category: f.category,
        verified: f.verified === true,
        repo: repoOf.get(f.reviewId) ?? "",
        ...(typeof f.confidence === "number" ? { confidence: f.confidence } : {}),
        ...(f.agent ? { agent: f.agent } : {}),
      });
    }
    return out.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  }

  /**
   * What one workspace has taught Cavix, as the confidence bars Stage 9 will use.
   *
   * Computed HERE rather than in the orchestrator, for the same reason the
   * contract graph and the CI history are stored here: this is the process that
   * owns the decisions. The alternative is shipping every decision a workspace
   * has ever made over the wire on every pull request so a stateless worker can
   * reduce them to a dozen numbers, which is both slower and a wider blast
   * radius on the one endpoint that already crosses a trust boundary.
   *
   * Cached until the next decision, because that is the only thing that changes
   * it. Reviews come and go without touching it: a posted finding nobody has
   * ruled on teaches nothing.
   */
  calibration(org: string): OrgCalibration {
    const hit = this.calibrations.get(org);
    if (hit) return hit;
    const computed = calibrate(this.decisionRecords(org));
    this.calibrations.set(org, computed);
    return computed;
  }

  /** This workspace's decisions, in the shape the learning package consumes. */
  private decisionRecords(org: string): DecisionRecord[] {
    const mine = new Set(this.reviews.filter((r) => r.org === org).map((r) => r.id));
    const out: DecisionRecord[] = [];
    for (const f of this.findings.values()) {
      if (!f.decision || !mine.has(f.reviewId)) continue;
      out.push({
        category: f.category,
        source: f.source,
        accepted: f.decision.state === "accepted",
        at: f.decision.at,
        ...(typeof f.confidence === "number" ? { confidence: f.confidence } : {}),
        ...(f.agent ? { agent: f.agent } : {}),
      });
    }
    return out;
  }

  // ---------- accounts & team ----------

  createUser(input: { email: string; name: string; password: string; org: string; role?: Role }): PublicUser {
    const email = input.email.trim().toLowerCase();
    if (this.usersByEmail.has(email)) throw new Error("an account with this email already exists");
    // First user of an org becomes the owner; the org is created on demand.
    if (!this.orgs.has(input.org)) this.createOrg(input.org, { tier: "free" });
    const isFirst = this.listTeam(input.org).length === 0;
    const user: User = {
      id: id8("usr"),
      email,
      name: input.name.trim() || email.split("@")[0],
      org: input.org,
      role: input.role ?? (isFirst ? "owner" : "member"),
      passwordHash: hashPassword(input.password),
      createdAt: new Date().toISOString(),
    };
    this.users.set(user.id, user);
    this.usersByEmail.set(email, user);
    return toPublic(user);
  }
  getUserByEmail(email: string): User | undefined {
    return this.usersByEmail.get(email.trim().toLowerCase());
  }
  getUser(id: string): User | undefined {
    return this.users.get(id);
  }
  verifyLogin(email: string, password: string): PublicUser | null {
    const user = this.getUserByEmail(email);
    if (!user || !verifyPassword(password, user.passwordHash)) return null;
    return toPublic(user);
  }
  listTeam(org: string): PublicUser[] {
    return [...this.users.values()].filter((u) => u.org === org).map(toPublic);
  }
  setRole(org: string, userId: string, role: Role): PublicUser {
    const u = this.users.get(userId);
    if (!u || u.org !== org) throw new Error("no such user in this org");
    if (!ROLES.includes(role)) throw new Error(`role must be one of ${ROLES.join(", ")}`);
    if (role !== "owner") this.keepAnOwner(u);
    u.role = role;
    return toPublic(u);
  }

  /** A workspace with no owner is one nobody can ever manage again. */
  private keepAnOwner(leaving: User): void {
    if (leaving.role !== "owner") return;
    const owners = [...this.users.values()].filter((u) => u.org === leaving.org && u.role === "owner");
    if (owners.length <= 1) throw new Error("this is the only owner; make somebody else an owner first");
  }

  removeUser(org: string, userId: string): void {
    const u = this.users.get(userId);
    if (!u || u.org !== org) throw new Error("no such user in this org");
    this.keepAnOwner(u);
    this.users.delete(u.id);
    this.usersByEmail.delete(u.email);
    this.oauthTokens.delete(u.id);
  }

  // ---------- invites ----------

  createInvite(org: string, createdBy: string): Invite {
    if (!this.orgs.has(org)) throw new Error(`no such org: ${org}`);
    this.revokeInvite(org);
    const now = Date.now();
    const invite: Invite = {
      code: randomBytes(18).toString("base64url"),
      org,
      createdBy,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + INVITE_TTL_MS).toISOString(),
    };
    this.invites.set(invite.code, invite);
    return invite;
  }

  inviteFor(org: string): Invite | undefined {
    for (const i of this.invites.values()) if (i.org === org) return this.getInvite(i.code);
    return undefined;
  }

  revokeInvite(org: string): void {
    for (const i of [...this.invites.values()]) if (i.org === org) this.invites.delete(i.code);
  }

  getInvite(code: string): Invite | undefined {
    const invite = this.invites.get(code);
    if (!invite) return undefined;
    if (Date.parse(invite.expiresAt) <= Date.now()) {
      this.invites.delete(code);
      return undefined;
    }
    return invite;
  }

  acceptInvite(userId: string, code: string): PublicUser {
    const user = this.users.get(userId);
    if (!user) throw new Error("no such user");
    const invite = this.getInvite(code);
    if (!invite) throw new Error("this invite link has expired; ask for a new one");
    if (user.org === invite.org) return toPublic(user);

    // An account belongs to one workspace. Somebody who signed in before being
    // invited has one of their own with nothing in it, and is moved out of it. A
    // workspace in use is not something to abandon on a click.
    const left = user.org;
    const inUse =
      this.listTeam(left).length > 1 ||
      this.listRepos(left).length > 0 ||
      this.apiKeys.has(left) ||
      this.reviews.some((r) => r.org === left);
    if (inUse) {
      throw new Error(
        `this account already belongs to the workspace "${left}", which is in use. Join "${invite.org}" with a different account.`,
      );
    }
    this.orgs.delete(left);
    this.settings.delete(left);
    this.revokeInvite(left);
    for (const i of this.listInstallations(left)) this.removeInstallation(i.id);
    user.org = invite.org;
    user.role = INVITED_ROLE;
    return toPublic(user);
  }

  /** The name asked for, or the nearest free one. */
  private freeOrgName(wanted: string): string {
    const taken = new Set([...this.orgs.keys()].map((n) => n.toLowerCase()));
    // Set up in advance by an admin and waiting for its first person.
    if (this.orgs.has(wanted) && this.listTeam(wanted).length === 0) return wanted;
    let name = wanted;
    for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${wanted}-${n}`;
    return name;
  }
  upsertOAuthUser(input: OAuthUserInput): PublicUser {
    return this.signInOAuth(input).user;
  }
  signInOAuth(input: OAuthUserInput): { user: PublicUser; newWorkspace: boolean } {
    const email = input.email.trim().toLowerCase();
    const existing = this.oauthAccount(input, email);
    if (existing) {
      if (input.verified && existing.provider !== input.provider) {
        // The first time GitHub vouches for this address. Nobody ever proved the
        // password account behind it belonged to the same person: anyone can sign
        // up with somebody else's email and wait for them. So the password stops
        // working and whoever is signed in with it is signed out.
        existing.passwordHash = hashPassword(randomUUID());
        existing.sessionsValidAfter = new Date().toISOString();
      }
      existing.provider = input.provider;
      existing.githubLogin = input.login;
      if (input.providerId) existing.githubId = input.providerId;
      if (input.name) existing.name = input.name;
      // Follow a changed address, but never trade a real one for the placeholder
      // GitHub gives out when somebody hides theirs.
      if (email !== existing.email && !isNoreply(email) && !this.usersByEmail.has(email)) {
        this.usersByEmail.delete(existing.email);
        existing.email = email;
        this.usersByEmail.set(email, existing);
      }
      return { user: toPublic(existing), newWorkspace: false };
    }

    const invite = input.invite ? this.getInvite(input.invite) : undefined;
    if (input.invite && !invite) throw new Error("this invite link has expired; ask for a new one");
    const org = invite ? invite.org : this.freeOrgName(input.org);
    if (!this.orgs.has(org)) this.createOrg(org, { tier: "free" });
    const isFirst = this.listTeam(org).length === 0;
    const user: User = {
      id: id8("usr"),
      email,
      name: input.name || input.login,
      org,
      role: isFirst ? "owner" : INVITED_ROLE,
      passwordHash: hashPassword(randomUUID()), // unusable password; login is via OAuth
      createdAt: new Date().toISOString(),
      provider: input.provider,
      githubLogin: input.login,
      ...(input.providerId ? { githubId: input.providerId } : {}),
    };
    this.users.set(user.id, user);
    this.usersByEmail.set(email, user);
    return { user: toPublic(user), newWorkspace: isFirst };
  }

  /**
   * Which account a provider sign-in belongs to.
   *
   * The numeric id first, because an email is not a stable key: make yours
   * private, or change it, and a lookup by email alone opens a second account
   * with an empty workspace while the real one sits there unreachable.
   */
  private oauthAccount(input: OAuthUserInput, email: string): User | undefined {
    if (input.providerId) {
      for (const u of this.users.values()) if (u.githubId === input.providerId) return u;
    }
    const byEmail = this.usersByEmail.get(email);
    if (byEmail) return byEmail;
    // Accounts from before the id was stored, filed under GitHub's placeholder.
    const legacy = this.usersByEmail.get(`${input.login.toLowerCase()}@users.noreply.github.com`);
    return legacy && !legacy.githubId && legacy.githubLogin === input.login ? legacy : undefined;
  }
  setOAuthToken(userId: string, tokens: OAuthTokens): void {
    this.oauthTokens.set(userId, encryptSecret(JSON.stringify(tokens)));
  }
  getOAuthToken(userId: string): OAuthTokens | null {
    const blob = this.oauthTokens.get(userId);
    if (!blob) return null;
    const plain = decryptSecret(blob);
    // Null means the blob will not decrypt, which in practice means
    // CAVIX_SECRET_KEY changed between deploys. Treat it as "no credential" so
    // the user is asked to reconnect, rather than as a hard error on every page.
    if (!plain) return null;
    try {
      const parsed = JSON.parse(plain) as OAuthTokens;
      return parsed.accessToken ? parsed : null;
    } catch {
      // Tokens saved before refresh support were a bare access-token string.
      // They still work until they expire, and the next refresh upgrades them.
      return { accessToken: plain };
    }
  }
  clearOAuthToken(userId: string): void {
    this.oauthTokens.delete(userId);
  }

  // ---------- GitHub App: pending round trips and installations ----------

  putOAuthState(rec: OAuthStateRecord): void {
    this.sweepOAuthStates();
    this.oauthStates.set(rec.state, rec);
  }

  /**
   * Single use, by design. A state that can be replayed is a state an attacker
   * can replay: they capture one callback URL and re-run it to bind an
   * installation they control onto somebody else's session.
   */
  takeOAuthState(state: string): OAuthStateRecord | null {
    if (!state) return null;
    const rec = this.oauthStates.get(state);
    if (!rec) return null;
    this.oauthStates.delete(state);
    if (Date.now() - rec.createdAt > OAUTH_STATE_TTL_MS) return null;
    return rec;
  }

  private sweepOAuthStates(): void {
    const cutoff = Date.now() - OAUTH_STATE_TTL_MS;
    for (const [k, v] of this.oauthStates) if (v.createdAt < cutoff) this.oauthStates.delete(k);
  }

  saveInstallation(install: Installation): Installation | null {
    const existing = this.installations.get(install.id);
    // Out-of-order delivery. Applying it would revert the repository set to what
    // it was before the newer event, and nothing would ever say so.
    if (existing && isOlder(install.updatedAt, existing.updatedAt)) return null;
    this.followRenames(existing?.repos ?? [], install.repos);
    this.installations.set(install.id, install);
    return install;
  }

  /** The same repository id under a new name is a rename, not a new repository. */
  private followRenames(before: Installation["repos"], after: Installation["repos"]): void {
    const was = new Map(before.filter((r) => r.id > 0).map((r) => [r.id, r.fullName]));
    for (const r of after) {
      const old = was.get(r.id);
      if (old && r.fullName) this.renameRepo(old, r.fullName);
    }
  }

  orgOfGitHubLogin(login: string): string | undefined {
    const wanted = login.toLowerCase();
    if (!wanted) return undefined;
    for (const u of this.users.values()) if (u.githubLogin?.toLowerCase() === wanted) return u.org;
    return undefined;
  }

  renameOwner(from: string, to: string): void {
    const prefix = `${from}/`;
    const names = new Set([...this.repos.values()].map((r) => r.name).filter((n) => n.startsWith(prefix)));
    for (const name of names) this.renameRepo(name, `${to}/${name.slice(prefix.length)}`);
  }

  listInstallations(org: string): Installation[] {
    return [...this.installations.values()]
      .filter((i) => i.org === org)
      .sort((a, b) => a.accountLogin.localeCompare(b.accountLogin));
  }

  getInstallation(id: number): Installation | undefined {
    return this.installations.get(id);
  }

  removeInstallation(id: number): void {
    this.installations.delete(id);
  }

  // ---------- review runs ----------

  claimReviewRun(org: string, repo: string, pr: number, req: ClaimRequest): ClaimOutcome {
    const key = this.prKey(org, repo, pr);
    const outcome = decideClaim(this.reviewRuns.get(key), req);
    if (outcome.decision === "claimed") {
      this.reviewRuns.set(key, outcome.run);
      this.trimReviewRuns();
    }
    return outcome;
  }

  getReviewRun(org: string, repo: string, pr: number): ReviewRun | undefined {
    return this.reviewRuns.get(this.prKey(org, repo, pr));
  }

  touchReviewRun(org: string, repo: string, pr: number, runId: string): ReviewRun | undefined {
    const key = this.prKey(org, repo, pr);
    const run = this.reviewRuns.get(key);
    // Only the holder may keep it alive. A run that has already lost the slot
    // must not be able to take it back by reporting in.
    if (!run || run.runId !== runId || !isActive(run.status)) return run;
    const next = { ...run, updatedAt: new Date().toISOString() };
    this.reviewRuns.set(key, next);
    return next;
  }

  beginPostingRun(org: string, repo: string, pr: number, runId: string): ReviewRun | undefined {
    const key = this.prKey(org, repo, pr);
    const run = this.reviewRuns.get(key);
    if (!run || run.runId !== runId || !isActive(run.status)) return run;
    const next = beginPosting(run);
    this.reviewRuns.set(key, next);
    return next;
  }

  finishReviewRun(
    org: string,
    repo: string,
    pr: number,
    runId: string,
    status: "completed" | "failed" | "cancelled",
    reason?: string,
  ): ReviewRun | undefined {
    const key = this.prKey(org, repo, pr);
    const run = this.reviewRuns.get(key);
    // A superseded run reporting completion must NOT overwrite the newer run
    // that took its slot, or the newer review's claim disappears and a third
    // push would see a free slot beside a review that is still running.
    if (!run || run.runId !== runId) return run;
    const next = finishRun(run, status, reason);
    this.reviewRuns.set(key, next);
    return next;
  }

  failReviewRunForHead(
    org: string,
    repo: string,
    pr: number,
    headSha: string,
    reason?: string,
  ): ReviewRun | undefined {
    const key = this.prKey(org, repo, pr);
    const run = this.reviewRuns.get(key);
    // Only if this commit still holds the slot. A newer review that superseded
    // this one owns a different commit, and releasing it would let a third push
    // start a second concurrent review of the same pull request.
    if (!run || run.headSha !== headSha || !isActive(run.status)) return run;
    const next = finishRun(run, "failed", reason);
    this.reviewRuns.set(key, next);
    return next;
  }

  /**
   * Hold the run table to a bounded size, dropping finished rows first.
   *
   * An active row is never dropped: it is the thing stopping a second review of
   * that pull request, and evicting one to save space would produce exactly the
   * duplicate this whole mechanism exists to prevent.
   */
  private trimReviewRuns(): void {
    if (this.reviewRuns.size <= MAX_REVIEW_RUNS) return;
    const finished = [...this.reviewRuns.entries()]
      .filter(([, r]) => !isActive(r.status))
      .sort((a, b) => a[1].updatedAt.localeCompare(b[1].updatedAt));
    for (const [key] of finished.slice(0, this.reviewRuns.size - MAX_REVIEW_RUNS)) {
      this.reviewRuns.delete(key);
    }
  }

  updateInstallationRepos(
    id: number,
    added: Array<{ id: number; fullName: string; private: boolean }>,
    removed: number[],
    at: string,
  ): Installation | undefined {
    const install = this.installations.get(id);
    if (!install) return undefined;
    if (isOlder(at, install.updatedAt)) return install; // stale delivery, see saveInstallation
    const gone = new Set(removed);
    const byId = new Map(install.repos.filter((r) => !gone.has(r.id)).map((r) => [r.id, r]));
    this.followRenames(install.repos, added);
    for (const r of added) byId.set(r.id, r);
    const next: Installation = { ...install, repos: [...byId.values()], updatedAt: at };
    this.installations.set(id, next);
    return next;
  }

  // ---------- BYOK / settings ----------

  getSettings(org: string): OrgSettings {
    let s = this.settings.get(org);
    if (!s) {
      s = defaultSettings();
      this.settings.set(org, s);
      return s;
    }
    // Fill in keys added since this org's settings were written. Snapshots
    // restored from Postgres predate every new field, and a missing toggle read
    // as `undefined` would silently mean "off" — turning verification off for
    // every existing org the moment it shipped. Patch in place so the object
    // identity (and updateSettings' mutation) still works.
    const defaults = defaultSettings() as unknown as Record<string, unknown>;
    const cur = s as unknown as Record<string, unknown>;
    for (const k of Object.keys(defaults)) if (cur[k] === undefined) cur[k] = defaults[k];
    // Air-gap is a property of the DEPLOYMENT, never of a workspace. It is
    // enforced by the gateway's EgressGuard and a Kubernetes NetworkPolicy, both
    // process-wide, and neither of them has ever read this field. Storing a
    // per-org copy meant the dashboard could show a security control as ON while
    // the process it describes was making outbound calls, which is the worst
    // possible thing for a page like that to be wrong about. Derived on read so
    // it always states what the deployment is actually doing.
    s.airgapped = process.env.CAVIX_AIRGAPPED === "true";
    return s;
  }
  updateSettings(org: string, patch: Partial<OrgSettings>): OrgSettings {
    const s = this.getSettings(org);
    if (patch.pathFilters) patch = { ...patch, pathFilters: { ...s.pathFilters, ...patch.pathFilters } };
    if (patch.preMergeChecks) patch = { ...patch, preMergeChecks: { ...s.preMergeChecks, ...patch.preMergeChecks } };
    if (patch.reviewSections) patch = { ...patch, reviewSections: { ...s.reviewSections, ...patch.reviewSections } };
    // Only allow known, safe fields to be patched (never the fingerprint directly).
    // `airgapped` is deliberately NOT patchable: see getSettings. A dashboard
    // that can set it can lie about it.
    // `reviewsPerPullRequest` is patchable HERE and refused at the API for a
    // free workspace. The tier check belongs at the edge, not in this list: the
    // store is also how a founder tool or a migration sets it, and a field that
    // silently drops on the way in is indistinguishable from one that saved.
    const allowed: (keyof OrgSettings)[] = ["llmProvider", "llmModel", "autoReview", "reviewDraftPRs", "tone", "failOn", "policyEnabled", "verifyFindings", "summaryInDescription", "requestChangesOnFail", "pathFilters", "preMergeChecks", "reviewSections", "reviewsPerPullRequest"];
    for (const k of allowed) {
      if (patch[k] !== undefined) (s as unknown as Record<string, unknown>)[k] = patch[k];
    }
    this.settings.set(org, s);
    return s;
  }
  setApiKey(org: string, rawKey: string): OrgSettings {
    const key = rawKey.trim();
    if (!key) throw new Error("api key is empty");
    this.apiKeys.set(org, encryptSecret(key));
    const s = this.getSettings(org);
    s.apiKeyFingerprint = fingerprint(key);
    s.apiKeySetAt = new Date().toISOString();
    return s;
  }
  getApiKey(org: string): string | null {
    const blob = this.apiKeys.get(org);
    return blob ? decryptSecret(blob) : null;
  }

  setGitLabToken(org: string, rawToken: string): void {
    const t = rawToken.trim();
    if (!t) throw new Error("gitlab token is empty");
    this.gitlabTokens.set(org, encryptSecret(t));
  }
  getGitLabToken(org: string): string | null {
    const blob = this.gitlabTokens.get(org);
    // Null when the blob will not decrypt, which in practice means
    // CAVIX_SECRET_KEY changed between deploys. Treated as "no credential" so
    // the owner is asked to re-paste it, exactly as for an OAuth token.
    return blob ? decryptSecret(blob) : null;
  }
  clearGitLabToken(org: string): void {
    this.gitlabTokens.delete(org);
  }

  setBitbucketToken(org: string, rawToken: string): void {
    const t = rawToken.trim();
    if (!t) throw new Error("bitbucket token is empty");
    this.bitbucketTokens.set(org, encryptSecret(t));
  }
  getBitbucketToken(org: string): string | null {
    const blob = this.bitbucketTokens.get(org);
    return blob ? decryptSecret(blob) : null;
  }
  clearBitbucketToken(org: string): void {
    this.bitbucketTokens.delete(org);
  }

  setPlatformToken(platform: TokenPlatform, org: string, rawToken: string): void {
    const t = rawToken.trim();
    if (!t) throw new Error(`${platform} token is empty`);
    if (platform === "gitlab") return void this.gitlabTokens.set(org, encryptSecret(t));
    if (platform === "bitbucket") return void this.bitbucketTokens.set(org, encryptSecret(t));
    this.platformTokens.set(`${platform}:${org}`, encryptSecret(t));
  }

  getPlatformToken(platform: TokenPlatform, org: string): string | null {
    if (platform === "gitlab") return this.getGitLabToken(org);
    if (platform === "bitbucket") return this.getBitbucketToken(org);
    const blob = this.platformTokens.get(`${platform}:${org}`);
    // Null when the blob will not decrypt, which in practice means
    // CAVIX_SECRET_KEY changed between deploys. Treated as "no credential" so
    // the owner is asked to re-paste it.
    return blob ? decryptSecret(blob) : null;
  }

  clearPlatformToken(platform: TokenPlatform, org: string): void {
    if (platform === "gitlab") return this.clearGitLabToken(org);
    if (platform === "bitbucket") return this.clearBitbucketToken(org);
    this.platformTokens.delete(`${platform}:${org}`);
  }

  // ---------- dashboard stats ----------

  stats(org: string): OrgStats {
    const reviews = this.reviews.filter((r) => r.org === org);
    const findings = reviews.flatMap((r) => r.findings);
    const bySeverity: Record<string, number> = {};
    let verified = 0, accepted = 0, rejected = 0;
    for (const f of findings) {
      bySeverity[f.severity] = (bySeverity[f.severity] ?? 0) + 1;
      if (f.verified) verified++;
      if (f.decision?.state === "accepted") accepted++;
      if (f.decision?.state === "rejected") rejected++;
    }
    const decided = accepted + rejected;
    // Reviewer-hours saved model: weight by severity (critical/high cost more to
    // find + fix by hand). Mirrors the analytics package's rollup.
    const weight: Record<string, number> = { critical: 0.75, high: 0.5, medium: 0.25, low: 0.1 };
    const hoursSaved = Math.round(findings.reduce((sum, f) => sum + (weight[f.severity] ?? 0.1), 0) * 10) / 10;

    // Reviews per day for the last 7 days (oldest → newest) for the sparkline.
    // The last bucket ends at `now` — see the note in platformStats().
    const now = Date.now();
    const reviewsLast7Days = Array.from({ length: 7 }, (_, i) => {
      const dayStart = now - (7 - i) * 86_400_000;
      const dayEnd = dayStart + 86_400_000;
      return reviews.filter((r) => {
        const t = Date.parse(r.createdAt);
        return t >= dayStart && t < dayEnd;
      }).length;
    });

    return {
      reviews: reviews.length,
      findings: findings.length,
      verified,
      accepted,
      rejected,
      actionRate: decided ? Math.round((accepted / decided) * 100) / 100 : 0,
      falsePositiveRate: decided ? Math.round((rejected / decided) * 100) / 100 : 0,
      reposConnected: this.listRepos(org).length,
      bySeverity,
      reviewsLast7Days,
      hoursSaved,
    };
  }

  // ---------- mute tracking + analytics ----------

  recordMute(e: Omit<MuteEvent, "at">): void {
    this.mutes.push({ ...e, at: new Date().toISOString() });
    if (this.mutes.length > MAX_MUTES) this.mutes.splice(0, this.mutes.length - MAX_MUTES);
  }

  listMutes(org: string, sinceMs?: number): MuteEvent[] {
    const cutoff = sinceMs ? Date.now() - sinceMs : 0;
    return this.mutes.filter((m) => m.org === org && (!sinceMs || Date.parse(m.at) >= cutoff));
  }

  orgGraph(org: string): StoredOrgGraph | null {
    return this.orgGraphs.get(org) ?? null;
  }

  saveOrgGraph(org: string, repo: string, graph: unknown): StoredOrgGraph {
    const prev = this.orgGraphs.get(org);
    // Only THIS repository's part is taken from what was sent. The orchestrator
    // sends the whole graph it loaded a minute ago with one repository redone,
    // so two reviews finishing together each erased the other's work.
    const next: StoredOrgGraph = {
      graph: prev?.graph && graph ? OrgGraph.fromJSON(prev.graph).withRepo(repo, OrgGraph.fromJSON(graph)).toJSON() : graph,
      indexedAt: { ...(prev?.indexedAt ?? {}), [repo]: new Date().toISOString() },
    };
    this.orgGraphs.set(org, next);
    return next;
  }

  ciHistory(org: string): StoredCiHistory {
    return this.ciRuns.get(org) ?? { runs: [], fetchedAt: {} };
  }

  saveCiHistory(org: string, repo: string, runs: unknown[]): StoredCiHistory {
    const prev = this.ciHistory(org);
    // Replace this repository's runs wholesale and leave every other
    // repository's alone. The orchestrator sends the merged list it built, so
    // appending here would double every run on the second refresh.
    const others = prev.runs.filter((r) => (r as { repo?: string }).repo !== repo);
    const mine = runs.slice(-MAX_CI_RUNS_PER_REPO);
    const next: StoredCiHistory = {
      runs: [...others, ...mine],
      fetchedAt: { ...prev.fetchedAt, [repo]: new Date().toISOString() },
    };
    this.ciRuns.set(org, next);
    return next;
  }

  analytics(org: string, days = 30): OrgAnalytics {
    const windowMs = days * 86_400_000;
    const cutoff = Date.now() - windowMs;
    const reviews = this.reviews.filter((r) => r.org === org && Date.parse(r.createdAt) >= cutoff);

    // ROI comes from the analytics package. One event per posted finding, keyed
    // by repo so "team" in its vocabulary is a repository here.
    const events: ReviewEvent[] = reviews.flatMap((r) =>
      r.findings.map((f) => ({
        team: r.repo,
        repo: r.repo,
        reviewId: r.id,
        findingId: f.id,
        // Narrowed, not asserted. `StoredFinding.severity` is a bare string (it
        // comes off the wire), and the ROI model looks its minutes up by
        // severity: one unrecognised value made `reviewerHoursSaved` NaN for the
        // whole workspace, which the Reports page would have rendered as "NaN
        // hours saved". Anything unknown counts as the least-claiming bucket.
        severity: toSeverity(f.severity),
        source: f.source,
        ...(f.agent ? { agent: f.agent } : {}),
        verified: f.verified === true,
        // The fix-PR agent is a Phase 4 package that does not run in this
        // deployment yet, so this is honestly false rather than optimistically
        // derived from something else.
        fixPrOpened: false,
        decision: (f.decision?.state ?? "none") as "accepted" | "rejected" | "none",
        at: r.createdAt,
      })),
    );

    const analyticsStore = new InMemoryAnalyticsStore();
    for (const e of events) analyticsStore.ingest(e);
    const rollup = computeOrgRollup(analyticsStore);

    // Daily buckets, oldest first, keyed on the UTC date so a chart's x-axis
    // labels and its data cannot disagree about which day a point belongs to.
    const byDay = new Map<string, DayPoint>();
    for (let i = days - 1; i >= 0; i--) {
      const d = new Date(Date.now() - i * 86_400_000).toISOString().slice(0, 10);
      byDay.set(d, { date: d, reviews: 0, findings: 0, verified: 0, accepted: 0, rejected: 0, costUsd: 0 });
    }
    for (const r of reviews) {
      const point = byDay.get(r.createdAt.slice(0, 10));
      if (!point) continue;
      point.reviews++;
      point.findings += r.findings.length;
      point.costUsd += r.costUsd ?? 0;
      for (const f of r.findings) {
        if (f.verified) point.verified++;
        if (f.decision?.state === "accepted") point.accepted++;
        if (f.decision?.state === "rejected") point.rejected++;
      }
    }
    const series = [...byDay.values()];

    const priced = reviews.filter((r) => typeof r.costUsd === "number");
    const totalCostUsd = priced.reduce((n, r) => n + (r.costUsd ?? 0), 0);
    const findings = reviews.flatMap((r) => r.findings);
    const verified = findings.filter((f) => f.verified).length;

    return {
      days: series,
      repos: rollup.teams
        .map((t) => {
          const forRepo = reviews.filter((r) => r.repo === t.team);
          return {
            repo: t.team,
            reviews: forRepo.length,
            findings: t.totalFindings,
            verified: t.defectsCaught,
            actionRate: t.actionRate,
            hoursSaved: t.reviewerHoursSaved,
            costUsd: round2(forRepo.reduce((n, r) => n + (r.costUsd ?? 0), 0)),
          };
        })
        .sort((a, b) => b.findings - a.findings),
      totalFindings: rollup.totalFindings,
      actionRate: rollup.actionRate,
      defectsCaught: rollup.defectsCaught,
      reviewerHoursSaved: rollup.reviewerHoursSaved,
      costPerReview: priced.length ? round4(totalCostUsd / priced.length) : 0,
      totalCostUsd: round4(totalCostUsd),
      verifiedShare: findings.length ? round2(verified / findings.length) : 0,
      muteEvents: this.listMutes(org, windowMs),
      actionRateTrend: halfOverHalfActionRate(series),
    };
  }

  // ---------- founder / platform admin ----------

  effectiveReviewsPerDay(org: string): number {
    const o = this.orgs.get(org);
    if (!o) return Number(process.env.CAVIX_PAID_REVIEWS_PER_DAY || "1000000");
    if (o.suspended) return 0;
    if (typeof o.reviewsPerDayOverride === "number") return o.reviewsPerDayOverride;
    const onTrial = !!o.trialEndsAt && Date.parse(o.trialEndsAt) > Date.now();
    const tier: OrgTier = onTrial ? "paid" : o.tier;
    return tier === "free"
      ? Number(process.env.CAVIX_FREE_REVIEWS_PER_DAY || "25")
      : Number(process.env.CAVIX_PAID_REVIEWS_PER_DAY || "1000000");
  }
  /**
   * The per-pull-request limit for this workspace.
   *
   * Free is a flat number with no override consulted at all, which is the tier
   * boundary the product sells. The dashboard refuses to save the field for a
   * free workspace, and this refuses to read it, so neither a stale value from
   * before a downgrade nor a request that got past the API can raise it.
   */
  effectiveReviewsPerPr(org: string): number {
    // Any repo/pr: the limit does not depend on which pull request it is, only
    // on the tier and the setting. The ledger is only consulted for `used`.
    return this.prBudget(org, "", 0).limit;
  }
  private mustOrg(org: string): Org {
    const o = this.orgs.get(org);
    if (!o) throw new Error(`no such org: ${org}`);
    return o;
  }
  setTier(org: string, tier: OrgTier): Org {
    const o = this.mustOrg(org);
    o.tier = tier;
    return o;
  }
  startTrial(org: string, days: number): Org {
    const o = this.mustOrg(org);
    o.trialEndsAt = new Date(Date.now() + days * 86_400_000).toISOString();
    return o;
  }
  endTrial(org: string): Org {
    const o = this.mustOrg(org);
    delete o.trialEndsAt;
    return o;
  }
  setReviewLimitOverride(org: string, reviewsPerDay: number | null): Org {
    const o = this.mustOrg(org);
    if (reviewsPerDay === null) delete o.reviewsPerDayOverride;
    else o.reviewsPerDayOverride = reviewsPerDay;
    return o;
  }
  setSuspended(org: string, suspended: boolean): Org {
    const o = this.mustOrg(org);
    o.suspended = suspended;
    return o;
  }
  listOrgsAdmin(): OrgAdminView[] {
    const now = Date.now();
    return [...this.orgs.values()].map((o) => {
      const reviews = this.reviews.filter((r) => r.org === o.name);
      const limit = this.effectiveReviewsPerDay(o.name);
      const reviewsToday = this.reviewCountSince(o.name, 86_400_000);
      const trialEnds = o.trialEndsAt ? Date.parse(o.trialEndsAt) : undefined;
      return {
        ...o,
        members: this.listTeam(o.name).length,
        repos: this.listRepos(o.name).length,
        reviews: reviews.length,
        effectiveReviewsPerDay: limit,
        trialActive: trialEnds !== undefined && trialEnds > now,
        trialDaysLeft: trialEnds === undefined ? undefined : Math.ceil((trialEnds - now) / 86_400_000),
        reviewsToday,
        usagePct: limit > 0 ? Math.min(100, Math.round((reviewsToday / limit) * 100)) : 0,
        // reviews are newest-first, so the head is the most recent activity.
        lastActivityAt: reviews[0]?.createdAt,
        apiKeySet: this.apiKeys.has(o.name),
        verifyFindings: this.getSettings(o.name).verifyFindings,
      };
    });
  }

  platformStats(): PlatformStats {
    const now = Date.now();
    const day = 86_400_000;
    const since = (ms: number, iso?: string) => !!iso && now - Date.parse(iso) <= ms;
    const users = [...this.users.values()];
    const orgs = [...this.orgs.values()];
    const repos = [...this.repos.values()];

    const activeOrgs = new Set(
      this.reviews.filter((r) => now - Date.parse(r.createdAt) <= 7 * day).map((r) => r.org),
    );
    const trialEnd = (o: Org) => (o.trialEndsAt ? Date.parse(o.trialEndsAt) : undefined);

    const findings = this.reviews.flatMap((r) => r.findings);
    const bySeverity: Record<string, number> = {};
    let verified = 0, accepted = 0, rejected = 0;
    for (const f of findings) {
      bySeverity[f.severity] = (bySeverity[f.severity] ?? 0) + 1;
      if (f.verified) verified++;
      if (f.decision?.state === "accepted") accepted++;
      if (f.decision?.state === "rejected") rejected++;
    }

    // Estimated only — Cavix does not charge here. Seats are members, priced at
    // the Team BYOK rate unless the deployment overrides it.
    const pricePerSeat = Number(process.env.CAVIX_PRICE_PER_SEAT || "12");
    const seatsIn = (pick: (o: Org) => boolean) =>
      orgs.filter(pick).reduce((sum, o) => sum + this.listTeam(o.name).length, 0);
    const onTrial = (o: Org) => (trialEnd(o) ?? 0) > now;
    const paidSeats = seatsIn((o) => o.tier === "paid" && !o.suspended && !onTrial(o));
    // Suspended orgs are excluded here for the same reason as paidSeats: they
    // are not running reviews, so counting them as pipeline overstates it.
    const trialSeats = seatsIn((o) => onTrial(o) && !o.suspended);

    return {
      generatedAt: new Date().toISOString(),
      users: {
        total: users.length,
        new7d: users.filter((u) => since(7 * day, u.createdAt)).length,
        new30d: users.filter((u) => since(30 * day, u.createdAt)).length,
        withGithub: users.filter((u) => !!u.githubLogin).length,
      },
      orgs: {
        total: orgs.length,
        free: orgs.filter((o) => o.tier === "free").length,
        paid: orgs.filter((o) => o.tier === "paid").length,
        trialActive: orgs.filter(onTrial).length,
        trialExpiring7d: orgs.filter((o) => {
          const t = trialEnd(o);
          return t !== undefined && t > now && t - now <= 7 * day;
        }).length,
        trialExpired: orgs.filter((o) => {
          const t = trialEnd(o);
          return t !== undefined && t <= now;
        }).length,
        suspended: orgs.filter((o) => o.suspended === true).length,
        new7d: orgs.filter((o) => since(7 * day, o.createdAt)).length,
        activeLast7d: activeOrgs.size,
        withApiKey: orgs.filter((o) => this.apiKeys.has(o.name)).length,
      },
      repos: {
        total: repos.length,
        enabled: repos.filter((r) => r.enabled !== false).length,
        public: repos.filter((r) => r.visibility === "public").length,
        private: repos.filter((r) => r.visibility === "private").length,
      },
      reviews: {
        total: this.reviews.length,
        last24h: this.reviews.filter((r) => now - Date.parse(r.createdAt) <= day).length,
        last7d: this.reviews.filter((r) => now - Date.parse(r.createdAt) <= 7 * day).length,
        // Buckets END at `now`, so the last one is the trailing 24h. Anchoring
        // them to start at `now` instead puts today's reviews in yesterday's bar
        // and leaves the final bar permanently empty.
        perDay14: Array.from({ length: 14 }, (_, i) => {
          const start = now - (14 - i) * day;
          return this.reviews.filter((r) => {
            const t = Date.parse(r.createdAt);
            return t >= start && t < start + day;
          }).length;
        }),
      },
      findings: { total: findings.length, verified, accepted, rejected, bySeverity },
      revenue: {
        pricePerSeat,
        paidSeats,
        estimatedMrr: paidSeats * pricePerSeat,
        trialSeats,
        pipelineMrr: trialSeats * pricePerSeat,
      },
    };
  }

  // ---------- persistence (snapshot / restore whole state) ----------

  /** Serialize the entire store to a plain object (safe to JSON.stringify → Postgres). */
  snapshot(): StoreSnapshot {
    return {
      v: 1,
      orgs: [...this.orgs.values()],
      repos: [...this.repos.values()],
      reviews: this.reviews,       // findings are inline here
      feed: this.feed,
      users: [...this.users.values()],
      settings: [...this.settings.entries()],
      apiKeys: [...this.apiKeys.entries()],
      oauthTokens: [...this.oauthTokens.entries()],
      gitlabTokens: [...this.gitlabTokens.entries()],
      bitbucketTokens: [...this.bitbucketTokens.entries()],
      platformTokens: [...this.platformTokens.entries()],
      mutes: this.mutes,
      orgGraphs: [...this.orgGraphs.entries()],
      ciRuns: [...this.ciRuns.entries()],
      prLedgers: [...this.prLedgers.entries()],
      installations: [...this.installations.values()],
      invites: [...this.invites.values()],
    };
  }

  /** Replace all state from a snapshot (rebuilds derived indexes + shared refs). */
  restore(s: StoreSnapshot): void {
    this.orgs = new Map((s.orgs ?? []).map((o) => [o.name, o]));
    this.repos = new Map((s.repos ?? []).map((r) => [repoKey(r.org, r.name), r]));
    this.reviews = s.reviews ?? [];
    // Rebuild the findings index from the reviews so both point at the SAME object
    // (decisions mutate the shared finding and must show in listReviews).
    this.findings = new Map();
    for (const rev of this.reviews) for (const f of rev.findings) this.findings.set(f.id, f);
    this.feed = s.feed ?? [];
    this.users = new Map((s.users ?? []).map((u) => [u.id, u]));
    this.usersByEmail = new Map((s.users ?? []).map((u) => [u.email, u]));
    this.settings = new Map(s.settings ?? []);
    this.apiKeys = new Map(s.apiKeys ?? []);
    this.oauthTokens = new Map(s.oauthTokens ?? []);
    this.gitlabTokens = new Map(s.gitlabTokens ?? []);
    this.bitbucketTokens = new Map(s.bitbucketTokens ?? []);
    this.platformTokens = new Map(s.platformTokens ?? []);
    // Both default to empty rather than being left alone, so a restore replaces
    // every field. Skipping them left the previous process's mutes and graph
    // sitting in memory beside freshly loaded orgs they no longer belonged to.
    this.mutes = s.mutes ?? [];
    this.orgGraphs = new Map(s.orgGraphs ?? []);
    this.ciRuns = new Map(s.ciRuns ?? []);
    // Re-narrowed on the way back in. What is in the row was narrowed when it
    // was written, but a row can also have been written by an older build, and
    // an entry with a missing state would read as open-with-no-digest and carry
    // a finding forever on a pull request that fixed it months ago.
    this.prLedgers = new Map((s.prLedgers ?? []).map(([k, v]) => [k, coerceLedger(v)]));
    this.installations = new Map((s.installations ?? []).map((i) => [i.id, i]));
    this.invites = new Map((s.invites ?? []).map((i) => [i.code, i]));
    // Derived from the decisions that were just replaced, so anything cached
    // from the previous state now describes a workspace that is no longer here.
    this.calibrations.clear();
  }

  /** True when the store has no data yet (used to decide whether to seed). */
  isEmpty(): boolean {
    return this.orgs.size === 0 && this.users.size === 0;
  }
}

function toPublic(u: User): PublicUser {
  return { id: u.id, email: u.email, name: u.name, org: u.org, role: u.role, createdAt: u.createdAt, provider: u.provider, githubLogin: u.githubLogin };
}

/**
 * A new id. 64 random bits: these used to be 32, and at a hundred thousand
 * findings two of them sharing an id is more likely than not, which files one
 * customer's accept under another customer's finding.
 */
function id8(prefix: string): string {
  return `${prefix}_${randomBytes(8).toString("hex")}`;
}

/** Joined on a character neither half can contain. See prKey. */
function repoKey(org: string, name: string): string {
  return `${org}\u001f${name}`;
}

function isNoreply(email: string): boolean {
  return email.endsWith("@users.noreply.github.com");
}

/** Compared as instants: "…:05Z" and "…:05.120Z" do not sort as text. */
function isOlder(a: string, b: string): boolean {
  const x = Date.parse(a);
  const y = Date.parse(b);
  return Number.isNaN(x) || Number.isNaN(y) ? a < b : Math.floor(x / 1000) < Math.floor(y / 1000);
}

/** A severity the ROI model knows how to price, or the quietest one. */
function toSeverity(s: string): Severity {
  return s === "critical" || s === "high" || s === "medium" || s === "low" || s === "info" ? s : "info";
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

/**
 * Action rate over the first half of the window against the second, in
 * percentage points.
 *
 * A single action rate says how a team feels about Cavix; the DIRECTION says
 * whether they are on their way out. The roadmap is explicit that a falling
 * action rate is the earliest churn signal there is, so the number that matters
 * is the change, not the level.
 *
 * Returns 0 when either half decided nothing: a team that made no decisions is
 * not trending anywhere, and reporting a swing from an empty denominator would
 * fire the alarm on a quiet fortnight.
 */
function halfOverHalfActionRate(days: DayPoint[]): number {
  const mid = Math.floor(days.length / 2);
  const rate = (slice: DayPoint[]): number | null => {
    const accepted = slice.reduce((n, d) => n + d.accepted, 0);
    const decided = accepted + slice.reduce((n, d) => n + d.rejected, 0);
    return decided === 0 ? null : accepted / decided;
  };
  const before = rate(days.slice(0, mid));
  const after = rate(days.slice(mid));
  if (before === null || after === null) return 0;
  return Math.round((after - before) * 1000) / 10;
}
