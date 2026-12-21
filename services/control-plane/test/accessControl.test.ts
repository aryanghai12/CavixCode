import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  createControlPlane,
  InMemoryStore,
  parseCookies,
  startAutosave,
  type StoreSnapshot,
} from "@cavix/control-plane";
import { readJson } from "./http.ts";

// Who may do what. Every test here is a request that used to succeed and should
// not have, or one that quietly did the wrong thing to somebody else's data.

async function withServer(fn: (base: string, store: InMemoryStore) => Promise<void>) {
  const store = new InMemoryStore();
  const server = createControlPlane(store);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`, store);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

async function withEnv(env: Record<string, string>, fn: () => Promise<void>): Promise<void> {
  const before = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  try {
    await fn();
  } finally {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

const TOKEN = { CAVIX_INTERNAL_TOKEN: "s3cret" };
const service = { authorization: "Bearer s3cret" };
const LIVE = { CAVIX_DEMO: "false", CAVIX_GITHUB_CLIENT_ID: "iv1", CAVIX_GITHUB_CLIENT_SECRET: "shh" };

function send(base: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  return fetch(base + path, {
    method,
    redirect: "manual",
    headers: { "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
const cookieOf = (res: Response, name = "cavix_session") =>
  (res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`)) ?? "").split(";")[0];

async function signUp(base: string, org: string, email = `owner@${org}.test`, extra: object = {}) {
  const res = await send(base, "POST", "/api/auth/signup", { email, password: "password123", org, name: "N", ...extra });
  const body = await readJson(res);
  return { status: res.status, body, id: body.user?.id as string, headers: { cookie: cookieOf(res) } };
}

type Answers = Record<string, unknown>;

/** A stand-in for GitHub. Anything it is not told about is a 404. */
async function withGitHub(answers: Answers, fn: () => Promise<void>): Promise<void> {
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(String(input));
    if (!url.hostname.endsWith("github.com")) return real(input, init);
    const hit = answers[url.pathname];
    if (hit === undefined) return new Response("{}", { status: 404 });
    const body = typeof hit === "function" ? await (hit as (u: URL) => unknown)(url) : hit;
    return body instanceof Response ? body : Response.json(body);
  }) as typeof fetch;
  try {
    await fn();
  } finally {
    globalThis.fetch = real;
  }
}

/** Walk the browser through "Continue with GitHub". */
async function gitHubSignIn(base: string, query = "") {
  const start = await send(base, "GET", `/api/auth/github/start${query}`);
  const state = new URL(start.headers.get("location")!, base).searchParams.get("state")!;
  const res = await send(base, "GET", `/api/auth/github/callback?code=c&state=${state}`, undefined, {
    cookie: cookieOf(start, "gh_state"),
  });
  return { location: res.headers.get("location") ?? "", headers: { cookie: cookieOf(res) } };
}
const gitHubPerson = (): Answers => ({
  "/login/oauth/access_token": { access_token: "gho_x" },
  "/user": { id: 1, login: "octocat", name: "Octo", avatar_url: "" },
  "/user/emails": [{ email: "octo@example.com", primary: true, verified: true }],
  "/user/installations": { installations: [] },
  "/user/orgs": [],
});

// ---------- workspaces ----------

test("creating a workspace from outside needs the service token, and never replaces one", async () => {
  await withEnv(TOKEN, () =>
    withServer(async (base, store) => {
      assert.equal((await send(base, "POST", "/api/orgs", { name: "acme" })).status, 401);
      assert.equal((await send(base, "POST", "/api/orgs", { name: "acme", tier: "free" }, service)).status, 201);
      store.setSuspended("acme", true);
      assert.equal((await send(base, "POST", "/api/orgs", { name: "acme", tier: "paid" }, service)).status, 409);
      assert.equal(store.getOrg("acme")?.suspended, true, "an existing workspace keeps its plan and its suspension");
    }),
  );
});

