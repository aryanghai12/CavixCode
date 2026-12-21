import http from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import type { Finding } from "@cavix/core";
import type { DecisionState, PublicUser, Role, Store } from "./store.ts";
import {
  clearCookie,
  constantTimeEqual,
  cookieSecureAttr,
  fingerprint,
  isPlatformAdmin,
  isReservedAdminEmail,
  SESSION_TTL_MS,
  parseCookies,
  sessionCookie,
  sessionFromRequest,
  signSession,
  type SessionPayload,
} from "./auth.ts";
import type { OrgTier } from "./store.ts";
import { coerceSettingsPatch, INVITED_ROLE, isTokenPlatform, isValidOrgName, ROLES } from "./store.ts";
import * as gh from "./github.ts";
import { compileEnglishRule } from "@cavix/policy";
import { clampLimit, exhaustedMessage } from "@cavix/review-session";
import { Registry } from "@cavix/metrics";
import { explainAttestation, verdictOf, type PurgeCheck, type RetentionAttestation } from "@cavix/zero-retention";
import {
  listAnthropicModels,
  listGoogleModels,
  listOpenAICompatibleModels,
  type ModelInfo,
} from "@cavix/gateway";

/**
 * Ask a provider which models the given key may actually call.
 *
 * Cached briefly: the AI & BYOK page re-renders on every provider switch, and a
 * provider listing endpoint is slower than the rest of the dashboard.
 */
const modelCache = new Map<string, { at: number; models: ModelInfo[] }>();
const MODEL_CACHE_MS = 5 * 60_000;

async function listModelsForProvider(provider: string, apiKey: string): Promise<ModelInfo[]> {
  // Key on a fingerprint, never the raw key.
  const cacheKey = `${provider}:${fingerprint(apiKey)}`;
  const hit = modelCache.get(cacheKey);
  if (hit && Date.now() - hit.at < MODEL_CACHE_MS) return hit.models;

  // Base URLs are overridable so a corporate proxy or an Anthropic-compatible
  // gateway can be pointed at without a code change.
  let models: ModelInfo[];
  switch (provider) {
    case "anthropic":
      models = await listAnthropicModels(apiKey, { baseUrl: process.env.CAVIX_ANTHROPIC_BASE_URL || undefined });
      break;
    case "google":
      models = await listGoogleModels(apiKey, { baseUrl: process.env.CAVIX_GOOGLE_BASE_URL || undefined });
      break;
    case "openai":
      models = await listOpenAICompatibleModels(apiKey, { baseUrl: process.env.CAVIX_OPENAI_BASE_URL || undefined });
      break;
    case "selfhosted": {
      const baseUrl = process.env.CAVIX_SELFHOSTED_URL;
      if (!baseUrl) throw new Error("self-hosted endpoint not configured (set CAVIX_SELFHOSTED_URL)");
      models = await listOpenAICompatibleModels(apiKey, { baseUrl });
      break;
    }
    default:
      throw new Error(`unknown provider "${provider}"`);
  }
  modelCache.set(cacheKey, { at: Date.now(), models });
  return models;
}

// A dependency-free HTTP API + static site server for the Cavix control plane.
// node:http (no framework) keeps it buildable in air-gapped / minimal images.
// It serves:
//   • the marketing + login + dashboard site from ./public (static SPA)
//   • the JSON API under /api/*  (onboarding, reviews, decisions, auth, settings, stats)
// The same routes are what a managed Next.js/NestJS deployment would expose.

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public");

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".png": "image/png",
  ".woff2": "font/woff2",
};

/**
 * This service's own metrics, which are NOT the orchestrator's.
 *
 * Both are needed and they answer different questions. The orchestrator's say
 * whether reviews are being produced; these say whether they are landing. A
 * control-plane rejecting every record looks perfectly healthy from the
 * orchestrator, which logs a warning and carries on BY DESIGN, so a review that
 * never reaches a customer's dashboard is invisible without this.
 *
 * Module-level, because a Prometheus scrape has no way to name a server instance
 * and this process only ever runs one.
 */
const metricsRegistry = new Registry();
const apiRequests = metricsRegistry.counter(
  "cavix_api_requests_total",
  "Control-plane API responses by class (ok, client_error, server_error).",
);
const reviewsRecorded = metricsRegistry.counter(
  "cavix_reviews_recorded_total",
  "Reviews accepted onto the dashboard by outcome (stored, rejected). A steady rejected line means reviews are being produced and lost.",
);
metricsRegistry.gauge("cavix_build_info", "Always 1. The version is the label.").set(1, {
  version: process.env.CAVIX_VERSION || "dev",
});

/**
 * Count a response. Status class only: a per-route label would be a per-path
 * time series, and several of these paths carry a workspace name.
 */
function recordApi(status: number): void {
  try {
    apiRequests.inc({ class: status >= 500 ? "server_error" : status >= 400 ? "client_error" : "ok" });
  } catch {
    /* a metric never costs a request */
  }
}

/**
 * Structured log, in the same shape `main.ts` writes.
 *
 * Deliberately sparse: this file is a request router and most of what happens in
 * it is already visible in the response. It is here for the events that are
 * INVISIBLE to the person they affect, of which sign-in identity is the one that
 * has actually cost somebody an afternoon.
 */
function log(level: string, msg: string, meta?: Record<string, unknown>): void {
  console.log(JSON.stringify({ level, service: "control-plane", msg, ...meta }));
}

export interface ControlPlaneOptions {
  /**
   * Answer "is this process allowed to accept writes yet", asked per request.
   *
   * It is a function rather than a flag because the answer CHANGES while the
   * server is already listening: `main.ts` starts the site immediately when
   * Postgres is asleep, so the marketing pages and the docs are served rather
   * than the deploy failing its health check, and recovery runs behind it. Until
   * that recovery finishes, the store in memory is not the durable record and is
   * about to be replaced by whatever the database holds, so anything written now
   * is discarded a few seconds later. Returning true here is what stops a
   * sign-up, a connected repository or a pasted API key from being accepted into
   * a store that is on its way to being overwritten.
   */
  readOnly?: () => boolean;
}

/** Everything a request handler needs besides the store. One per server. */
interface Context extends ControlPlaneOptions {
  logins: Throttle;
  signups: Throttle;
}

/**
 * Counts attempts per key over a rolling window.
 *
 * In memory, because there is one process and the point is to make guessing a
 * password slow rather than to keep a ledger. The table is bounded: a flood of
 * distinct keys evicts the oldest instead of growing.
 */
class Throttle {
  private readonly hits = new Map<string, number[]>();
  private readonly limit: number;
  private readonly windowMs: number;
  constructor(limit: number, windowMs: number) {
    this.limit = limit;
    this.windowMs = windowMs;
  }
  private recent(key: string): number[] {
    const cutoff = Date.now() - this.windowMs;
    return (this.hits.get(key) ?? []).filter((t) => t > cutoff);
  }
  blocked(key: string): boolean {
    return this.recent(key).length >= this.limit;
  }
  hit(key: string): void {
    const next = [...this.recent(key), Date.now()];
    this.hits.delete(key);
    this.hits.set(key, next);
    if (this.hits.size > 10_000) this.hits.delete(this.hits.keys().next().value!);
  }
  clear(key: string): void {
    this.hits.delete(key);
  }
}

/**
 * Who is knocking, for throttling only.
 *
 * The LAST entry of X-Forwarded-For is the one our own proxy wrote. Every entry
 * before it arrived with the request and says whatever the sender likes.
 */
function clientAddress(req: http.IncomingMessage): string {
  const forwarded = String(req.headers["x-forwarded-for"] ?? "").split(",").pop()?.trim();
  return forwarded || req.socket.remoteAddress || "unknown";
}

/**
 * On every response.
 *
 * Scripts only from this site and none inline: the pages here render text other
 * people wrote (pull request titles, finding titles, workspace names), and this
 * is what stands behind the escaping if one place ever forgets. Nothing may frame
 * the dashboard either, because its buttons switch repositories and roles.
 */