test("a workspace's repositories, feed switch and findings are not public", async () => {
  await withEnv(TOKEN, () =>
    withServer(async (base, store) => {
      const acme = await signUp(base, "acme");
      const rival = await signUp(base, "rival");
      store.setTier("acme", "paid");
      store.createRepo("acme", "acme/secret-project");
      const review = store.saveReview({
        org: "acme",
        repo: "acme/secret-project",
        pr: 1,
        title: "t",
        findings: [
          { path: "a.ts", line: 1, severity: "high", category: "security", title: "leak", body: "", source: "llm", confidence: 0.9 },
        ],
      });
      const finding = `/api/findings/${review.findings[0].id}`;

      for (const [path, method, body] of [
        ["/api/orgs/acme/repos", "GET", undefined],
        ["/api/orgs/acme/repos", "POST", { name: "acme/x", platform: "gitlab" }],
        ["/api/orgs/acme/proven-feed", "POST", { optIn: true }],
        [finding, "GET", undefined],
      ] as const) {
        assert.equal((await send(base, method, path, body)).status, 401, `${method} ${path} signed out`);
        assert.equal((await send(base, method, path, body, rival.headers)).status, 403, `${method} ${path} as a rival`);
      }
      assert.equal((await send(base, "GET", finding, undefined, acme.headers)).status, 200);
      assert.equal(store.getOrg("acme")?.provenFeedOptIn, false);
    }),
  );
});

test("knowing a workspace's name does not get you into it; an invite does", async () => {
  await withServer(async (base, store) => {
    const owner = await signUp(base, "acme");
    for (const name of ["acme", "ACME"]) {
      const stranger = await signUp(base, name, `x-${name}@evil.test`);
      assert.equal(stranger.status, 409, name);
      assert.match(stranger.body.error, /invite link/);
    }

    const invite = await readJson(send(base, "POST", "/api/orgs/acme/invite", {}, owner.headers));
    const code = new URL(invite.url).searchParams.get("invite")!;
    assert.equal((await readJson(send(base, "GET", `/api/invites/${code}`))).org, "acme");

    const mate = await signUp(base, "ignored", "mate@acme.test", { invite: code });
    assert.equal(mate.status, 201);
    assert.equal(mate.body.user.org, "acme");
    assert.equal(mate.body.user.role, "reviewer");
    assert.equal((await send(base, "POST", "/api/orgs/acme/invite", {}, mate.headers)).status, 403);

    // A new link replaces the old one, which is how a leaked link is dealt with.
    await send(base, "POST", "/api/orgs/acme/invite", {}, owner.headers);
    assert.equal((await signUp(base, "x", "late@acme.test", { invite: code })).status, 400);
    assert.equal(store.listTeam("acme").length, 2);
  });
});

test("invites survive a restart, and expire", () => {
  const store = new InMemoryStore();
  store.createOrg("acme");
  const invite = store.createInvite("acme", "o@acme.test");
  const again = new InMemoryStore();
  again.restore(JSON.parse(JSON.stringify(store.snapshot())) as StoreSnapshot);
  assert.equal(again.getInvite(invite.code)?.org, "acme");
  again.restore({ ...store.snapshot(), invites: [{ ...invite, expiresAt: new Date(0).toISOString() }] });
  assert.equal(again.getInvite(invite.code), undefined);
});

test("an invited person with an empty workspace is moved; one with a real workspace is told why not", () => {
  const store = new InMemoryStore();
  store.createUser({ email: "o@acme.test", name: "O", password: "password123", org: "acme" });
  const code = store.createInvite("acme", "o").code;
  const early = store.createUser({ email: "e@x.test", name: "E", password: "password123", org: "early" });
  assert.equal(store.acceptInvite(early.id, code).org, "acme");
  assert.equal(store.getOrg("early"), undefined, "the empty workspace is not left behind for somebody else to claim");

  const busy = store.createUser({ email: "b@x.test", name: "B", password: "password123", org: "busy" });
  store.setApiKey("busy", "sk-real");
  assert.throws(() => store.acceptInvite(busy.id, code), /in use/);
  assert.equal(store.getUser(busy.id)?.org, "busy");
});

// ---------- roles ----------

test("a changed role takes effect on the next request, not at the next sign-in", async () => {
  await withServer(async (base, store) => {
    const owner = await signUp(base, "acme");
    const admin = store.createUser({ email: "a@acme.test", name: "A", password: "password123", org: "acme", role: "admin" });
    const login = await send(base, "POST", "/api/auth/login", { email: "a@acme.test", password: "password123" });
    const headers = { cookie: cookieOf(login) };
    const save = () => send(base, "PUT", "/api/orgs/acme/settings", { tone: "chill" }, headers);
    assert.equal((await save()).status, 200);

    await send(base, "POST", `/api/orgs/acme/team/${admin.id}/role`, { role: "member" }, owner.headers);
    assert.equal((await save()).status, 403);
    for (const [method, path, body] of [
      ["POST", "/api/orgs/acme/apikey", { apiKey: "sk-mine" }],
      ["POST", "/api/github/repos", { fullName: "cavix-labs/infra" }],
      ["DELETE", "/api/github/repos?fullName=cavix-labs/infra", undefined],
    ] as const) {
      assert.equal((await send(base, method, path, body, headers)).status, 403, path);
    }

    assert.equal((await send(base, "DELETE", `/api/orgs/acme/team/${admin.id}`, undefined, owner.headers)).status, 200);
    assert.equal((await send(base, "GET", "/api/auth/me", undefined, headers)).status, 401, "removed means signed out");
  });
});

test("only an owner makes owners, and a workspace always keeps one", async () => {
  await withServer(async (base, store) => {
    const owner = await signUp(base, "acme");
    const admin = store.createUser({ email: "a@acme.test", name: "A", password: "password123", org: "acme", role: "admin" });
    const login = await send(base, "POST", "/api/auth/login", { email: "a@acme.test", password: "password123" });
    const headers = { cookie: cookieOf(login) };
    const setRole = (id: string, role: string, h: Record<string, string>) =>
      send(base, "POST", `/api/orgs/acme/team/${id}/role`, { role }, h);

    assert.equal((await setRole(admin.id, "owner", headers)).status, 403, "an admin cannot promote themselves");
    assert.equal((await setRole(owner.id, "member", headers)).status, 403, "or depose the owner");
    assert.equal((await setRole(owner.id, "member", owner.headers)).status, 409, "the last owner cannot step down");
    assert.equal((await setRole(admin.id, "emperor", owner.headers)).status, 400);
    assert.equal((await setRole(admin.id, "owner", owner.headers)).status, 200);
    assert.equal((await setRole(owner.id, "member", owner.headers)).status, 200, "with a second owner they can");
  });
});

test("a member can look at findings and a reviewer can decide them", async () => {
  await withServer(async (base, store) => {
    await signUp(base, "acme");
    const who = store.createUser({ email: "m@acme.test", name: "M", password: "password123", org: "acme", role: "member" });
    const login = await send(base, "POST", "/api/auth/login", { email: "m@acme.test", password: "password123" });
    const headers = { cookie: cookieOf(login) };
    const id = store.saveReview({
      org: "acme",
      repo: "r",
      pr: 1,
      title: "t",
      findings: [{ path: "a", line: 1, severity: "low", category: "standards", title: "x", body: "", source: "llm", confidence: 0.5 }],
    }).findings[0].id;
    const decide = () => send(base, "POST", `/api/findings/${id}/decision`, { state: "accepted" }, headers);
    assert.equal((await decide()).status, 403);
    store.setRole("acme", who.id, "reviewer");
    assert.equal((await decide()).status, 200);
  });
});

// ---------- signing in ----------

test("guessing a password gets slower, and does not lock anybody else out", async () => {
  await withServer(async (base) => {
    await signUp(base, "acme");
    await signUp(base, "globex");
    const login = (email: string, password: string) => send(base, "POST", "/api/auth/login", { email, password });
    for (let i = 0; i < 10; i++) assert.equal((await login("owner@acme.test", `guess${i}`)).status, 401);
    const blocked = await login("owner@acme.test", "password123");
    assert.equal(blocked.status, 429);
    assert.ok(blocked.headers.get("retry-after"));
    assert.equal((await login("owner@globex.test", "password123")).status, 200);
  });
});