function securityHeaders(res: http.ServerResponse): void {
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader("x-frame-options", "DENY");
  res.setHeader("referrer-policy", "strict-origin-when-cross-origin");
  res.setHeader(
    "content-security-policy",
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; " +
      "font-src 'self' https://fonts.gstatic.com; img-src 'self' data: https:; connect-src 'self'; " +
      "object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  );
  if (cookieSecureAttr()) res.setHeader("strict-transport-security", "max-age=31536000");
}

export function createControlPlane(store: Store, options: ControlPlaneOptions = {}): http.Server {
  const ctx: Context = {
    ...options,
    logins: new Throttle(10, 15 * 60_000),
    signups: new Throttle(30, 60 * 60_000),
  };
  return http.createServer(async (req, res) => {
    try {
      securityHeaders(res);
      await route(store, req, res, ctx);
    } catch (err) {
      // A body the client got wrong is the client's error, not ours: a 500
      // for malformed JSON sends the caller retrying something that will
      // never succeed, and counts as a server fault in the metrics.
      const status = err instanceof BodyError ? err.status : err instanceof URIError ? 400 : 500;
      if (res.headersSent) return void res.end();
      // The rest of an oversized body is still arriving. Nothing will read it.
      if (status === 413) res.setHeader("connection", "close");
      sendJson(res, status, { error: (err as Error).message });
    }
  });
}

/** Reads pass through; anything that could change the store does not. */
const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * The GETs that write.
 *
 * Method is nearly enough to tell a read from a write here, but not quite, and
 * the exceptions split into two kinds that need different answers.
 *
 * NAVIGATIONS are the OAuth flow: four steps a BROWSER walks through, each of
 * which touches the store (the state records that make the handshake
 * replay-proof, then the token itself). A browser at the end of a redirect chain
 * cannot do anything with a page of JSON, so these redirect to a page that can
 * explain itself.
 *
 * READS THAT REFRESH are the dashboard's GitHub panels. They look like pure
 * reads and are fetched as JSON, but every one of them goes through
 * `liveGitHubToken`, which renews an expired token and writes the new one back.
 * That is the most expensive write on this list to lose: GitHub ROTATES the
 * refresh token when it is used, so a refresh completed during recovery leaves
 * the snapshot's copy already spent. Restoring that snapshot hands the user a
 * refresh token GitHub will never honour again, and their only way out is to
 * reconnect from scratch — a permanent break caused by loading a page.
 */
const MUTATING_GET_NAVIGATIONS: Record<string, string> = {
  "/api/auth/github/start": "/login?error=recovering",
  "/api/auth/github/callback": "/login?error=recovering",
  "/api/github/connect": "/app/repositories?error=recovering",
  "/api/github/setup": "/app/repositories?error=recovering",
};

const MUTATING_GET_APIS = new Set([
  "/api/github/status",
  "/api/github/installations",
  "/api/github/orgs",
  "/api/github/repos",
]);

async function route(
  store: Store,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  options: Context,
): Promise<void> {
  // A request line like "//x" or "http://[" is not a URL on this site, and it is
  // not a server fault either.
  const url = URL.parse(req.url ?? "/", "http://localhost");
  if (!url) return void sendJson(res, 400, { error: "bad request" });
  const p = url.pathname;
  const m = req.method ?? "GET";

  if (m === "GET" && p === "/healthz") return void sendJson(res, 200, { status: "ok" });

  // Mutations are refused while the durable store is still being recovered.
  //
  // 503 and Retry-After, not 500: this is a temporary, self-clearing condition,
  // and the orchestrator posting a finished review is the caller that most needs
  // to know the difference. A 503 is retried and the review survives; a silent
  // 200 into a store that is seconds away from being replaced loses it.
  //
  // /healthz is answered above so the host does not kill a service that is
  // recovering exactly as designed, and reads are served so the site stays up
  // and legible rather than going dark.
  if (options.readOnly?.()) {
    const redirect = m === "GET" ? MUTATING_GET_NAVIGATIONS[p] : undefined;
    if (redirect) {
      res.writeHead(302, { location: redirect, "retry-after": "15" });
      return void res.end();
    }
    if (!READ_METHODS.has(m) || (m === "GET" && MUTATING_GET_APIS.has(p))) {
      res.setHeader("retry-after", "15");
      return void sendJson(res, 503, {
        error: "the workspace is still being recovered from the database; changes are not being accepted yet",
        retryAfterSeconds: 15,
      });
    }
  }

  // Stage 13's observability half, for the other service.
  //
  // The control-plane's numbers are DIFFERENT from the orchestrator's and both
  // are needed: this is the process that answers "did the review reach the
  // dashboard", and a dashboard silently rejecting every record looks perfectly
  // healthy from the orchestrator, which logs a warning and carries on by
  // design. Same rule as the orchestrator's: no org, no repo, no path.
  if (m === "GET" && p === "/metrics") {
    if (process.env.CAVIX_METRICS === "off") return void sendJson(res, 404, { error: "metrics are disabled" });
    res.writeHead(200, { "content-type": "text/plain; version=0.0.4; charset=utf-8" });
    return void res.end(metricsRegistry.render());
  }

  // ---------- API ----------
  if (p.startsWith("/api/")) return void (await apiRoute(store, req, res, url, p, m, options));

  // ---------- static site ----------
  if (m === "GET" || m === "HEAD") return void (await serveStatic(res, p));

  sendJson(res, 404, { error: `no route for ${m} ${p}` });
}

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------

async function apiRoute(
  store: Store,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  p: string,
  m: string,
  ctx: Context,
): Promise<void> {
  // ----- auth -----
  if (m === "POST" && p === "/api/auth/signup") {
    const body = await readJson(req);
    const email = String(body.email ?? "").trim();
    const password = String(body.password ?? "");
    const code = String(body.invite ?? "").trim();
    const invite = code ? store.getInvite(code) : undefined;
    if (code && !invite) {
      return void sendJson(res, 400, { error: "This invite link has expired. Ask whoever sent it for a new one." });
    }
    const org = invite ? invite.org : String(body.org ?? "").trim();
    if (!email || !password || !org) return void sendJson(res, 400, { error: "email, password and organization are required" });
    if (!/^[^\s@]+@[^\s@]+$/.test(email) || email.length > 254) return void sendJson(res, 400, { error: "that does not look like an email address" });
    if (password.length < 8) return void sendJson(res, 400, { error: "password must be at least 8 characters" });
    if (password.length > 1000) return void sendJson(res, 400, { error: "password is too long" });
    if (!isValidOrgName(org)) {
      return void sendJson(res, 400, { error: "organization names use letters, numbers, spaces, dots and dashes, up to 64 characters" });
    }
    const from = clientAddress(req);
    if (ctx.signups.blocked(from)) return void sendTooMany(res, "Too many sign-ups from here. Try again in an hour.");
    ctx.signups.hit(from);
    // Nothing here proves an email belongs to whoever typed it, and this one runs
    // the platform. GitHub does prove it, so where GitHub is available that is
    // the only way in for an address named in CAVIX_ADMIN_EMAILS.
    if (gh.githubConfigured() && isReservedAdminEmail(email)) {
      return void sendJson(res, 403, { error: "Sign in with GitHub to use this address." });
    }
    // A workspace somebody is already in is joined by invitation. Its name is
    // not a password: anybody can guess it.
    if (!invite && store.getUserByEmail(email) === undefined) {
      const wanted = org.toLowerCase();
      const taken = store.listOrgs().find((o) => o.name.toLowerCase() === wanted);
      if (taken && (taken.name !== org || store.listTeam(taken.name).length > 0)) {
        return void sendJson(res, 409, {
          error: `A workspace called "${org}" already exists. Ask its owner for an invite link, or choose another name.`,
        });
      }
    }
    try {
      const user = store.createUser({
        email,
        password,
        org,
        name: String(body.name ?? "").slice(0, 100),
        ...(invite && store.listTeam(org).length > 0 ? { role: INVITED_ROLE } : {}),
      });
      const token = signSession(sessionClaims(user));
      res.setHeader("Set-Cookie", sessionCookie(token));
      return void sendJson(res, 201, { user });
    } catch (err) {
      return void sendJson(res, 409, { error: (err as Error).message });
    }
  }

  if (m === "POST" && p === "/api/auth/login") {
    const body = await readJson(req);
    // Per address AND account, so guessing is slowed without letting a stranger
    // lock somebody else out of their own account from across the internet.
    const attempt = `${clientAddress(req)}|${String(body.email ?? "").trim().toLowerCase()}`;
    if (ctx.logins.blocked(attempt)) return void sendTooMany(res, "Too many attempts. Try again in fifteen minutes.");
    let user = store.verifyLogin(String(body.email ?? ""), String(body.password ?? "").slice(0, 1000));
    if (!user) {
      ctx.logins.hit(attempt);
      return void sendJson(res, 401, { error: "Invalid email or password. If you joined with GitHub, use Continue with GitHub." });
    }
    ctx.logins.clear(attempt);
    if (body.invite) {
      try {
        user = store.acceptInvite(user.id, String(body.invite));
      } catch (err) {
        return void sendJson(res, 409, { error: sentence((err as Error).message) });
      }
    }
    const token = signSession(sessionClaims(user));
    res.setHeader("Set-Cookie", sessionCookie(token));
    return void sendJson(res, 200, { user });
  }

  // What an invite link is for, so the sign-up page can say it. Naming the
  // workspace to somebody holding its invite tells them nothing they were not sent.
  let inv = /^\/api\/invites\/([^/]+)$/.exec(p);
  if (m === "GET" && inv) {
    const invite = store.getInvite(decodeURIComponent(inv[1]));
    if (!invite) return void sendJson(res, 404, { error: "This invite link has expired. Ask whoever sent it for a new one." });
    return void sendJson(res, 200, { org: invite.org, expiresAt: invite.expiresAt });
  }

  if (m === "POST" && p === "/api/auth/logout") {
    res.setHeader("Set-Cookie", clearCookie());
    return void sendJson(res, 200, { ok: true });
  }

  // ----- Sign in with GitHub (OAuth) -----
  if (m === "GET" && p === "/api/auth/github/start") {
    // Not configured and not in demo mode → tell the user how to enable it, don't fake it.
    if (!gh.githubConfigured() && !gh.demoEnabled()) {
      res.writeHead(302, { location: "/login?error=github_unconfigured" });
      return void res.end();
    }
    const state = gh.newState();
    const redirectUri = `${baseUrl(req)}/api/auth/github/callback`;
    const { verifier, challenge } = gh.pkce();
    const invite = url.searchParams.get("invite") ?? "";
    const next = safeNext(url.searchParams.get("next"));
    store.putOAuthState({
      state,
      uid: null,
      kind: "signin",
      codeVerifier: verifier,
      ...(invite ? { invite } : {}),
      ...(next ? { next } : {}),
      createdAt: Date.now(),
    });
    res.setHeader("Set-Cookie", `gh_state=${state}; HttpOnly; SameSite=Lax; Path=/; Max-Age=600${cookieSecureAttr()}`);
    const dest = gh.githubConfigured()
      ? gh.authorizeUrl(state, redirectUri, challenge)
      : `/api/auth/github/callback?demo=1&state=${state}`;
    res.writeHead(302, { location: dest });
    return void res.end();
  }

  // ----- Connect repositories: the INSTALL flow -----
  //
  // The one entry point for connecting repositories, and it is deliberately not
  // the authorize URL. Authorization grants access to the signed-in PERSON;
  // installation grants access to REPOSITORIES, and only the installation screen
  // has an account chooser and a "All repositories / Only select repositories"
  // picker on it. Sending somebody to authorize and calling it "connect GitHub"
  // is what made the whole thing look silently broken: they had already granted
  // it, so GitHub honoured the grant and bounced them straight back with nothing
  // to choose.
  if (m === "GET" && p === "/api/github/connect") {
    if (!gh.githubConfigured()) {
      res.writeHead(302, { location: "/app/repositories?error=github_unconfigured" });
      return void res.end();
    }
    const s = viewer(store, req);
    const state = gh.newState();
    const target = url.searchParams.get("target") ?? "";
    const targetId = Number(url.searchParams.get("target_id") ?? 0);
    const targetType = url.searchParams.get("target_type") === "User" ? "User" : "Organization";
    store.putOAuthState({
      state,
      // Signing in first is not required. Somebody can arrive from a marketing
      // page, install, and have the account created on the way back.
      uid: s?.uid ?? null,
      kind: "install",
      ...(target ? { target } : {}),
      ...(safeNext(url.searchParams.get("next")) ? { next: safeNext(url.searchParams.get("next"))! } : {}),
      createdAt: Date.now(),
    });
    res.setHeader("Set-Cookie", `gh_state=${state}; HttpOnly; SameSite=Lax; Path=/; Max-Age=600${cookieSecureAttr()}`);
    res.writeHead(302, {
      location: gh.installUrl({
        state,
        ...(targetId > 0 ? { targetId, targetType } : {}),
      }),
    });
    return void res.end();
  }

  // ----- Where GitHub returns after an install -----
  //
  // Serves both shapes: with "Request user authorization (OAuth) during
  // installation" switched on GitHub sends a `code` here and one screen produces
  // both grants; with it off it sends only `installation_id` to the Setup URL.
  // Nothing landed here before, so the single highest-signal moment in the whole
  // onboarding, the instant somebody actually granted repository access, was
  // dropped on the floor.
  if (m === "GET" && p === "/api/github/setup") {
    const cookies = parseCookies(req.headers.cookie);
    const state = url.searchParams.get("state") ?? "";
    // Somebody changed the selection on GitHub's own settings page, which is
    // where "Change repositories" sends them. GitHub brings them back here with
    // no state, because Cavix did not start the trip. Nothing on the address is
    // used: their own GitHub credential is asked what it can see now.
    if (!state) {
      const s = viewer(store, req);
      if (!s) {
        res.writeHead(302, { location: `/login?next=${encodeURIComponent("/app/repositories")}` });
        return void res.end();
      }
      try {
        const token = await liveGitHubToken(store, s.uid);
        if (token) {
          const installs = await gh.getInstallations(token);
          await reconcileInstallations(store, store.getUser(s.uid)!, installs, await loadRepoLists(token, installs));
        }
      } catch (err) {
        // The Repositories page asks again and says what is wrong.
        log("warn", "could not refresh installations after a change on GitHub", { err: (err as Error).message });
      }
      res.writeHead(302, { location: "/app/repositories?connected=" });
      return void res.end();
    }
    const rec = store.takeOAuthState(state);
    // Both must agree. The cookie alone can be replayed from a captured URL; the
    // server record alone cannot prove the browser that finished is the browser
    // that started.
    if (!rec || !constantTimeEqual(state, cookies.gh_state ?? "")) {
      res.writeHead(302, { location: "/app/repositories?error=github_state", "set-cookie": clearStateCookie() });
      return void res.end();
    }

    const code = url.searchParams.get("code");
    const setupAction = url.searchParams.get("setup_action") ?? "";
    const claimedInstall = Number(url.searchParams.get("installation_id") ?? 0);

    try {
      let uid = rec.uid;
      let tokens: gh.GitHubTokens | null = null;

      if (code && gh.githubConfigured()) {
        tokens = await gh.exchangeCode(code, `${baseUrl(req)}/api/github/setup`, rec.codeVerifier);
        uid = (await gitHubAccount(store, tokens)).id;
      }

      if (!uid) {
        // Installed while signed out and the App does not request authorization
        // during install. There is nothing to attach the installation to yet, so
        // send them to sign in and pick it up on the other side.
        res.writeHead(302, {
          location: `/login?next=${encodeURIComponent("/app/repositories")}`,
          "set-cookie": clearStateCookie(),
        });
        return void res.end();
      }

      const user = store.getUser(uid);
      if (!user) {
        res.writeHead(302, { location: "/login", "set-cookie": clearStateCookie() });
        return void res.end();
      }

      const token = tokens?.accessToken ?? (await liveGitHubToken(store, uid));
      // NEVER trust installation_id off the query string. GitHub says so in as
      // many words: "Bad actors can hit this URL with a spoofed installation_id."
      // The only proof is enumerating what this user can actually see.
      const installs = token ? await gh.getInstallations(token) : [];
      const verified = installs.find((i) => i.id === claimedInstall) ?? null;

      if (!verified && setupAction === "request") {
        // An org that requires owner approval. A real state with a real answer,
        // not an error: showing an empty repository list here tells somebody
        // their install failed when it is sitting in a queue.
        res.writeHead(302, {
          location: `/app/repositories?pending=${encodeURIComponent(rec.target ?? "1")}`,
          "set-cookie": [sessionCookie(signSession(sessionClaims(user))), clearStateCookie()],
        });
        return void res.end();
      }

      if (token) await reconcileInstallations(store, user, installs, await loadRepoLists(token, installs));

      const dest =
        rec.next ??
        `/app/repositories?connected=${encodeURIComponent(verified?.account.login ?? user.githubLogin ?? "")}`;
      res.writeHead(302, {
        location: dest,
        "set-cookie": [sessionCookie(signSession(sessionClaims(user))), clearStateCookie()],
      });
      return void res.end();
    } catch (err) {
      log("error", "GitHub setup callback failed", { err: (err as Error).message });
      res.writeHead(302, {
        location: `/app/repositories?error=${encodeURIComponent((err as Error).message)}`,
        "set-cookie": clearStateCookie(),
      });
      return void res.end();
    }
  }

  if (m === "GET" && p === "/api/auth/github/callback") {
    const cookies = parseCookies(req.headers.cookie);
    const state = url.searchParams.get("state");
    const pending = state ? store.takeOAuthState(state) : null;
    // Both halves, as in the setup callback: the cookie proves it is the same
    // browser, the record proves it is a round trip this server started and has
    // not already finished.
    if (!state || !pending || !constantTimeEqual(state, cookies.gh_state ?? "")) {
      res.writeHead(302, { location: "/login?error=github_state", "set-cookie": clearStateCookie() });
      return void res.end();
    }
    const backToLogin = (error: string): void => {
      const q = new URLSearchParams({ error, ...(pending.invite ? { invite: pending.invite } : {}) });
      res.writeHead(302, { location: `/${pending.invite ? "signup" : "login"}?${q}`, "set-cookie": clearStateCookie() });
      res.end();
    };
    // The person pressed Cancel on GitHub's screen.
    if (url.searchParams.get("error")) return void backToLogin("github_denied");
    try {
      let user: PublicUser;
      let tokens: gh.GitHubTokens | null = null;
      if (gh.githubConfigured()) {
        const code = url.searchParams.get("code");
        if (!code) return void backToLogin("github_state");
        const redirectUri = `${baseUrl(req)}/api/auth/github/callback`;
        tokens = await gh.exchangeCode(code, redirectUri, pending.codeVerifier);
        user = await gitHubAccount(store, tokens, pending.invite);
      } else if (!gh.demoEnabled()) {
        return void backToLogin("github_unconfigured");
      } else {
        // demo mode
        user = openAccount(store, {
          email: gh.DEMO_USER.email!,
          name: gh.DEMO_USER.name!,
          login: gh.DEMO_USER.login,
          verified: false,
          ...(pending.invite ? { invite: pending.invite } : {}),
        });
      }
      const session = signSession(sessionClaims(user));

      // Signing in is not connecting. A user with no installation has granted
      // Cavix access to their profile and to no repository at all, and dropping
      // them on a dashboard with an empty Repositories page is the original
      // silent failure restated in the UI. Send them to the flow that actually
      // asks, which is the install screen.
      let dest = pending.next ?? "/app";
      // Somebody who came through an invite is joining a workspace whose
      // repositories are already connected. Nothing for them to install.
      if (tokens && !pending.invite) {
        try {
          const installs = await gh.getInstallations(tokens.accessToken);
          if (installs.length === 0) dest = "/api/github/connect";
          else await reconcileInstallations(store, user, installs, await loadRepoLists(tokens.accessToken, installs));
        } catch (err) {
          // Never block a sign-in on this. The dashboard asks again.
          log("warn", "could not read installations during sign-in", { err: (err as Error).message });
        }
      }
      res.writeHead(302, { location: dest, "set-cookie": [sessionCookie(session), clearStateCookie()] });
      return void res.end();
    } catch (err) {
      return void backToLogin((err as Error).message);
    }
  }

  // Public: what sign-in methods the login page should show.
  if (m === "GET" && p === "/api/auth/providers") {
    return void sendJson(res, 200, { github: gh.githubConfigured(), demo: gh.demoEnabled() });
  }

  if (m === "GET" && p === "/api/auth/me") {
    const s = viewer(store, req);
    if (!s) return void sendJson(res, 401, { error: "not authenticated" });
    const u = store.getUser(s.uid);
    if (!u) return void sendJson(res, 401, { error: "not authenticated" });
    return void sendJson(res, 200, { user: { id: u.id, email: u.email, name: u.name, org: u.org, role: u.role, createdAt: u.createdAt, provider: u.provider, githubLogin: u.githubLogin, platformAdmin: isPlatformAdmin(u.email, u.githubLogin) } });
  }

  // ----- GitHub connect (list orgs/repos & enable from the site) -----
  if (p.startsWith("/api/github/")) {
    const s = viewer(store, req);
    if (!s) return void sendJson(res, 401, { error: "authentication required" });
    const user = store.getUser(s.uid);
    if (!user) return void sendJson(res, 401, { error: "authentication required" });

    // A usable access token, renewed if it has aged out. Null means the user has
    // to reconnect. Demo fixtures are served ONLY when demo mode is on: a live
    // site showing invented repositories is worse than an honest error.
    let token: string | null;
    try {
      token = await liveGitHubToken(store, user.id);
    } catch (err) {
      return void sendGitHubError(res, store, user.id, err as Error, user.githubLogin);
    }
    const live = gh.githubConfigured() && !!token;
    const demo = !live && gh.demoEnabled();
    /** Neither a real connection nor demo data: the user must reconnect. */
    const needsReconnect = !live && !demo;

    if (m === "GET" && p === "/api/github/status") {
      const stored = store.listInstallations(user.org);
      return void sendJson(res, 200, {
        configured: gh.githubConfigured(),
        // "Connected" means we hold a credential GitHub will accept right now,
        // not that this account was once created through GitHub. Reporting the
        // latter is what left the Repositories page trying live calls with a
        // dead token and showing a raw 401.
        connected: live || demo,
        login: user.githubLogin ?? null,
        demo,
        appSlug: gh.githubConfig().appSlug,
        // The route, not the GitHub URL. It mints a state first, and a link
        // straight to github.com skips that and cannot be tied back to a session.
        connectUrl: "/api/github/connect",
        // Signed in and installed nowhere is the state this whole flow exists
        // for. It is NOT the same as disconnected, and the UI has to tell them
        // apart or it repeats the failure it was built to fix.
        hasInstallation: stored.length > 0,
        installations: stored.map((i) => ({
          id: i.id,
          account: i.accountLogin,
          accountType: i.accountType,
          repositorySelection: i.repositorySelection,
          repoCount: i.repos.length,
          suspended: i.suspended,
          configureUrl: i.htmlUrl,
        })),
      });
    }

    // Revoke the authorization outright. The only thing GitHub offers that
    // really does force a full consent screen next time, which is why it is
    // bound to a button somebody pressed on purpose and to nothing else.
    if (m === "POST" && p === "/api/github/disconnect") {
      if (live && token) {
        try {
          await gh.revokeGrant(token);
        } catch (err) {
          log("warn", "GitHub grant revocation failed; clearing the local credential anyway", {
            err: (err as Error).message,
          });
        }
      }
      store.clearOAuthToken(user.id);
      for (const i of store.listInstallations(user.org)) store.removeInstallation(i.id);
      return void sendJson(res, 200, {
        ok: true,
        // Precise on purpose. Revoking the authorization does not uninstall the
        // App, and somebody who believes it did thinks Cavix has lost access it
        // still has.
        note:
          "Cavix's GitHub authorization was revoked and its stored credential deleted. The Cavix app may " +
          "still be installed on your account; only an account owner can remove it from GitHub. " +
          "Reconnecting will show the full consent screen.",
      });
    }

    // Which orgs have the Cavix GitHub App installed, their repos, and enabled state.
    if (m === "GET" && p === "/api/github/installations") {
      if (needsReconnect) return void sendReconnect(res, user.githubLogin);
      try {
        const ghUser = live ? await gh.getUser(token!) : gh.DEMO_USER;
        const orgs = live ? await gh.getOrgs(token!, ghUser) : gh.demoOrgs();
        const installs = live ? await gh.getInstallations(token!) : gh.demoInstallations();
        const lists = live ? await loadRepoLists(token!, installs) : new Map(installs.map((i) => [i.id, gh.demoRepos(i.account.login)]));
        // Somebody who works on one repository of an account they are not a member
        // of sees the installation and not the organization.
        for (const i of installs) {
          if (orgs.some((o) => o.login.toLowerCase() === i.account.login.toLowerCase())) continue;
          orgs.push({ login: i.account.login, avatar_url: "", type: i.account.type, ...(i.account.id ? { id: i.account.id } : {}) });
        }
        const installById = new Map(installs.map((i) => [i.account.login.toLowerCase(), i.id]));
        const enabledSet = new Set(store.listRepos(user.org).filter((r) => r.enabled !== false).map((r) => r.name));

        // The live answer is also the authoritative one, so write it through:
        // a page load is the cheapest repair there is for a webhook that never
        // arrived.
        if (live) await reconcileInstallations(store, user, installs, lists);
        const configureByLogin = new Map(installs.map((i) => [i.account.login.toLowerCase(), gh.configureUrl(i)]));
        const selectionByLogin = new Map(
          installs.map((i) => [i.account.login.toLowerCase(), i.repository_selection ?? "selected"]),
        );

        const out = [];
        for (const o of orgs) {
          const installed = installById.has(o.login.toLowerCase());
          const list = installed ? lists.get(installById.get(o.login.toLowerCase())!) : [];
          const repos = (list ?? []).map((r) => ({ name: r.name, fullName: r.full_name, private: r.private, description: r.description ?? "", language: r.language ?? "", enabled: enabledSet.has(r.full_name) }));
          out.push({
            login: o.login,
            isUser: (o.type ?? "Organization") === "User",
            installed,
            repos,
            // GitHub did not answer for this account. Not the same as "no
            // repositories", which is what an empty list on its own says.
            ...(list === null ? { unavailable: true } : {}),
            // Where to send somebody to CHANGE what Cavix can see. Not installed
            // means the install screen; installed means GitHub's configure page,
            // which carries the same repository picker. Without this second link
            // there was no way back to the picker once the first install was
            // done, which is most of what "it never asks me" was about.
            manageUrl: installed
              ? (configureByLogin.get(o.login.toLowerCase()) ?? "")
              : `/api/github/connect?target=${encodeURIComponent(o.login)}` +
                (o.id ? `&target_id=${o.id}&target_type=${o.type === "User" ? "User" : "Organization"}` : ""),
            repositorySelection: installed ? (selectionByLogin.get(o.login.toLowerCase()) ?? "selected") : null,
          });
        }
        return void sendJson(res, 200, {
          demo,
          appSlug: gh.githubConfig().appSlug,
          connectUrl: "/api/github/connect",
          orgs: out,
        });
      } catch (err) {
        return void sendGitHubError(res, store, user.id, err as Error, user.githubLogin);
      }
    }

    if (m === "GET" && p === "/api/github/orgs") {
      if (needsReconnect) return void sendReconnect(res, user.githubLogin);
      try {
        const orgs = live ? await gh.getOrgs(token!, await gh.getUser(token!)) : gh.demoOrgs();
        return void sendJson(res, 200, orgs.map((o) => ({ login: o.login, description: o.description ?? "", isUser: (o.type ?? "Organization") === "User" })));
      } catch (err) {
        return void sendGitHubError(res, store, user.id, err as Error, user.githubLogin);
      }
    }

    if (m === "GET" && p === "/api/github/repos") {
      if (needsReconnect) return void sendReconnect(res, user.githubLogin);
      const owner = url.searchParams.get("org") ?? user.githubLogin ?? "";
      const isUser = owner.toLowerCase() === (user.githubLogin ?? "").toLowerCase();
      try {
        const repos = live ? await gh.getRepos(token!, owner, isUser) : gh.demoRepos(owner);
        const enabled = new Set(store.listRepos(user.org).filter((r) => r.enabled !== false).map((r) => r.name));
        return void sendJson(res, 200, repos.map((r) => ({
          name: r.name, fullName: r.full_name, private: r.private, description: r.description ?? "", language: r.language ?? "",
          enabled: enabled.has(r.full_name),
        })));
      } catch (err) {
        return void sendGitHubError(res, store, user.id, err as Error, user.githubLogin);
      }
    }

    // Enable Cavix for a repo (toggle ON). Persisted to the store → Postgres.
    if (m === "POST" && p === "/api/github/repos") {
      if (!canManage(user)) return void sendJson(res, 403, { error: "Only an owner or admin can choose which repositories are reviewed." });
      const body = await readJson(req);
      let fullName = String(body.fullName ?? "");
      if (!/^[^/\s]+\/[^/\s]+$/.test(fullName)) return void sendJson(res, 400, { error: "fullName (owner/repo) required" });
      let isPrivate = body.private !== false;
      if (needsReconnect) return void sendReconnect(res, user.githubLogin);
      if (live) {
        // GitHub's answer, not the page's. Switching a repository on sends its
        // code to this workspace's model and its findings to this workspace's
        // dashboard, so naming one is not enough: GitHub has to say this person
        // can already read it through the installed App. Its visibility decides
        // which tier may review it, so that comes from GitHub too.
        let found: gh.GitHubRepo | null;
        try {
          found = await gh.findInstalledRepo(token!, fullName);
        } catch (err) {
          return void sendGitHubError(res, store, user.id, err as Error, user.githubLogin);
        }
        if (!found) {
          return void sendJson(res, 403, {
            error: `Cavix cannot see ${fullName} through your GitHub account. Use "Change repositories" to give it access first.`,
          });
        }
        fullName = found.full_name;
        isPrivate = found.private;
      }
      try {
        const repo = store.setRepoEnabled(user.org, fullName, true, isPrivate ? "private" : "public");
        store.recordMute({ org: user.org, scope: "repo", target: fullName, restored: true });
        return void sendJson(res, 201, { enabled: true, repo });
      } catch (err) {
        return void sendJson(res, 403, { error: (err as Error).message });
      }
    }

    // Disable Cavix for a repo (toggle OFF). Kept in the store as enabled:false.
    if (m === "DELETE" && p === "/api/github/repos") {
      if (!canManage(user)) return void sendJson(res, 403, { error: "Only an owner or admin can choose which repositories are reviewed." });
      const fullName = url.searchParams.get("fullName") ?? "";
      if (!store.setRepoEnabled(user.org, fullName, false)) return void sendJson(res, 200, { enabled: false });
      // A repo turned off is the earliest churn signal there is, and nothing was
      // recording it. Reports surfaces these so a falling workspace is visible
      // before the renewal conversation, not during it.
      store.recordMute({ org: user.org, scope: "repo", target: fullName, restored: false });
      return void sendJson(res, 200, { enabled: false });
    }

    return void sendJson(res, 404, { error: `no github route for ${m} ${p}` });
  }

  // ----- founder / platform admin (core team only) -----
  if (p.startsWith("/api/admin/")) {
    const s = viewer(store, req);
    if (!s) return void sendJson(res, 401, { error: "authentication required" });
    if (!admin(store, s)) return void sendJson(res, 403, { error: "forbidden: platform admin only" });

    if (m === "GET" && p === "/api/admin/orgs") return void sendJson(res, 200, store.listOrgsAdmin());
    if (m === "GET" && p === "/api/admin/stats") return void sendJson(res, 200, store.platformStats());

    const am = /^\/api\/admin\/orgs\/([^/]+)$/.exec(p);
    if (m === "POST" && am) {
      const org = decodeURIComponent(am[1]);
      const body = await readJson(req);
      // Checked before anything is applied, so a bad field cannot leave half of
      // the change behind.
      const badNumber = (v: unknown, max: number) => typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > max;
      if (body.trialDays !== undefined && (badNumber(body.trialDays, 3650) || body.trialDays === 0)) {
        return void sendJson(res, 400, { error: "trialDays must be between 1 and 3650 (use endTrial to end one)" });
      }
      if (body.reviewsPerDay !== undefined && body.reviewsPerDay !== null && badNumber(body.reviewsPerDay, 1e9)) {
        return void sendJson(res, 400, { error: "reviewsPerDay must be a number of 0 or more, or null to clear it" });
      }
      try {
        if (body.tier === "free" || body.tier === "paid") store.setTier(org, body.tier as OrgTier);
        if (typeof body.trialDays === "number") store.startTrial(org, body.trialDays);
        if (body.endTrial === true) store.endTrial(org);
        if (body.reviewsPerDay === null) store.setReviewLimitOverride(org, null);
        else if (typeof body.reviewsPerDay === "number") store.setReviewLimitOverride(org, Math.round(body.reviewsPerDay));
        if (typeof body.suspended === "boolean") store.setSuspended(org, body.suspended);
        const updated = store.listOrgsAdmin().find((o) => o.name === org);
        return void sendJson(res, 200, updated ?? { ok: true });
      } catch (err) {
        return void sendJson(res, 404, { error: (err as Error).message });
      }
    }
    return void sendJson(res, 404, { error: `no admin route for ${m} ${p}` });
  }

  // ----- internal service-to-service: the orchestrator fetches an org's BYOK -----
  // Returns the DECRYPTED key, so it's gated by a shared bearer token and is disabled
  // unless CAVIX_INTERNAL_TOKEN is set. Keep this on an internal network in production.
  let im = /^\/api\/internal\/orgs\/([^/]+)\/llm$/.exec(p);
  if (m === "GET" && im) {
    if (!requireInternal(req, res)) return;
    const org = decodeURIComponent(im[1]);
    const s = store.getSettings(org);
    return void sendJson(res, 200, { provider: s.llmProvider, model: s.llmModel, apiKey: store.getApiKey(org) ?? "" });
  }

  // Internal: the models an org's key can call. The orchestrator uses this to name
  // real alternatives on the pull request when a review fails because the saved
  // model was retired — far more useful than "go look at the dashboard".
  im = /^\/api\/internal\/orgs\/([^/]+)\/models$/.exec(p);
  if (m === "GET" && im) {
    if (!requireInternal(req, res)) return;
    const org = decodeURIComponent(im[1]);
    const s = store.getSettings(org);
    const apiKey = store.getApiKey(org);
    if (!apiKey) return void sendJson(res, 200, { provider: s.llmProvider, models: [] });
    try {
      const models = await listModelsForProvider(s.llmProvider, apiKey);
      return void sendJson(res, 200, { provider: s.llmProvider, models });
    } catch {
      // Best effort: the caller only uses this to enrich an error message.
      return void sendJson(res, 200, { provider: s.llmProvider, models: [] });
    }
  }

  // Internal: persist a model the orchestrator auto-selected after the saved one
  // turned out to be retired. Keeping it here means the next review and the
  // dashboard agree, and the user never has to intervene.
  im = /^\/api\/internal\/orgs\/([^/]+)\/model$/.exec(p);
  if (m === "POST" && im) {
    if (!requireInternal(req, res)) return;
    const org = decodeURIComponent(im[1]);
    const body = await readJson(req);
    const llmModel = typeof body.llmModel === "string" ? body.llmModel.trim() : "";
    if (!llmModel || llmModel.length > 200) return void sendJson(res, 400, { error: "llmModel required" });
    if (!store.getOrg(org)) return void sendJson(res, 404, { error: `no such org: ${org}` });
    const updated = store.updateSettings(org, { llmModel });
    return void sendJson(res, 200, { llmModel: updated.llmModel });
  }

  // Internal: everything the orchestrator must obey for this org's reviews.
  //
  // One call, one source of truth. These are the switches the repo owner flipped
  // in the dashboard — verification, where the summary goes, the pre-merge gate,
  // whether Cavix may request changes. The orchestrator has no defaults of its
  // own for them: what the owner chose on the site is what runs.
  im = /^\/api\/internal\/orgs\/([^/]+)\/review-config$/.exec(p);
  if (m === "GET" && im) {
    if (!requireInternal(req, res)) return;
    const org = decodeURIComponent(im[1]);
    const s = store.getSettings(org);
    // Stage 12 rides along here rather than on an endpoint of its own. The
    // orchestrator makes this call once per review and caches it; a separate
    // one would have added a control-plane round trip to every pull request in
    // the deployment for a number that only changes when a human clicks Accept.
    // Best-effort: a calibration that cannot be computed costs this review its
    // learned bars, never the review.
    let thresholdByCategory: Record<string, number> = {};
    let verifyByCategory: Record<string, "always" | "never"> = {};
    try {
      const cal = store.calibration(org);
      thresholdByCategory = cal.thresholdByCategory;
      // The Stage 10 half of the same loop, on the same call. A second endpoint
      // would have put another control-plane hop in front of every pull request
      // in the deployment for a number that changes when a human clicks Accept.
      verifyByCategory = cal.verifyByCategory;
    } catch {
      /* the orchestrator falls back to Stage 9's and Stage 10's own defaults */
    }
    return void sendJson(res, 200, {
      verifyFindings: s.verifyFindings,
      summaryInDescription: s.summaryInDescription,
      requestChangesOnFail: s.requestChangesOnFail,
      failOn: s.failOn,
      autoReview: s.autoReview,
      reviewDraftPRs: s.reviewDraftPRs,
      preMergeChecks: s.preMergeChecks,
      pathFilters: s.pathFilters,
      reviewSections: s.reviewSections,
      tone: s.tone,
      thresholdByCategory,
      verifyByCategory,
    });
  }

  // Internal: this workspace's GitLab access token.
  //
  // GitHub needs no equivalent, because a GitHub App mints its own short-lived
  // installation token and the orchestrator holds the private key. GitLab has
  // nothing like that, so a bot authenticates with a token an owner pasted, and
  // it is stored per workspace (encrypted) rather than per deployment: one
  // shared token would read every customer's repositories.
  im = /^\/api\/internal\/orgs\/([^/]+)\/(gitlab|bitbucket|bitbucket-server|azure)-token$/.exec(p);
  if (m === "GET" && im) {
    if (!requireInternal(req, res)) return;
    const org = decodeURIComponent(im[1]);
    const platform = im[2];
    if (!isTokenPlatform(platform)) return void sendJson(res, 404, { error: "unknown platform" });
    const saved = store.getPlatformToken(platform, org);
    // 404 rather than 200-with-null: the orchestrator must fail loudly on a
    // missing credential, not carry on and make an unauthenticated request that
    // surfaces later as a confusing 401 on somebody's merge request.
    if (!saved) return void sendJson(res, 404, { error: `no ${platform} token saved for "${org}"` });
    return void sendJson(res, 200, { token: saved });
  }

  // Execution gatekeeper: is this "owner/repo" enabled for review in the dashboard?
  if (m === "GET" && p === "/api/internal/repos/enabled") {
    if (!requireInternal(req, res)) return;
    const fullName = url.searchParams.get("fullName") ?? "";
    // `org` is the WORKSPACE that enabled the repo. The orchestrator needs it to
    // load that workspace's BYOK key — the GitHub owner login is a different name.
    const host = url.searchParams.get("platform");
    const found = store.lookupRepo(fullName, host ? (host === "azure-devops" ? "azure" : host) : undefined);
    if (!found) return void sendJson(res, 200, { enabled: false });

    // The daily limit and the suspension flag are decided HERE, before the
    // orchestrator fetches a diff or calls a model.
    //
    // They used to be checked only when the finished review was recorded, which
    // is after the tokens are spent and the comment is already on the pull
    // request. A suspended workspace kept getting full reviews and simply stopped
    // appearing on its own dashboard, which is the worst of the three possible
    // behaviours: the customer sees Cavix working and sees nothing to show for it,
    // and we pay for the privilege.
    const limit = store.effectiveReviewsPerDay(found.org);
    if (store.reviewCountSince(found.org, 24 * 3600_000) >= limit) {
      const tier = store.getOrg(found.org)?.tier ?? "paid";
      return void sendJson(res, 200, {
        enabled: false,
        org: found.org,
        reason:
          limit === 0
            ? "This workspace is suspended. Contact support to re-enable reviews."
            : `This workspace has used its ${limit} reviews for today (${tier} tier). Reviews resume tomorrow, or upgrade for a higher limit.`,
      });
    }

    // The PER-PULL-REQUEST allowance, checked on the same call rather than an
    // endpoint of its own, for the same reason the calibration rides on the
    // review-config fetch: this call already happens before every review.
    //
    // The daily limit above protects the workspace's budget. This one protects
    // everybody ELSE's pull requests from one of them: a single pull request
    // pushed to thirty times used to spend a free workspace's whole day, and the
    // customer experienced that as Cavix going down on repositories that had
    // nothing to do with it.
    //
    // `pr` is absent on an older orchestrator, and the check is then skipped
    // rather than guessed at. A version skew must not start refusing reviews.
    const prParam = url.searchParams.get("pr");
    if (prParam && Number.isFinite(Number(prParam))) {
      const budget = store.prBudget(found.org, fullName, Number(prParam));
      if (budget.exhausted) {
        return void sendJson(res, 200, {
          enabled: false,
          org: found.org,
          // Named so the orchestrator can tell this refusal apart from every
          // other one. It is the only case where the Cavix check must be left
          // exactly as the last review set it: running out of reviews is not a
          // reason to turn a red check green.
          capReached: true,
          budget,
          reason: exhaustedMessage(budget),
        });
      }
    }
    return void sendJson(res, 200, { enabled: true, org: found.org });
  }

  // Internal: the per-pull-request finding ledger.
  //
  // Stored here, DECIDED by the orchestrator. Only the orchestrator has the
  // diff, and whether a finding still stands is a question about the code, not
  // about a database row. Same split as Stage 5's contract graph.
  const ledgerRoute = /^\/api\/internal\/orgs\/([^/]+)\/pr-ledger$/.exec(p);
  if (ledgerRoute) {
    if (!requireInternal(req, res)) return;
    const org = decodeURIComponent(ledgerRoute[1]);
    const repo = url.searchParams.get("repo") ?? "";
    const pr = Number(url.searchParams.get("pr") ?? "");
    if (!repo || !Number.isFinite(pr)) return void sendJson(res, 400, { error: "repo and pr required" });

    if (m === "GET") {
      return void sendJson(res, 200, {
        ledger: store.prLedger(org, repo, pr),
        budget: store.prBudget(org, repo, pr),
      });
    }
    if (m === "PUT") {
      // Only for repositories this workspace actually connected. Without it,
      // anything holding the internal token could write open findings against a
      // repository the workspace has no relationship with, and those findings
      // would then hold up merges on it.
      if (!store.getRepo(org, repo)) return void sendJson(res, 403, { error: `${repo} is not connected to this workspace` });
      const body = await readJson(req);
      const saved = store.savePrLedger(org, repo, pr, body.ledger);
      return void sendJson(res, 200, { ledger: saved, budget: store.prBudget(org, repo, pr) });
    }
    return void sendJson(res, 405, { error: "method not allowed" });
  }

  // ----- Stage 5: the cross-repo contract graph -----
  //
  // The control-plane stores it; the ORCHESTRATOR builds it. That split is not
  // arbitrary: only the orchestrator holds GitHub App installation tokens, which
  // are the one credential that can read a private repository without borrowing
  // a human's OAuth token, and only the control-plane has Postgres and knows
  // which repositories a workspace has connected.
  const graphRoute = /^\/api\/internal\/orgs\/([^/]+)\/graph$/.exec(p);
  if (graphRoute) {
    if (!requireInternal(req, res)) return;
    const org = decodeURIComponent(graphRoute[1]);

    if (m === "GET") {
      const stored = store.orgGraph(org);
      // A workspace nobody has indexed yet is an ordinary state, not an error:
      // the first review on a repository is what populates it.
      return void sendJson(res, 200, stored ?? { graph: null, indexedAt: {} });
    }
    if (m === "PUT") {
      const body = await readJson(req);
      const repo = String(body.repo ?? "");
      if (!repo) return void sendJson(res, 400, { error: "repo required" });
      // Only for repositories this workspace actually connected. Without the
      // check, anything holding the internal token could write a graph naming
      // repositories the workspace has no relationship with, and those names
      // would then be quoted back on its pull requests.
      if (!store.getRepo(org, repo)) return void sendJson(res, 403, { error: `${repo} is not connected to this workspace` });
      return void sendJson(res, 200, store.saveOrgGraph(org, repo, body.graph ?? null));
    }
    return void sendJson(res, 405, { error: `no graph route for ${m}` });
  }

  // ----- Stage 6: CI telemetry -----
  //
  // Same split and the same reasoning as the contract graph above: the
  // orchestrator holds the credential that can read a private repository's
  // Actions history, the control-plane holds the storage.
  const telemetryRoute = /^\/api\/internal\/orgs\/([^/]+)\/telemetry$/.exec(p);
  if (telemetryRoute) {
    if (!requireInternal(req, res)) return;
    const org = decodeURIComponent(telemetryRoute[1]);

    if (m === "GET") return void sendJson(res, 200, store.ciHistory(org));
    if (m === "PUT") {
      const body = await readJson(req);
      const repo = String(body.repo ?? "");
      if (!repo) return void sendJson(res, 400, { error: "repo required" });
      if (!store.getRepo(org, repo)) return void sendJson(res, 403, { error: `${repo} is not connected to this workspace` });
      const runs = Array.isArray(body.runs) ? body.runs : [];
      return void sendJson(res, 200, store.saveCiHistory(org, repo, runs));
    }
    return void sendJson(res, 405, { error: `no telemetry route for ${m}` });
  }

  // ----- internal: the single in-flight review slot per pull request -----
  //
  // A push while a review is running used to produce TWO reviews, seconds apart.
  // The older one was computed against a commit that no longer exists, so its
  // line numbers point at whatever has since moved into those positions, and the
  // two raced to write the ledger. Whichever landed last won.
  //
  // The edge already collapses a REDELIVERY of one webhook. That is a different
  // question: it stops one event producing two jobs, and says nothing about a
  // second, genuinely new event arriving mid-review.
  // The repository is everything between the workspace and the number. GitLab
  // groups nest and Azure repositories have three parts, and a pattern allowing
  // exactly one slash answered 404 to every one of those.
  const runRoute = /^\/api\/internal\/reviews\/([^/]+)\/(.+)\/(\d+)\/(claim|touch|posting|finish|fail-head)$/.exec(p);
  if (runRoute) {
    if (!requireInternal(req, res)) return;
    if (m !== "POST") return void sendJson(res, 405, { error: `no review-run route for ${m}` });

    const org = decodeURIComponent(runRoute[1]);
    const repo = decodeURIComponent(runRoute[2]);
    const pr = Number(runRoute[3]);
    const action = runRoute[4];
    const body = await readJson(req);

    // Keyed on the commit, not the run id: the failure path has lost the run id
    // by the time it runs, and a head SHA is the one thing it always still has.
    if (action === "fail-head") {
      const headSha = String(body.headSha ?? "");
      if (!headSha) return void sendJson(res, 400, { error: "headSha required" });
      const failed = store.failReviewRunForHead(
        org,
        repo,
        pr,
        headSha,
        body.reason ? String(body.reason) : undefined,
      );
      return void sendJson(res, 200, { run: failed ?? null });
    }

    const runId = String(body.runId ?? "");
    if (!runId) return void sendJson(res, 400, { error: "runId required" });

    if (action === "claim") {
      const headSha = String(body.headSha ?? "");
      if (!headSha) return void sendJson(res, 400, { error: "headSha required" });
      const outcome = store.claimReviewRun(org, repo, pr, {
        runId,
        headSha,
        ...(body.baseSha ? { baseSha: String(body.baseSha) } : {}),
        ...(body.worker ? { worker: String(body.worker) } : {}),
        // A human asked by name. Coalescing is for webhooks, never for somebody
        // standing there waiting.
        ...(body.force === true ? { force: true } : {}),
      });
      if (outcome.decision === "claimed" && outcome.superseded) {
        log("info", "an earlier review of this pull request lost its slot", {
          repo,
          pr,
          previous: outcome.superseded.runId,
          previous_head: outcome.superseded.headSha,
          status: outcome.superseded.status,
          reason: outcome.superseded.reason,
        });
      }
      return void sendJson(res, 200, outcome);
    }
    if (action === "touch") return void sendJson(res, 200, { run: store.touchReviewRun(org, repo, pr, runId) ?? null });
    if (action === "posting") return void sendJson(res, 200, { run: store.beginPostingRun(org, repo, pr, runId) ?? null });

    const status = body.status === "failed" || body.status === "cancelled" ? body.status : "completed";
    const finished = store.finishReviewRun(org, repo, pr, runId, status, body.reason ? String(body.reason) : undefined);
    return void sendJson(res, 200, { run: finished ?? null });
  }

  // ----- internal: GitHub App installation lifecycle, forwarded by the edge -----
  //
  // The webhook that tells Cavix what it may READ. It arrives at the edge, which
  // is the one service with the App's webhook secret, and is forwarded here
  // because this is the service that owns the installation record.
  //
  // Before this existed, repository access was only ever discovered by polling
  // /user/installations the next time somebody happened to open the Repositories
  // page. Between two page loads Cavix's idea of its own reach and GitHub's could
  // disagree with nothing anywhere noticing, and every review decision made from
  // the stale side is wrong in one of two directions: a repository reviewed after
  // access was revoked, or one ignored after it was granted.
  if (m === "POST" && p === "/api/internal/github/installation") {
    if (!requireInternal(req, res)) return;

    const body = await readJson(req);
    const id = Number(body.installation_id ?? 0);
    if (!id) return void sendJson(res, 400, { error: "installation_id required" });
    const action = String(body.action ?? "");
    const accountLogin = String(body.account_login ?? "");
    const at = String(body.updated_at ?? new Date().toISOString());
    const existing = store.getInstallation(id);

    // The account changed its name, so every "old-name/repo" Cavix is holding
    // now matches nothing. This is worth doing whoever the installation is
    // filed under.
    const previousLogin = String(body.previous_login ?? "");
    if (action === "renamed" && previousLogin && accountLogin) store.renameOwner(previousLogin, accountLogin);

    // The workspace an installation belongs to: the one it is already attached
    // to, or the one opened by the person whose account it is.
    //
    // NOT the workspace that happens to have the same name. Names are typed by
    // whoever signs up, so filing by name handed the list of a company's private
    // repositories to a stranger who had called their workspace after it. An
    // organization's installation is attached when one of its people opens
    // Cavix, which GitHub vouches for.
    const org = existing?.org ?? store.orgOfGitHubLogin(accountLogin);
    if (!org) {
      if (!accountLogin) return void sendJson(res, 400, { error: "account_login required for a new installation" });
      return void sendJson(res, 202, { ok: true, deferred: "no workspace has claimed this account yet" });
    }

    const repos = (list: unknown): Array<{ id: number; fullName: string; private: boolean }> =>
      (Array.isArray(list) ? list : []).map((r) => {
        const row = (r ?? {}) as Record<string, unknown>;
        return {
          id: Number(row.id ?? 0),
          fullName: String(row.full_name ?? ""),
          private: row.private === true,
        };
      });

    if (action === "deleted") {
      // Uninstalled. Everything Cavix believed about this account's repositories
      // is now false, and leaving the row behind means it keeps reviewing
      // repositories it has been thrown out of.
      store.removeInstallation(id);
      log("info", "GitHub App uninstalled", { installation: id, account: accountLogin, org });
      return void sendJson(res, 200, { ok: true, removed: true });
    }

    if (action === "added" || action === "removed") {
      // The repository picker's output, which is the control customers are
      // actually told to use.
      const next = store.updateInstallationRepos(id, repos(body.added), repos(body.removed).map((r) => r.id), at);
      if (!next) {
        // A delta for an installation nobody recorded. Do not invent one from a
        // partial payload: the full set is unknown, and a guess would claim a
        // reach that was never granted. A reconcile on the next page load fills
        // it in from the authoritative list.
        log("warn", "repository delta for an unknown installation; waiting for a full reconcile", {
          installation: id,
          account: accountLogin,
        });
        return void sendJson(res, 202, { ok: true, deferred: "unknown installation" });
      }
      return void sendJson(res, 200, { ok: true, repos: next.repos.length });
    }

    const saved = store.saveInstallation({
      id,
      org,
      accountLogin: accountLogin || existing?.accountLogin || "",
      accountId: Number(body.account_id ?? existing?.accountId ?? 0),
      accountType: body.account_type === "User" ? "User" : "Organization",
      repositorySelection: body.repository_selection === "all" ? "all" : "selected",
      htmlUrl: String(body.html_url ?? existing?.htmlUrl ?? ""),
      suspended: body.suspended === true,
      // A payload that carries no repository list is not a claim that there are
      // none. Only `installation.created` enumerates them; a suspend or a rename
      // says nothing about the set, and reading silence as "empty" would stop
      // every review on the account.
      repos: Array.isArray(body.repositories) ? repos(body.repositories) : (existing?.repos ?? []),
      updatedAt: at,
    });
    if (!saved) return void sendJson(res, 200, { ok: true, stale: true });
    return void sendJson(res, 200, { ok: true, repos: saved.repos.length });
  }

  // ----- orgs / onboarding -----
  //
  // Setting a workspace up from outside it: the service token, a platform admin,
  // or a local box with neither. It was open to anybody, and creating "acme"
  // when acme already existed replaced its plan, trial and suspension.
  if (m === "POST" && p === "/api/orgs") {
    if (!operator(store, req)) return void sendJson(res, 401, { error: "authentication required" });
    const body = await readJson(req);
    const name = String(body.name ?? "").trim();
    if (!name) return void sendJson(res, 400, { error: "name required" });
    if (!isValidOrgName(name)) return void sendJson(res, 400, { error: "organization names use letters, numbers, spaces, dots and dashes, up to 64 characters" });
    if (store.getOrg(name)) return void sendJson(res, 409, { error: `"${name}" already exists` });
    const tier = body.tier === "free" ? "free" : "paid";
    return void sendJson(res, 201, store.createOrg(name, { tier, provenFeedOptIn: body.provenFeedOptIn === true }));
  }
  // Your own workspace, which is what the Billing page needs. Listing every org
  // on the platform here told any visitor who all the customers were, and what
  // tier each of them was on.
  if (m === "GET" && p === "/api/orgs") {
    const s = viewer(store, req);
    if (!s) return void sendJson(res, 401, { error: "authentication required" });
    if (admin(store, s)) return void sendJson(res, 200, store.listOrgs());
    const own = store.getOrg(s.org);
    return void sendJson(res, 200, own ? [own] : []);
  }

  let mm = /^\/api\/orgs\/([^/]+)\/repos$/.exec(p);
  if (mm) {
    const org = decodeURIComponent(mm[1]);
    if (m === "GET") {
      if (!operator(store, req) && !requireOrgMember(store, req, res, org)) return;
      return void sendJson(res, 200, store.listRepos(org));
    }
    // How a GitLab, Bitbucket or Azure DevOps repository is switched on. Those
    // hosts have no install screen to read the list from, so the name is typed,
    // and the workspace's own access token decides whether anything can be read.
    // GitHub repositories go through /api/github/repos, which asks GitHub.
    if (m === "POST") {
      const trusted = operator(store, req);
      if (!trusted && !requireOrg(store, req, res, org, ["owner", "admin"])) return;
      const body = await readJson(req);
      const name = String(body.name ?? "").trim();
      if (!name || name.length > 300) return void sendJson(res, 400, { error: "name required" });
      const platform = String(body.platform ?? "");
      if (platform && platform !== "github" && !isTokenPlatform(platform)) {
        return void sendJson(res, 400, { error: "platform must be github, gitlab, bitbucket, bitbucket-server or azure" });
      }
      if (!trusted && !isTokenPlatform(platform)) {
        return void sendJson(res, 400, { error: "platform required (gitlab, bitbucket, bitbucket-server or azure). Connect GitHub repositories from the Repositories page." });
      }
      if (!store.getOrg(org)) return void sendJson(res, 404, { error: "no such org" });
      const owner = platform ? store.lookupRepo(name, platform) : null;
      if (owner && owner.org !== org) return void sendJson(res, 409, { error: `${name} is already being reviewed by another workspace` });
      const visibility = body.visibility === "public" ? "public" : "private";
      try {
        return void sendJson(res, 201, store.createRepo(org, name, { visibility, ...(platform ? { platform } : {}) }));
      } catch (err) {
        return void sendJson(res, 403, { error: (err as Error).message });
      }
    }
  }

  mm = /^\/api\/orgs\/([^/]+)\/repos\/(.+)$/.exec(p);
  if (m === "DELETE" && mm) {
    const auth = requireOrg(store, req, res, decodeURIComponent(mm[1]), ["owner", "admin"]);
    if (!auth) return;
    const ok = store.removeRepo(decodeURIComponent(mm[1]), decodeURIComponent(mm[2]));
    return void sendJson(res, ok ? 200 : 404, ok ? { ok: true } : { error: "no such repo" });
  }

  mm = /^\/api\/orgs\/([^/]+)\/proven-feed$/.exec(p);
  if (m === "POST" && mm) {
    if (!operator(store, req) && !requireOrg(store, req, res, decodeURIComponent(mm[1]), ["owner", "admin"])) return;
    const body = await readJson(req);
    try {
      store.setProvenFeedOptIn(decodeURIComponent(mm[1]), body.optIn === true);
      return void sendJson(res, 200, { ok: true });
    } catch {
      return void sendJson(res, 404, { error: "no such org" });
    }
  }

  // ----- settings / BYOK (auth required, must match caller's org) -----
  mm = /^\/api\/orgs\/([^/]+)\/settings$/.exec(p);
  if (mm) {
    const org = decodeURIComponent(mm[1]);
    const auth = requireOrg(store, req, res, org);
    if (!auth) return;
    if (m === "GET") {
      // The budget rides along so the dashboard can render the per-PR control
      // with the tier's actual answer: the number, and whether this workspace
      // may move it. Without `raisable` the page would have to infer the tier
      // and guess, and a guess there is a control that lies about itself.
      return void sendJson(res, 200, { ...store.getSettings(org), prBudget: store.prBudget(org, "", 0) });
    }
    if (m === "PUT" || m === "PATCH") {
      if (!canManage(auth)) return void sendJson(res, 403, { error: "Only an owner or admin can change these settings." });
      const body = await readJson(req);
      // The per-PR limit is the one paid boundary that reaches this endpoint, so
      // it is refused HERE rather than quietly ignored downstream. A free
      // workspace that PATCHes it gets a 403 saying why; it does not get a 200
      // and a setting that never takes effect. A switch a customer can flip that
      // changes nothing is the failure this codebase has shipped three times.
      if (body.reviewsPerPullRequest !== undefined) {
        const budget = store.prBudget(org, "", 0);
        if (!budget.raisable) {
          return void sendJson(res, 403, {
            error:
              `The reviews-per-pull-request limit is fixed at ${budget.limit} on the free tier and ` +
              "cannot be changed. Upgrade to set your own.",
          });
        }
        if (body.reviewsPerPullRequest === null) delete body.reviewsPerPullRequest;
        else if (!Number.isFinite(Number(body.reviewsPerPullRequest))) {
          return void sendJson(res, 400, { error: "reviewsPerPullRequest must be a number" });
        } else body.reviewsPerPullRequest = clampLimit(Number(body.reviewsPerPullRequest));
      }
      let patch;
      try {
        patch = coerceSettingsPatch(body);
      } catch (err) {
        return void sendJson(res, 400, { error: (err as Error).message });
      }
      return void sendJson(res, 200, store.updateSettings(org, patch));
    }
  }

  // Does each plain-English pre-merge rule actually compile into a deterministic
  // check? Writing a rule that silently never runs is the worst outcome for a
  // gate, so the dashboard shows compile status per rule as you type.
  mm = /^\/api\/orgs\/([^/]+)\/policy\/compile$/.exec(p);
  if (m === "POST" && mm) {
    const org = decodeURIComponent(mm[1]);
    const auth = requireOrg(store, req, res, org);
    if (!auth) return;
    const body = await readJson(req);
    const rules: string[] = Array.isArray(body.rules) ? body.rules.map(String) : [];
    return void sendJson(
      res,
      200,
      rules.map((text) => {
        const r = compileEnglishRule(text);
        return r.ok
          ? { text, ok: true, ruleId: r.rule.id, title: r.rule.title, severity: r.rule.severity, matcher: r.matcher }
          : { text, ok: false, error: r.error };
      }),
    );
  }

  // The workspace's access token for a host that has no per-install credential.
  // Owners and admins only: it can read every repository the token's own account
  // can. GitHub is absent because a GitHub App mints its own.
  mm = /^\/api\/orgs\/([^/]+)\/(gitlab|bitbucket|bitbucket-server|azure)-token$/.exec(p);
  if (mm) {
    const org = decodeURIComponent(mm[1]);
    const platform = mm[2];
    // The route regex already constrains this, but narrowing off the URL rather
    // than casting means adding a platform to one and not the other is a type
    // error rather than a runtime surprise.
    if (!isTokenPlatform(platform)) return void sendJson(res, 404, { error: "unknown platform" });
    const auth = requireOrg(store, req, res, org, ["owner", "admin"]);
    if (!auth) return;
    const set = (t: string) => store.setPlatformToken(platform, org, t);
    const get = () => store.getPlatformToken(platform, org);
    const clear = () => store.clearPlatformToken(platform, org);
    if (m === "POST") {
      const body = await readJson(req);
      const raw = String(body.token ?? "");
      if (!raw.trim()) return void sendJson(res, 400, { error: "token required" });
      try {
        set(raw);
        // Never echoed back, not even to the person who just set it. A
        // fingerprint is enough to confirm which one is stored.
        return void sendJson(res, 200, { connected: true, fingerprint: fingerprint(raw.trim()) });
      } catch (err) {
        return void sendJson(res, 400, { error: (err as Error).message });
      }
    }
    if (m === "DELETE") {
      clear();
      return void sendJson(res, 200, { connected: false });
    }
    if (m === "GET") {
      const saved = get();
      return void sendJson(res, 200, {
        connected: !!saved,
        ...(saved ? { fingerprint: fingerprint(saved) } : {}),
      });
    }
  }

  mm = /^\/api\/orgs\/([^/]+)\/apikey$/.exec(p);
  if (m === "POST" && mm) {
    const org = decodeURIComponent(mm[1]);
    const auth = requireOrg(store, req, res, org, ["owner", "admin"]);
    if (!auth) return;
    const body = await readJson(req);
    const key = String(body.apiKey ?? "");
    if (!key) return void sendJson(res, 400, { error: "apiKey required" });
    try {
      const s = store.setApiKey(org, key);
      return void sendJson(res, 200, { apiKeyFingerprint: s.apiKeyFingerprint, apiKeySetAt: s.apiKeySetAt });
    } catch (err) {
      return void sendJson(res, 400, { error: (err as Error).message });
    }
  }

  // Live model discovery: ask the PROVIDER which models this org's key may use.
  // A hardcoded dropdown drifts — providers retire models and gate others by
  // plan or account age, and picking one you cannot call only surfaces later as
  // a failed review ("this model is no longer available to new users").
  mm = /^\/api\/orgs\/([^/]+)\/models$/.exec(p);
  if (m === "GET" && mm) {
    const org = decodeURIComponent(mm[1]);
    const auth = requireOrg(store, req, res, org);
    if (!auth) return;
    const settings = store.getSettings(org);
    const provider = url.searchParams.get("provider") || settings.llmProvider;
    const apiKey = store.getApiKey(org);
    if (!apiKey) {
      return void sendJson(res, 200, {
        provider,
        models: [],
        source: "none",
        reason: "Save an API key first, then Cavix can list the models it unlocks.",
      });
    }
    try {
      const models = await listModelsForProvider(provider, apiKey);
      return void sendJson(res, 200, { provider, models, source: "live" });
    } catch (err) {
      // Never fail the settings page over this — the UI falls back to its
      // built-in list and shows why the live list is unavailable.
      return void sendJson(res, 200, {
        provider,
        models: [],
        source: "error",
        reason: (err as Error).message.slice(0, 300),
      });
    }
  }

  // ----- team -----
  mm = /^\/api\/orgs\/([^/]+)\/team$/.exec(p);
  if (m === "GET" && mm) {
    const org = decodeURIComponent(mm[1]);
    const auth = requireOrg(store, req, res, org);
    if (!auth) return;
    return void sendJson(res, 200, store.listTeam(org));
  }
  mm = /^\/api\/orgs\/([^/]+)\/team\/([^/]+)\/role$/.exec(p);
  if (m === "POST" && mm) {
    const org = decodeURIComponent(mm[1]);
    const auth = requireOrg(store, req, res, org, ["owner", "admin"]);
    if (!auth) return;
    const body = await readJson(req);
    const role = body.role as Role;
    if (!ROLES.includes(role)) return void sendJson(res, 400, { error: `role must be one of ${ROLES.join(", ")}` });
    const target = store.getUser(decodeURIComponent(mm[2]));
    if (!target || target.org !== org) return void sendJson(res, 404, { error: "no such user in this org" });
    // An admin who could make owners, or demote them, would be an owner.
    if (auth.role !== "owner" && (role === "owner" || target.role === "owner")) {
      return void sendJson(res, 403, { error: "Only an owner can make or change an owner." });
    }
    try {
      return void sendJson(res, 200, store.setRole(org, target.id, role));
    } catch (err) {
      return void sendJson(res, 409, { error: sentence((err as Error).message) });
    }
  }

  // Somebody left the team.
  mm = /^\/api\/orgs\/([^/]+)\/team\/([^/]+)$/.exec(p);
  if (m === "DELETE" && mm) {
    const org = decodeURIComponent(mm[1]);
    const auth = requireOrg(store, req, res, org, ["owner", "admin"]);
    if (!auth) return;
    const target = store.getUser(decodeURIComponent(mm[2]));
    if (!target || target.org !== org) return void sendJson(res, 404, { error: "no such user in this org" });
    if (auth.role !== "owner" && target.role === "owner") return void sendJson(res, 403, { error: "Only an owner can remove an owner." });
    try {
      store.removeUser(org, target.id);
      return void sendJson(res, 200, { ok: true });
    } catch (err) {
      return void sendJson(res, 409, { error: sentence((err as Error).message) });
    }
  }

  // The workspace's invite link. GET shows the live one, POST replaces it, and
  // DELETE switches it off.
  mm = /^\/api\/orgs\/([^/]+)\/invite$/.exec(p);
  if (mm) {
    const org = decodeURIComponent(mm[1]);
    const auth = requireOrg(store, req, res, org, ["owner", "admin"]);
    if (!auth) return;
    if (m === "DELETE") {
      store.revokeInvite(org);
      return void sendJson(res, 200, { url: null });
    }
    if (m === "GET" || m === "POST") {
      const invite = m === "POST" ? store.createInvite(org, auth.email) : store.inviteFor(org);
      return void sendJson(
        res,
        m === "POST" ? 201 : 200,
        invite ? { url: `${baseUrl(req)}/signup?invite=${invite.code}`, expiresAt: invite.expiresAt } : { url: null },
      );
    }
  }

  // ----- stats -----
  mm = /^\/api\/orgs\/([^/]+)\/stats$/.exec(p);
  if (m === "GET" && mm) {
    const org = decodeURIComponent(mm[1]);
    const auth = requireOrg(store, req, res, org);
    if (!auth) return;
    return void sendJson(res, 200, store.stats(org));
  }

  // Trends, ROI and the per-repo rollup. Separate from /stats because it walks
  // the whole window rather than returning counters, and the Overview page does
  // not need it.
  mm = /^\/api\/orgs\/([^/]+)\/analytics$/.exec(p);
  if (m === "GET" && mm) {
    const org = decodeURIComponent(mm[1]);
    const auth = requireOrgMember(store, req, res, org);
    if (!auth) return;
    const raw = Number(url.searchParams.get("days") ?? "30");
    // Clamp: an unbounded `days` lets any member walk the store for as long as
    // the process has been up, one request at a time.
    const days = Number.isFinite(raw) ? Math.min(90, Math.max(7, Math.round(raw))) : 30;
    return void sendJson(res, 200, store.analytics(org, days));
  }

  // ----- reviews -----
  //
  // This is the endpoint the orchestrator calls after it posts a review, and it
  // is the only reason the dashboard has anything on it. It authenticates as the
  // service (the shared internal token) rather than as a user, because no human
  // session exists at the moment a webhook-driven review finishes.
  if (m === "POST" && p === "/api/reviews") {
    const body = await readJson(req);
    const org = String(body.org ?? "");
    if (!org) return void sendJson(res, 400, { error: "org required" });
    if (!canWriteReview(store, req, org)) {
      return void sendJson(res, 401, { error: "authentication required to record a review" });
    }
    const repo = typeof body.repo === "string" ? body.repo.trim() : "";
    const pr = Number(body.pr);
    if (!repo || !Number.isInteger(pr) || pr < 1) return void sendJson(res, 400, { error: "repo and a pull request number are required" });
    const tier = store.getOrg(org)?.tier ?? "paid";
    const limit = store.effectiveReviewsPerDay(org);
    if (store.reviewCountSince(org, 24 * 3600_000) >= limit) {
      const reason = limit === 0 ? "organization is suspended" : `rate limit reached for ${tier} tier (${limit}/day)`;
      // A review that was produced and then dropped. The orchestrator logs a
      // warning and carries on by design, so without this the loss is silent.
      reviewsRecorded.inc({ outcome: "rejected" });
      return void sendJson(res, 429, { error: reason });
    }
    // Only ever an https link. An attacker-controlled URL here would otherwise
    // become a javascript: link rendered inside the dashboard.
    const link = safeReviewUrl(body.url);
    const prLink = safeReviewUrl(body.prUrl);
    reviewsRecorded.inc({ outcome: "stored" });
    const record = store.saveReview({
      org,
      repo,
      pr,
      title: String(body.title ?? "").slice(0, 500),
      ...(link ? { url: link } : {}),
      ...(prLink ? { prUrl: prLink } : {}),
      findings: coerceFindings(body.findings),
      // What the review cost and how it ran. The orchestrator has always known
      // these; until now it never sent them, so the dashboard could say what
      // Cavix found and never what finding it cost.
      ...(typeof body.costUsd === "number" && Number.isFinite(body.costUsd) ? { costUsd: Math.max(0, body.costUsd) } : {}),
      ...(body.model ? { model: String(body.model) } : {}),
      ...(typeof body.durationMs === "number" ? { durationMs: body.durationMs } : {}),
      ...(typeof body.verifiedCount === "number" ? { verifiedCount: body.verifiedCount } : {}),
      ...(typeof body.suppressedCount === "number" ? { suppressedCount: body.suppressedCount } : {}),
      // Stage 13. Narrowed rather than trusted: this is retained for years and
      // shown to a customer's auditor, so anything the orchestrator did not
      // promise to send is dropped here rather than stored forever.
      ...(coerceRetention(body.retention) ? { retention: coerceRetention(body.retention)! } : {}),
    });
    return void sendJson(res, 201, record);
  }
  // A workspace's reviews are its own. Without the session check any visitor
  // could read every finding Cavix has ever raised on a private repo by guessing
  // an org name.
  if (m === "GET" && p === "/api/reviews") {
    const scope = reviewScope(store, req, url.searchParams.get("org"));
    if ("error" in scope) return void sendJson(res, scope.status, { error: scope.error });
    return void sendJson(res, 200, store.listReviews(scope.org).map(withRetentionExplain));
  }

  // Stage 13 — one review's retention proof, on its own.
  //
  // A separate endpoint because a compliance request is not a dashboard visit:
  // an auditor asks about one review from four months ago and wants the artefact
  // rather than the findings. Same workspace scoping as the review itself.
  mm = /^\/api\/reviews\/([^/]+)\/retention$/.exec(p);
  if (m === "GET" && mm) {
    const r = store.getReview(mm[1]);
    if (!r) return void sendJson(res, 404, { error: "not found" });
    const scope = reviewScope(store, req, r.org);
    if ("error" in scope) return void sendJson(res, scope.status, { error: scope.error });
    if (!r.retention) {
      // An honest 404. A review from before this shipped has no proof, and
      // inventing a "clean" one for it would be the worst possible lie to tell
      // in exactly the document a regulator reads.
      return void sendJson(res, 404, {
        error: "this review predates retention attestation, so none was recorded",
      });
    }
    return void sendJson(res, 200, { ...r.retention, explain: explainAttestation(r.retention) });
  }

  mm = /^\/api\/reviews\/([^/]+)$/.exec(p);
  if (m === "GET" && mm) {
    const r = store.getReview(mm[1]);
    if (!r) return void sendJson(res, 404, { error: "not found" });
    const scope = reviewScope(store, req, r.org);
    if ("error" in scope) return void sendJson(res, scope.status, { error: scope.error });
    return void sendJson(res, 200, withRetentionExplain(r));
  }

  // ----- findings & decisions -----
  mm = /^\/api\/findings\/([^/]+)$/.exec(p);
  if (m === "GET" && mm) {
    const f = store.getFinding(mm[1]);
    const scope = reviewScope(store, req, f ? (store.getReview(f.reviewId)?.org ?? null) : null);
    if ("error" in scope) return void sendJson(res, scope.status, { error: scope.error });
    return f ? void sendJson(res, 200, f) : void sendJson(res, 404, { error: "not found" });
  }

  // Accepting or rejecting a finding is what the learning loop trains on, so the
  // decision has to belong to a real person in the workspace that owns it. The
  // name is taken from the session, never from the request body: a client that
  // can name anyone can attribute a rejection to a colleague.
  mm = /^\/api\/findings\/([^/]+)\/decision$/.exec(p);
  if (m === "POST" && mm) {
    const body = await readJson(req);
    const state = body.state as DecisionState;
    if (state !== "accepted" && state !== "rejected") {
      return void sendJson(res, 400, { error: "state must be accepted|rejected" });
    }
    const s = viewer(store, req);
    if (!s) return void sendJson(res, 401, { error: "authentication required" });
    const finding = store.getFinding(mm[1]);
    if (!finding) return void sendJson(res, 404, { error: "no such finding" });
    const review = store.getReview(finding.reviewId);
    if (review?.org !== s.org && !admin(store, s)) {
      return void sendJson(res, 403, { error: "forbidden: not a member of this organization" });
    }
    // These train what Cavix raises for everybody on the team, which is what the
    // reviewer role is for. A plain member can look.
    if (s.role === "member" && !admin(store, s)) {
      return void sendJson(res, 403, { error: "Your role can view findings. Ask an owner to make you a reviewer to accept or reject them." });
    }
    return void sendJson(res, 200, store.recordDecision(mm[1], state, s.email));
  }

  // The Learnings page: what THIS workspace has taught Cavix. Unscoped, it showed
  // other customers' decisions and their reviewers' email addresses, under a
  // heading claiming they were your team's.
  if (m === "GET" && p === "/api/decisions") {
    const s = viewer(store, req);
    if (!s) {
      // The learning loop reads this as a service, across every workspace.
      if (!internalAuthorized(req)) return void sendJson(res, 401, { error: "authentication required" });
      return void sendJson(res, 200, store.listDecisions());
    }
    if (admin(store, s)) return void sendJson(res, 200, store.listDecisions());
    const mine = new Set(store.listReviews(s.org, Number.MAX_SAFE_INTEGER).map((r) => r.id));
    return void sendJson(res, 200, store.listDecisions().filter((d) => mine.has(d.reviewId)));
  }

  // What those decisions actually changed, in this workspace's own numbers.
  //
  // The same object the orchestrator receives, so the Learnings page cannot
  // describe a calibration that differs from the one running on the pull
  // requests. That is the entire reason it is one function in the store rather
  // than a second derivation written for the UI.
  mm = /^\/api\/orgs\/([^/]+)\/calibration$/.exec(p);
  if (m === "GET" && mm) {
    const org = decodeURIComponent(mm[1]);
    const auth = requireOrgMember(store, req, res, org);
    if (!auth) return;
    return void sendJson(res, 200, store.calibration(org));
  }
  if (m === "GET" && p === "/api/feed/proven") return void sendJson(res, 200, store.provenFeed());

  sendJson(res, 404, { error: `no route for ${m} ${p}` });
}

// ---------------------------------------------------------------------------
// Auth guard
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// GitHub session credentials
// ---------------------------------------------------------------------------

/**
 * An access token GitHub will accept right now, or null if the user has to
 * reconnect.
 *
 * A GitHub App's user token lives 8 hours. Cavix uses one App for both sign-in
 * and installs, so every GitHub-backed page started failing with
 * "GitHub API /user → 401" a working day after sign-in, and the dashboard
 * reported it as a 502 as though GitHub were down. Renewing here, in the one
 * place every route reads the token from, keeps that invisible to the user:
 * they stay signed in for as long as the refresh token lives (six months).
 */
/** Expire the round-trip cookie. Every terminal path in the flow sends this. */
function clearStateCookie(): string {
  return `gh_state=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${cookieSecureAttr()}`;
}

/**
 * A post-connect destination, or undefined.
 *
 * Only a path on this site. An absolute URL here is an open redirect: GitHub
 * hands the value straight back and Cavix would forward somebody to it having
 * just proved they are signed in.
 */
function safeNext(value: string | null): string | undefined {
  if (!value) return undefined;
  // Browsers read a backslash as a slash, so "/\\evil.example" is "//evil.example".
  if (!/^\/(?![/\\])[^\\\s]*$/.test(value) || value.length > 500) return undefined;
  return value;
}

function sessionClaims(user: { id: string; email: string; org: string; role: Role }): {
  uid: string;
  email: string;
  org: string;
  role: Role;
} {
  return { uid: user.id, email: user.email, org: user.org, role: user.role };
}

/**
 * Make the store agree with GitHub about what Cavix may read.
 *
 * GitHub is the authority here and this is a full replacement for the given
 * workspace, not a merge: an installation the user can no longer see has been
 * removed, and leaving the row behind means Cavix keeps believing it can review
 * repositories it has been thrown out of.
 */
async function reconcileInstallations(
  store: Store,
  user: { org: string; githubLogin?: string },
  installs: gh.GitHubInstallation[],
  lists: RepoLists,
): Promise<void> {
  const org = user.org;
  const at = new Date().toISOString();
  const seen = new Set<number>();

  for (const i of installs) {
    seen.add(i.id);
    const known = store.getInstallation(i.id);
    // GitHub shows an installation to everybody who can reach one of its
    // repositories. A contractor signing in must not carry the company's
    // installation off to a workspace of their own, so it stays where it is
    // unless it is on the account of the person asking.
    if (
      known &&
      known.org !== org &&
      store.listTeam(known.org).length > 0 &&
      i.account.login.toLowerCase() !== user.githubLogin?.toLowerCase()
    ) {
      continue;
    }
    // A list GitHub failed to give keeps whatever was already known: a passing
    // API failure must not read as "this installation lost every repository".
    const list = lists.get(i.id);
    const repos = list
      ? list.map((r) => ({ id: repoId(r), fullName: r.full_name, private: r.private }))
      : (known?.repos ?? []);
    store.saveInstallation({
      id: i.id,
      org,
      accountLogin: i.account.login,
      accountId: i.account.id ?? 0,
      accountType: i.account.type === "User" ? "User" : "Organization",
      repositorySelection: i.repository_selection ?? "selected",
      htmlUrl: gh.configureUrl(i),
      suspended: !!i.suspended_at,
      repos,
      updatedAt: at,
    });
  }

  for (const stored of store.listInstallations(org)) {
    if (!seen.has(stored.id)) store.removeInstallation(stored.id);
  }
}

/** The repositories behind each installation. Null where GitHub did not answer. */
type RepoLists = Map<number, gh.GitHubRepo[] | null>;

/** Read every installation's repositories, a few at a time. */
async function loadRepoLists(token: string, installs: gh.GitHubInstallation[]): Promise<RepoLists> {
  const out: RepoLists = new Map();
  const queue = [...installs];
  const worker = async () => {
    for (let i = queue.shift(); i; i = queue.shift()) {
      out.set(i.id, await gh.getInstallationRepos(token, i.id).catch(() => null));
    }
  };
  await Promise.all(Array.from({ length: Math.min(5, installs.length) }, worker));
  return out;
}

/** Find or open the account behind a GitHub sign-in, and start a new one's trial. */
function openAccount(
  store: Store,
  who: { email: string; name: string; login: string; id?: number; verified: boolean; invite?: string },
): PublicUser {
  const { user, newWorkspace } = store.signInOAuth({
    email: who.email,
    name: who.name,
    org: who.login.toLowerCase(),
    provider: "github",
    login: who.login,
    verified: who.verified,
    ...(who.id ? { providerId: who.id } : {}),
    ...(who.invite ? { invite: who.invite } : {}),
  });
  // A trial belongs to a workspace, and it starts once. Joining somebody else's
  // does not restart theirs.
  if (newWorkspace && !store.getOrg(user.org)?.trialEndsAt) store.startTrial(user.org, 14);
  return who.invite ? store.acceptInvite(user.id, who.invite) : user;
}

/** The Cavix account for a fresh set of GitHub tokens. */
async function gitHubAccount(store: Store, tokens: gh.GitHubTokens, invite?: string): Promise<PublicUser> {
  const ghUser = await gh.getUser(tokens.accessToken);
  const primary = await gh.getPrimaryEmail(tokens.accessToken);
  // The fallback is fine; being SILENT about it was not.
  //
  // GitHub returns no email when the account has "Keep my email addresses
  // private" on, or when this authorization predates the `user:email` scope. The
  // account is then stored under the noreply address, which is a perfectly good
  // identifier and completely unlike the address the person believes they signed
  // up with. That mismatch is invisible: it surfaces weeks later as
  // `CAVIX_ADMIN_EMAILS` not working, with nothing anywhere to explain it. One
  // line here is the difference between a five-minute fix and an afternoon.
  const email = primary ?? `${ghUser.login}@users.noreply.github.com`;
  if (!primary) {
    log("warn", "GitHub did not return an email for this sign-in; using the noreply address", {
      login: ghUser.login,
      stored_email: email,
      why: "the account keeps its email private, or this authorization predates the user:email scope",
      effect:
        "this is the address CAVIX_ADMIN_EMAILS matches on. " +
        `Use it, or list "@${ghUser.login}" instead, which does not drift.`,
    });
  }
  const user = openAccount(store, {
    email,
    name: ghUser.name ?? ghUser.login,
    login: ghUser.login,
    verified: true,
    ...(ghUser.id ? { id: ghUser.id } : {}),
    ...(invite ? { invite } : {}),
  });
  store.setOAuthToken(user.id, tokens);
  return user;
}

/**
 * GitHub's numeric repository id, when the response carried one.
 *
 * Zero means the shape did not include it (the demo fixtures, an older API
 * response). A zero id is never used as a key, only stored, so it degrades to
 * the full name rather than colliding with another repository.
 */
function repoId(r: gh.GitHubRepo & { id?: number }): number {
  return typeof r.id === "number" ? r.id : 0;
}

async function liveGitHubToken(store: Store, userId: string): Promise<string | null> {
  // One renewal at a time per person. The dashboard asks several questions at
  // once, GitHub's refresh token works exactly once, and the loser of that race
  // used to delete the credential the winner had just saved: a working session
  // that asked somebody to reconnect for no reason they could see.
  const running = renewals.get(userId);
  if (running) return running;
  const mine = renewGitHubToken(store, userId).finally(() => renewals.delete(userId));
  renewals.set(userId, mine);
  return mine;
}

const renewals = new Map<string, Promise<string | null>>();

async function renewGitHubToken(store: Store, userId: string): Promise<string | null> {
  const tokens = store.getOAuthToken(userId);
  if (!tokens) return null;

  const expired = typeof tokens.expiresAt === "number" && tokens.expiresAt <= Date.now();
  if (!expired) return tokens.accessToken;
  // Expired with nothing to renew from (a classic OAuth App token, or one saved
  // before refresh support): it is spent, and only the user can fix that.
  if (!tokens.refreshToken || !gh.githubConfigured()) {
    store.clearOAuthToken(userId);
    return null;
  }
  try {
    const fresh = await gh.refreshTokens(tokens.refreshToken);
    // GitHub rotates the refresh token on use, so keep whichever it just gave us.
    store.setOAuthToken(userId, { ...fresh, refreshToken: fresh.refreshToken ?? tokens.refreshToken });
    return fresh.accessToken;
  } catch (err) {
    // GitHub being unreachable says nothing about the credential. Dropping it
    // over a timeout would sign somebody out of their repositories for good.
    if (!(err instanceof gh.GitHubAuthError)) throw err;
    // The refresh token is spent too (six months old, or the user uninstalled
    // the app). Forget it so the UI offers "Connect" instead of failing forever.
    store.clearOAuthToken(userId);
    return null;
  }
}

/**
 * Ask the user to reconnect, in the shape the dashboard knows how to render.
 *
 * Unless there is nothing to reconnect TO: a deployment with no GitHub App
 * configured cannot complete the flow, so offering the button would send the
 * user in a circle. Name the missing configuration instead, because on a
 * self-hosted Cavix the person reading this is the one who can fix it.
 */
function sendReconnect(res: http.ServerResponse, login?: string): void {
  if (!gh.githubConfigured()) {
    return void sendJson(res, 503, {
      error:
        "GitHub is not configured on this deployment. Set CAVIX_GITHUB_CLIENT_ID and " +
        "CAVIX_GITHUB_CLIENT_SECRET (or CAVIX_DEMO=true for sample data).",
    });
  }
  sendJson(res, 401, {
    error: login
      ? `Your GitHub connection for @${login} has expired. Reconnect to see your repositories.`
      : "Connect your GitHub account to see your repositories.",
    reconnect: true,
  });
}

/**
 * Report a failed GitHub call honestly.
 *
 * A rejected credential is the user's to fix and says so (and the dead token is
 * dropped, so the next page load offers Connect rather than failing the same way
 * again). Anything else really is GitHub being unavailable, and stays a 502.
 */
function sendGitHubError(
  res: http.ServerResponse,
  store: Store,
  userId: string,
  err: Error,
  login?: string,
): void {
  if (err instanceof gh.GitHubAuthError) {
    store.clearOAuthToken(userId);
    return void sendReconnect(res, login);
  }
  sendJson(res, 502, { error: `GitHub is not responding: ${err.message}` });
}

/**
 * Does this request carry the shared service token?
 *
 * False whenever no token is configured: a deployment that never set one has no
 * service identity to check against, and treating "no token" as "any token" is
 * how an internal API becomes a public one.
 */
function requireInternal(req: http.IncomingMessage, res: http.ServerResponse): boolean {
  if (!process.env.CAVIX_INTERNAL_TOKEN) {
    sendJson(res, 404, { error: "internal API disabled (set CAVIX_INTERNAL_TOKEN)" });
    return false;
  }
  if (internalAuthorized(req)) return true;
  sendJson(res, 401, { error: "unauthorized" });
  return false;
}

/**
 * Whoever runs this deployment: the service token, a platform admin, or anybody
 * at all on a local box that has no token and is not a real site.
 */
function operator(store: Store, req: http.IncomingMessage): boolean {
  return internalAuthorized(req) || admin(store, viewer(store, req)) || openLocalBox();
}

/** No service token AND demo mode: a laptop, never a deployment with a database. */
function openLocalBox(): boolean {
  return !process.env.CAVIX_INTERNAL_TOKEN && gh.demoEnabled();
}

/**
 * The signed-in person, as the store knows them now.
 *
 * The cookie says who they are and lives thirty days. What it once said about
 * their workspace and role is out of date the moment either changes, and trusting
 * it kept a removed admin an admin for a month.
 */
function viewer(store: Store, req: http.IncomingMessage): SessionPayload | null {
  const s = sessionFromRequest(req);
  if (!s) return null;
  const u = store.getUser(s.uid);
  if (!u) return null;
  if (u.sessionsValidAfter && s.exp - SESSION_TTL_MS < Date.parse(u.sessionsValidAfter)) return null;
  return { ...s, email: u.email, org: u.org, role: u.role };
}

function canManage(who: { role: string }): boolean {
  return who.role === "owner" || who.role === "admin";
}

function internalAuthorized(req: http.IncomingMessage): boolean {
  const token = process.env.CAVIX_INTERNAL_TOKEN;
  if (!token) return false;
  const bearer = (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
  return constantTimeEqual(bearer, token);
}

/**
 * May this request record a review against `org`?
 *
 * The orchestrator authenticates as a service (no human session exists when a
 * webhook-driven review finishes); a signed-in user may record against their own
 * workspace. A local box with no CAVIX_INTERNAL_TOKEN has no service identity to
 * check, so the endpoint stays open there rather than becoming impossible to call.
 */
function canWriteReview(store: Store, req: http.IncomingMessage, org: string): boolean {
  if (internalAuthorized(req)) return true;
  const s = viewer(store, req);
  if (s && s.org === org) return true;
  return openLocalBox();
}

const SEVERITIES = new Set(["critical", "high", "medium", "low", "info"]);

/**
 * Findings off the wire, narrowed to what is stored.
 *
 * Every field ends up on somebody's dashboard, and the numbers are added up. One
 * finding with no severity used to become a severity called "undefined" on the
 * Reports page, and stay there.
 */
function coerceFindings(value: unknown): Finding[] {
  if (!Array.isArray(value)) return [];
  const out: Finding[] = [];
  for (const raw of value.slice(0, 1000)) {
    if (typeof raw !== "object" || raw === null) continue;
    const f = raw as Record<string, unknown>;
    const text = (v: unknown, max: number, fallback = "") => (typeof v === "string" && v ? v.slice(0, max) : fallback);
    const line = Number(f.line);
    const finding: Finding = {
      ...(f as unknown as Finding),
      path: text(f.path, 1000, "unknown"),
      line: Number.isInteger(line) && line > 0 ? line : 1,
      severity: (SEVERITIES.has(String(f.severity)) ? f.severity : "info") as Finding["severity"],
      category: text(f.category, 60, "other") as Finding["category"],
      title: text(f.title, 500, "Untitled finding"),
      source: text(f.source, 60, "unknown") as Finding["source"],
      ...(f.agent === undefined ? {} : { agent: text(f.agent, 60) }),
    };
    // Absent stays absent. A made-up number would be averaged into the bars the
    // learning loop sets.
    if (typeof f.confidence === "number" && Number.isFinite(f.confidence)) {
      finding.confidence = Math.min(1, Math.max(0, f.confidence));
    } else {
      delete (finding as Partial<Finding>).confidence;
    }
    out.push(finding);
  }
  return out;
}

/** Which org's reviews a request may read, or why it may not read any. */
type ReviewScope = { org: string | undefined } | { error: string; status: number };

/**
 * Reviews carry findings from private repositories, so reading them is scoped to
 * the caller's own workspace. Platform admins (and the service token) may name
 * another org; nobody else can.
 */
/**
 * Is this session a platform admin?
 *
 * Resolves the ACCOUNT before asking, rather than trusting the session cookie
 * alone. The cookie carries an email; `CAVIX_ADMIN_EMAILS` may name a GitHub
 * login instead, and an email is not a stable identifier for a GitHub sign-in
 * (see `isPlatformAdmin`). Reading `s.email` alone is why listing a login in
 * that variable used to do nothing at all.
 *
 * Taking the store rather than the session's own copy also means a change of
 * identity takes effect on the next REQUEST rather than the next sign-in.
 *
 * The lookup is a Map hit, and every caller reads the store straight after.
 */
function admin(store: Store, s: { uid: string; email: string } | null): boolean {
  if (!s) return false;
  return isPlatformAdmin(s.email, store.getUser(s.uid)?.githubLogin);
}
function reviewScope(store: Store, req: http.IncomingMessage, requested: string | null): ReviewScope {
  const s = viewer(store, req);
  if (!s) {
    return internalAuthorized(req)
      ? { org: requested ?? undefined }
      : { error: "authentication required", status: 401 };
  }
  if (admin(store, s)) return { org: requested ?? undefined };
  if (requested && requested !== s.org) {
    return { error: "forbidden: not a member of this organization", status: 403 };
  }
  return { org: s.org };
}

/**
 * Accept a review link only if it is a plain https URL. The dashboard renders it
 * as an href, so `javascript:` and friends never get stored in the first place.
 */
function safeReviewUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const url = value.trim();
  if (url.length > 500 || !/^https:\/\/[^\s"'<>]+$/i.test(url)) return null;
  return url;
}

/** Require a valid session whose org matches `org` (and optionally a role). */
/**
 * Attach the human sentence to a review's attestation on the way out.
 *
 * Derived rather than stored: it is a pure function of the checks, and a stored
 * copy is a second version of the same claim that can drift from the evidence
 * underneath it. That drift is exactly what an auditor would catch.
 */
function withRetentionExplain<T extends { retention?: RetentionAttestation }>(review: T): T {
  if (!review.retention) return review;
  return { ...review, retention: { ...review.retention, explain: explainAttestation(review.retention) } };
}

/**
 * Narrow a retention attestation off the wire.
 *
 * An allow-list, and deliberately strict, because this record is kept for years
 * and handed to a customer's auditor. Anything the orchestrator did not promise
 * to send is dropped rather than stored forever: an artefact whose whole claim
 * is "we retained nothing" must not become the thing that retained a workspace
 * path because a future field was passed through without anyone looking.
 */
function coerceRetention(value: unknown): RetentionAttestation | null {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  const org = typeof v.org === "string" ? v.org : "";
  if (!org) return null;

  const checks: PurgeCheck[] = [];
  for (const raw of Array.isArray(v.checks) ? v.checks : []) {
    if (typeof raw !== "object" || raw === null) continue;
    const c = raw as Record<string, unknown>;
    const status = c.status;
    if (status !== "purged" && status !== "residual" && status !== "unverifiable") continue;
    checks.push({
      backend: String(c.backend ?? "unknown").slice(0, 40),
      check: String(c.check ?? "").slice(0, 300),
      status,
      ...(typeof c.residualCount === "number" && Number.isFinite(c.residualCount)
        ? { residualCount: Math.max(0, Math.round(c.residualCount)) }
        : {}),
    });
  }

  // The verdict is RECOMPUTED, never taken from the wire. A caller that could
  // assert "proven" over a set of checks that do not support it would be able to
  // manufacture the exact claim this artefact exists to make.
  return {
    org,
    at: typeof v.at === "string" && !Number.isNaN(Date.parse(v.at)) ? v.at : new Date().toISOString(),
    sandboxes: checks.length,
    checks,
    verdict: verdictOf(checks),
  };
}

/**
 * A signed-in member of this workspace, or a platform admin, for READ-ONLY
 * workspace data. Any role will do: everyone on a team can look at the reports.
 *
 * This existed only as two call sites and no definition, so
 * `GET /api/orgs/:org/analytics` threw a ReferenceError on every request and the
 * Reports page has been answering 500 since it shipped. It went unnoticed
 * because `services/control-plane` was missing from the tsconfig `include` list,
 * so `npx tsc --noEmit` never looked at this file. Both halves are fixed.
 */
function requireOrgMember(
  store: Store,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  org: string,
): SessionPayload | null {
  const s = viewer(store, req);
  if (!s) {
    sendJson(res, 401, { error: "authentication required" });
    return null;
  }
  if (s.org !== org && !admin(store, s)) {
    sendJson(res, 403, { error: "forbidden: not a member of this organization" });
    return null;
  }
  return s;
}

function requireOrg(
  store: Store,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  org: string,
  roles?: Role[],
): SessionPayload | null {
  const s = viewer(store, req);
  if (!s) {
    sendJson(res, 401, { error: "authentication required" });
    return null;
  }
  if (s.org !== org) {
    sendJson(res, 403, { error: "forbidden: not a member of this organization" });
    return null;
  }
  if (roles && !roles.includes(s.role as Role)) {
    sendJson(res, 403, { error: `forbidden: requires role ${roles.join(" or ")}` });
    return null;
  }
  return s;
}

// ---------------------------------------------------------------------------
// Static file serving
// ---------------------------------------------------------------------------

async function serveStatic(res: http.ServerResponse, urlPath: string): Promise<void> {
  // Client-side routes that should all return the dashboard shell.
  const appRoutes = new Set(["/app", "/dashboard"]);
  let rel = urlPath === "/" ? "/index.html" : urlPath;
  if (appRoutes.has(urlPath) || urlPath.startsWith("/app/")) rel = "/app.html";
  if (urlPath === "/login" || urlPath === "/signup") rel = "/login.html";
  if (urlPath === "/docs" || urlPath.startsWith("/docs/")) rel = "/docs.html";

  // Resolve safely inside PUBLIC_DIR (block path traversal).
  const resolved = path.join(PUBLIC_DIR, path.normalize(rel));
  if (!resolved.startsWith(PUBLIC_DIR + path.sep)) {
    return void sendText(res, 403, "forbidden");
  }
  try {
    const data = await readFile(resolved);
    const ext = path.extname(resolved);
    // Always revalidate: during active development a cached stylesheet/script makes
    // it look like "nothing changed". no-store guarantees the browser fetches fresh.
    res.writeHead(200, { "content-type": MIME[ext] ?? "application/octet-stream", "cache-control": "no-store, must-revalidate" });
    res.end(data);
  } catch {
    // SPA fallback: unknown non-file path → serve the marketing index.
    if (!path.extname(resolved)) {
      try {
        const data = await readFile(path.join(PUBLIC_DIR, "index.html"));
        res.writeHead(200, { "content-type": MIME[".html"] });
        return void res.end(data);
      } catch { /* fall through */ }
    }
    sendText(res, 404, "not found");
  }
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/** A request body the client sent wrong. Answered with its status, never a 500. */
class BodyError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    // Bytes, joined once at the end. Adding each chunk to a string decodes it on
    // its own, and a character that straddles two chunks comes out as two "�"s:
    // a finding titled in Japanese was stored damaged whenever it was long enough.
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    req.on("data", (c: Buffer) => {
      if (done) return;
      chunks.push(c);
      size += c.length;
      if (size > 5_000_000) {
        // Stop reading, rather than rejecting and then buffering the rest.
        done = true;
        req.pause();
        reject(new BodyError("body too large", 413));
      }
    });
    req.on("end", () => {
      if (done) return;
      done = true;
      const data = Buffer.concat(chunks).toString("utf8");
      if (!data.trim()) return resolve({});
      let parsed: unknown;
      try {
        parsed = JSON.parse(data);
      } catch {
        return reject(new BodyError("invalid JSON body", 400));
      }
      // `null`, an array or a bare string is valid JSON and not a body any route
      // can read fields off: `body.email` on null is a TypeError and a 500.
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return reject(new BodyError("the request body must be a JSON object", 400));
      }
      resolve(parsed as Record<string, unknown>);
    });
    req.on("error", (e) => {
      done = true;
      reject(e);
    });
  });
}

function sendJson(res: http.ServerResponse, code: number, obj: unknown): void {
  // Every JSON response passes through here, so this is the one place that sees
  // them all. Counting at each route would mean the next route added is the one
  // that is not counted.
  recordApi(code);
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify(obj));
}

function sendTooMany(res: http.ServerResponse, error: string): void {
  res.setHeader("retry-after", "900");
  sendJson(res, 429, { error });
}

/** An internal message, dressed for somebody reading it on a page. */
function sentence(message: string): string {
  return message.charAt(0).toUpperCase() + message.slice(1) + (/[.!?]$/.test(message) ? "" : ".");
}

function sendText(res: http.ServerResponse, code: number, text: string): void {
  res.writeHead(code, { "content-type": "text/plain; charset=utf-8" });
  res.end(text);
}

/** Public base URL for OAuth redirects — CAVIX_PUBLIC_URL, else inferred from the request. */
function baseUrl(req: http.IncomingMessage): string {
  const configured = gh.githubConfig().publicUrl;
  if (configured) return configured;
  const proto = (req.headers["x-forwarded-proto"] as string)?.split(",")[0]?.trim() || "http";
  const host = req.headers.host || "127.0.0.1:8088";
  return `${proto}://${host}`;
}