test("somebody who signed up with your email loses access when you arrive with GitHub", async () => {
  await withEnv(LIVE, () =>
    withServer(async (base, store) => {
      const squatter = await signUp(base, "trap", "octo@example.com");
      await withGitHub(gitHubPerson(), async () => {
        const mine = await gitHubSignIn(base);
        assert.equal((await send(base, "GET", "/api/auth/me", undefined, mine.headers)).status, 200);
      });
      assert.equal((await send(base, "GET", "/api/auth/me", undefined, squatter.headers)).status, 401);
      assert.equal(store.verifyLogin("octo@example.com", "password123"), null);
    }),
  );
});

test("a GitHub account is recognised by its id when the email or the login changes", () => {
  const store = new InMemoryStore();
  const base = { name: "O", org: "octocat", provider: "github" as const, verified: true, providerId: 7 };
  const first = store.signInOAuth({ ...base, email: "octo@example.com", login: "octocat" });
  assert.equal(first.newWorkspace, true);
  const hidden = store.signInOAuth({ ...base, email: "octocat@users.noreply.github.com", login: "octocat" });
  assert.equal(hidden.user.id, first.user.id);
  assert.equal(hidden.user.email, "octo@example.com", "a real address is not traded for the placeholder");
  const renamed = store.signInOAuth({ ...base, email: "new@example.com", login: "octo-renamed", org: "octo-renamed" });
  assert.equal(renamed.user.id, first.user.id);
  assert.equal(store.getUserByEmail("new@example.com")?.id, first.user.id);
  assert.equal(store.listOrgs().length, 1);
});

test("a GitHub login that matches somebody else's workspace opens its own, with its own trial", async () => {
  await withEnv(LIVE, () =>
    withServer(async (base, store) => {
      await signUp(base, "octocat", "someone@else.test");
      await withGitHub(gitHubPerson(), async () => void (await gitHubSignIn(base)));
      const me = store.getUserByEmail("octo@example.com")!;
      assert.equal(me.org, "octocat-2");
      assert.equal(me.role, "owner");
      assert.ok(store.getOrg("octocat-2")?.trialEndsAt);
      assert.equal(store.getOrg("octocat")?.trialEndsAt, undefined, "a stranger's trial is not started for them");
    }),
  );
});

test("an email GitHub has not verified is never used to find an account", async () => {
  await withEnv(LIVE, () =>
    withServer(async (base, store) => {
      const victim = await signUp(base, "acme", "ceo@acme.test");
      const person = gitHubPerson();
      person["/user/emails"] = [{ email: "ceo@acme.test", primary: true, verified: false }];
      await withGitHub(person, async () => void (await gitHubSignIn(base)));
      assert.equal(store.getUser(victim.id)?.githubLogin, undefined);
      assert.ok(store.getUserByEmail("octocat@users.noreply.github.com"));
    }),
  );
});

test("an invite carries through GitHub sign-in and joins the workspace", async () => {
  await withEnv(LIVE, () =>
    withServer(async (base, store) => {
      const owner = await signUp(base, "acme");
      const { url } = await readJson(send(base, "POST", "/api/orgs/acme/invite", {}, owner.headers));
      await withGitHub(gitHubPerson(), async () => {
        const res = await gitHubSignIn(base, `?invite=${new URL(url).searchParams.get("invite")}`);
        assert.equal(res.location, "/app", "a joiner is not sent to install an app that is already installed");
      });
      assert.equal(store.getUserByEmail("octo@example.com")?.org, "acme");
      assert.equal(store.getOrg("octocat"), undefined);
    }),
  );
});

test("the admin address cannot be claimed with a password where GitHub can prove it", async () => {
  await withEnv({ ...LIVE, CAVIX_ADMIN_EMAILS: "founder@cavix.test,@octocat" }, () =>
    withServer(async (base) => {
      assert.equal((await signUp(base, "x", "Founder@cavix.test")).status, 403);
    }),
  );
});

test("cancelling on GitHub's screen comes back to the login page with a reason", async () => {
  await withEnv(LIVE, () =>
    withServer(async (base) => {
      const start = await send(base, "GET", "/api/auth/github/start");
      const state = new URL(start.headers.get("location")!).searchParams.get("state");
      const res = await send(base, "GET", `/api/auth/github/callback?error=access_denied&state=${state}`, undefined, {
        cookie: cookieOf(start, "gh_state"),
      });
      assert.equal(res.headers.get("location"), "/login?error=github_denied");
    }),
  );
});

test("a place to go after signing in is only ever on this site", async () => {
  await withEnv(LIVE, () =>
    withServer(async (base, store) => {
      const next = async (v: string) => {
        const res = await send(base, "GET", `/api/auth/github/start?next=${encodeURIComponent(v)}`);
        return store.takeOAuthState(new URL(res.headers.get("location")!).searchParams.get("state")!)?.next;
      };
      assert.equal(await next("/app/repositories"), "/app/repositories");
      for (const evil of ["//evil.test", "/\\evil.test", "https://evil.test", "/\t/evil.test"]) {
        assert.equal(await next(evil), undefined, evil);
      }
    }),
  );
});

// ---------- repositories ----------

const INSTALLED: Answers = {
  "/user/installations": { installations: [{ id: 5, account: { login: "acme-co", id: 50, type: "Organization" } }] },
  "/user/installations/5/repositories": {
    repositories: [{ id: 500, name: "api", full_name: "acme-co/api", private: true, owner: { login: "acme-co" } }],
  },
};

test("a repository is switched on only when GitHub says this person can reach it", async () => {
  await withEnv(LIVE, () =>
    withServer(async (base, store) => {
      const who = await signUp(base, "acme");
      store.setTier("acme", "paid");
      store.setOAuthToken(who.id, { accessToken: "gho_x" });
      await withGitHub(INSTALLED, async () => {
        const enable = (fullName: string, isPrivate = true) =>
          send(base, "POST", "/api/github/repos", { fullName, private: isPrivate }, who.headers);
        assert.equal((await enable("victim/secret")).status, 403);
        assert.equal((await enable("acme-co/not-granted")).status, 403);
        assert.equal((await enable("Acme-Co/API", false)).status, 201);
      });
      assert.deepEqual(
        store.listRepos("acme").map((r) => [r.name, r.visibility]),
        [["acme-co/api", "private"]],
        "stored under GitHub's name and GitHub's visibility, not the ones the page sent",
      );

      // A second workspace is told, instead of being shown a switch that does nothing.
      const other = await signUp(base, "other");
      store.setTier("other", "paid");
      store.setOAuthToken(other.id, { accessToken: "gho_y" });
      await withGitHub(INSTALLED, async () => {
        const res = await send(base, "POST", "/api/github/repos", { fullName: "acme-co/api" }, other.headers);
        assert.equal(res.status, 403);
        assert.match((await readJson(res)).error, /already being reviewed/);
      });
    }),
  );
});

test("every page of a long list is read", async () => {
  await withEnv(LIVE, () =>
    withServer(async (base, store) => {
      const who = await signUp(base, "acme");
      store.setOAuthToken(who.id, { accessToken: "gho_x" });
      const all = Array.from({ length: 140 }, (_, i) => ({
        id: i + 1,
        name: `r${i}`,
        full_name: `acme-co/r${i}`,
        private: true,
        owner: { login: "acme-co" },
      }));
      const answers: Answers = {
        ...INSTALLED,
        "/user": { id: 1, login: "octocat", name: null, avatar_url: "" },
        "/user/orgs": [{ id: 50, login: "acme-co", avatar_url: "" }],
        "/user/installations/5/repositories": (u: URL) => {
          const page = Number(u.searchParams.get("page") ?? 1);
          return { repositories: all.slice((page - 1) * 100, page * 100) };
        },
      };
      await withGitHub(answers, async () => {
        const data = await readJson(send(base, "GET", "/api/github/installations", undefined, who.headers));
        assert.equal(data.orgs.find((o: { login: string }) => o.login === "acme-co").repos.length, 140);
      });
      assert.equal(store.getInstallation(5)?.repos.length, 140);
    }),
  );
});

test("two questions at once renew a GitHub credential once", async () => {
  await withEnv(LIVE, () =>
    withServer(async (base, store) => {
      const who = await signUp(base, "acme");
      store.setOAuthToken(who.id, { accessToken: "old", refreshToken: "once", expiresAt: 1 });
      let renewals = 0;
      const answers: Answers = {
        "/login/oauth/access_token": async () => {
          renewals++;
          await new Promise((r) => setTimeout(r, 20));
          return renewals === 1
            ? { access_token: "new", refresh_token: "next", expires_in: 28800 }
            : { error: "bad_refresh_token" };
        },
      };
      await withGitHub(answers, async () => {
        const status = () => readJson(send(base, "GET", "/api/github/status", undefined, who.headers));
        const all = await Promise.all([status(), status(), status()]);
        assert.deepEqual(all.map((s) => s.connected), [true, true, true]);
      });
      assert.equal(renewals, 1);
      assert.equal(store.getOAuthToken(who.id)?.accessToken, "new");
    }),
  );
});

test("GitHub being down does not cost anybody their connection", async () => {
  await withEnv(LIVE, () =>
    withServer(async (base, store) => {
      const who = await signUp(base, "acme");
      store.setOAuthToken(who.id, { accessToken: "old", refreshToken: "keep-me", expiresAt: 1 });
      await withGitHub({ "/login/oauth/access_token": () => new Response("down", { status: 503 }) }, async () => {
        assert.equal((await send(base, "GET", "/api/github/status", undefined, who.headers)).status, 502);
      });
      assert.equal(store.getOAuthToken(who.id)?.refreshToken, "keep-me");
    }),
  );
});

const change = (over: object) => ({
  installation_id: 5,
  action: "created",
  account_login: "acme-co",
  account_id: 50,
  account_type: "Organization",
  repository_selection: "selected",
  repositories: [{ id: 500, full_name: "acme-co/api", private: true }],
  updated_at: "2026-08-13T10:00:00Z",
  ...over,
});

test("a company's installation is not handed to a workspace that took its name", async () => {
  await withEnv(TOKEN, () =>
    withServer(async (base, store) => {
      await signUp(base, "acme-co", "stranger@evil.test");
      const res = await send(base, "POST", "/api/internal/github/installation", change({}), service);
      assert.equal(res.status, 202);
      assert.equal(store.listInstallations("acme-co").length, 0);
    }),
  );
});

test("a renamed account or repository goes on being reviewed, with its open findings", async () => {
  await withEnv(TOKEN, () =>
    withServer(async (base, store) => {
      const { user } = store.signInOAuth({ email: "o@x.test", name: "O", org: "o", provider: "github", login: "acme-co" });
      store.startTrial(user.org, 14);
      store.setRepoEnabled(user.org, "acme-co/api", true);
      store.savePrLedger(user.org, "acme-co/api", 3, { entries: [], reviewsUsed: 2 });
      const post = (body: object) => send(base, "POST", "/api/internal/github/installation", body, service);
      assert.equal((await post(change({}))).status, 200);

      await post(
        change({
          action: "renamed",
          account_login: "acme-inc",
          previous_login: "acme-co",
          repositories: undefined,
          updated_at: "2026-08-13T11:00:00Z",
        }),
      );
      assert.equal(store.lookupRepo("acme-inc/api")?.org, user.org);
      assert.equal(store.prLedger(user.org, "acme-inc/api", 3).reviewsUsed, 2);

      // The numeric id is what says the second is the first under a new name.
      const repo = (full_name: string) => [{ id: 500, full_name, private: true }];
      await post(change({ account_login: "acme-inc", repositories: repo("acme-inc/api"), updated_at: "2026-08-13T12:00:00Z" }));
      await post(
        change({ action: "added", added: repo("acme-inc/platform"), removed: [], updated_at: "2026-08-13T13:00:00Z" }),
      );
      assert.ok(store.lookupRepo("acme-inc/platform"));
      assert.equal(store.lookupRepo("acme-co/api"), null);
    }),
  );
});

// ---------- service to service ----------

test("the service may only write about repositories the named workspace has", async () => {
  await withEnv(TOKEN, () =>
    withServer(async (base, store) => {
      store.createOrg("acme");
      store.createOrg("globex");
      store.createRepo("globex", "globex/api");
      for (const [path, body] of [
        ["/api/internal/orgs/acme/pr-ledger?repo=globex/api&pr=1", { ledger: {} }],
        ["/api/internal/orgs/acme/graph", { repo: "globex/api", graph: {} }],
        ["/api/internal/orgs/acme/telemetry", { repo: "globex/api", runs: [] }],
      ] as const) {
        assert.equal((await send(base, "PUT", path, body, service)).status, 403, path);
        assert.equal((await send(base, "PUT", path.replace("acme", "globex"), body, service)).status, 200, path);
      }
    }),
  );
});

test("a review slot works for nested GitLab groups and three-part Azure names", async () => {
  await withEnv(TOKEN, () =>
    withServer(async (base) => {
      for (const repo of ["group/sub/team/app", "org/project/repo", "acme/api"]) {
        const path = `/api/internal/reviews/acme/${repo}/7/claim`;
        const res = await send(base, "POST", path, { runId: "r1", headSha: "a" }, service);
        assert.equal(res.status, 200, repo);
        assert.equal((await readJson(res)).decision, "claimed", repo);
      }
    }),
  );
});

test("the same repository name on two hosts is two repositories", async () => {
  await withEnv(TOKEN, () =>
    withServer(async (base, store) => {
      store.createOrg("one");
      store.createOrg("two");
      store.createRepo("one", "acme/api", { platform: "gitlab" });
      store.createRepo("two", "acme/api", { platform: "github" });
      const org = async (platform: string) => {
        const path = `/api/internal/repos/enabled?fullName=acme/api&platform=${platform}`;
        return (await readJson(send(base, "GET", path, undefined, service))).org;
      };
      assert.equal(await org("gitlab"), "one");
      assert.equal(await org("github"), "two");
      assert.equal(await org("azure-devops"), undefined);
    }),
  );
});

test("two reviews indexing different repositories both keep their work", () => {
  const store = new InMemoryStore();
  const graph = (repo: string) => ({
    v: 1,
    providers: [{ repo, kind: "http", key: repo, path: "p", line: 1 }],
    consumers: [[repo, []]],
  });
  store.saveOrgGraph("acme", "a/one", graph("a/one"));
  store.saveOrgGraph("acme", "a/two", graph("a/two")); // loaded before "one" was saved
  const saved = store.orgGraph("acme")?.graph as { providers: Array<{ repo: string }> };
  assert.deepEqual(saved.providers.map((p) => p.repo).sort(), ["a/one", "a/two"]);
});

// ---------- input ----------

test("a setting of the wrong shape is refused by name, and a partial one is merged", async () => {
  await withServer(async (base, store) => {
    const { headers } = await signUp(base, "acme");
    const put = (body: object) => send(base, "PUT", "/api/orgs/acme/settings", body, headers);
    for (const [body, field] of [
      [{ failOn: "critical" }, /failOn/],
      [{ failOn: ["severe"] }, /failOn/],
      [{ tone: "rude" }, /tone/],
      [{ llmProvider: "acme-ai" }, /llmProvider/],
      [{ llmModel: { id: "x" } }, /llmModel/],
      [{ autoReview: "yes" }, /autoReview/],
      [{ preMergeChecks: { rules: [{}] } }, /preMergeChecks\.rules/],
      [{ pathFilters: { include: "src" } }, /pathFilters\.include/],
    ] as const) {
      const res = await put(body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.match((await readJson(res)).error, field);
    }
    await put({ pathFilters: { include: ["src/**"] } });
    await put({ pathFilters: { exclude: ["dist/**"] }, apiKeyFingerprint: "forged" });
    assert.deepEqual(store.getSettings("acme").pathFilters, { include: ["src/**"], exclude: ["dist/**"] });
    assert.equal(store.getSettings("acme").apiKeyFingerprint, undefined);
  });
});

test("the admin console refuses numbers that are not numbers of anything", async () => {
  await withEnv({ CAVIX_ADMIN_EMAILS: "boss@cavix.test" }, () =>
    withServer(async (base, store) => {
      const { headers } = await signUp(base, "acme", "boss@cavix.test");
      const act = async (body: object) => (await send(base, "POST", "/api/admin/orgs/acme", body, headers)).status;
      assert.equal(await act({ trialDays: -5 }), 400);
      assert.equal(await act({ trialDays: 1e12 }), 400, "past the end of the calendar this threw");
      assert.equal(await act({ reviewsPerDay: -1, suspended: true }), 400);
      assert.equal(store.getOrg("acme")?.suspended, undefined, "a refused change applies none of itself");
      assert.equal(await act({ trialDays: 14, reviewsPerDay: 0 }), 200);
    }),
  );
});

test("a recorded review is checked before it is kept", async () => {
  await withServer(async (base) => {
    const { headers } = await signUp(base, "acme");
    assert.equal((await send(base, "POST", "/api/reviews", { org: "acme", repo: "r" }, headers)).status, 400);
    const review = {
      org: "acme",
      repo: "r",
      pr: 1,
      findings: [null, { title: "x", line: "<img src=x>", severity: "apocalyptic", confidence: "high" }],
    };
    const res = await send(base, "POST", "/api/reviews", review, headers);
    assert.equal(res.status, 201);
    const [f] = (await readJson(res)).findings;
    assert.deepEqual([f.line, f.severity, f.category, f.confidence], [1, "info", "other", undefined]);
  });
});

test("text that arrives in pieces is not damaged", async () => {
  await withServer(async (base, store) => {
    const { headers } = await signUp(base, "acme");
    const body = Buffer.from(JSON.stringify({ org: "acme", repo: "r", pr: 1, title: "修正する" }));
    const cut = body.indexOf(Buffer.from("修")) + 1; // inside a character
    await new Promise<void>((resolve, reject) => {
      const options = { method: "POST", headers: { ...headers, "content-type": "application/json" } };
      const req = http.request(base + "/api/reviews", options, (res) => {
        res.resume();
        res.on("end", resolve);
      });
      req.on("error", reject);
      req.write(body.subarray(0, cut));
      setTimeout(() => req.end(body.subarray(cut)), 30);
    });
    assert.equal(store.listReviews("acme")[0].title, "修正する");
  });
});

test("odd requests are the client's mistake, not a crash", async () => {
  assert.deepEqual(parseCookies("a=%; b=%20x"), { a: "%", b: " x" });
  await withServer(async (base) => {
    assert.equal((await send(base, "GET", "/api/orgs/%E0%A4%A/stats")).status, 400);
    const page = await send(base, "GET", "/app");
    assert.match(page.headers.get("content-security-policy") ?? "", /script-src 'self';/);
    assert.equal(page.headers.get("x-frame-options"), "DENY");
  });
});

test("stopping waits for the save already on its way, so an older copy cannot land last", async () => {
  const store = new InMemoryStore();
  store.createOrg("first");
  const landed: number[] = [];
  let slow = true;
  const persistence = {
    load: async () => null,
    save: async (s: StoreSnapshot) => {
      if (slow) {
        slow = false;
        await new Promise((r) => setTimeout(r, 40));
      }
      landed.push(s.orgs.length);
    },
    close: async () => {},
  };
  const autosave = startAutosave(store, persistence, { intervalMs: 5 });
  await new Promise((r) => setTimeout(r, 20));
  store.createOrg("second");
  await autosave.stop();
  assert.deepEqual(landed, [1, 2]);
});

test("coming back from GitHub's own settings page refreshes what Cavix can see", async () => {
  await withEnv(LIVE, () =>
    withServer(async (base, store) => {
      const who = await signUp(base, "acme");
      store.setOAuthToken(who.id, { accessToken: "gho_x" });
      const back = (headers = {}) => send(base, "GET", "/api/github/setup?installation_id=999&setup_action=update", undefined, headers);
      await withGitHub(INSTALLED, async () => {
        const res = await back(who.headers);
        assert.equal(res.headers.get("location"), "/app/repositories?connected=");
      });
      assert.deepEqual(store.listInstallations("acme").map((i) => i.id), [5], "what GitHub lists, not what the address claims");
      assert.match((await back()).headers.get("location") ?? "", /^\/login\?next=/);
    }),
  );
});
