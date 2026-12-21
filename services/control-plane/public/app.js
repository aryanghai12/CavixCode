// Cavix dashboard, a dependency-free single-page app over the control-plane API.
(function () {
  const $ = (id) => document.getElementById(id);
  const root = $("content");
  let me = null;       // current user
  let org = null;

  // ---------- tiny helpers ----------
  // The sidebar's open state lives in a class, which tells a sighted reader
  // everything and a screen reader nothing. Two places change it (the button
  // and every navigation), so both go through here rather than each remembering
  // to keep the attribute in step with the class.
  const setNav = (open) => {
    const btn = $("menuBtn");
    if (btn) btn.setAttribute("aria-expanded", open ? "true" : "false");
  };
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  // What this person may do. The server decides; this only keeps the page from
  // offering a button that will be refused.
  const canManage = () => me.role === "owner" || me.role === "admin";
  const canDecide = () => me.role !== "member" || me.platformAdmin;
  const ic = (n, c) => (window.icon ? window.icon(n, c) : "");
  async function api(path, opts) {
    const res = await fetch(path, Object.assign({ headers: { "content-type": "application/json" } }, opts));
    const data = res.status === 204 ? null : await res.json().catch(() => null);
    if (res.ok) return data;
    // An expired GitHub connection is not an expired session. It arrives as a
    // 401 too, so it has to be checked first: bouncing the user to /login over
    // it would sign them out of Cavix because GitHub timed them out.
    if (data && data.reconnect) {
      const err = new Error(data.error || "Reconnect your GitHub account.");
      err.reconnect = true;
      throw err;
    }
    if (res.status === 401) { location.href = "/login"; throw new Error("unauthorized"); }
    throw new Error((data && data.error) || `request failed (${res.status})`);
  }
  function toast(msg) {
    const t = $("toast");
    t.textContent = msg;
    t.classList.add("show");
    clearTimeout(toast._t);
    toast._t = setTimeout(() => t.classList.remove("show"), 2600);
  }
  const sevBadge = (s) => `<span class="badge badge-${esc(s)}">${esc(s)}</span>`;

  const VIEWS = {
    overview: { title: "Overview", crumb: "Your review activity at a glance", render: renderOverview },
    reviews: { title: "Reviews", crumb: "Findings from your pull requests, accept or reject to train Cavix", render: renderReviews },
    sample: { title: "Sample review", crumb: "Preview the review comment your settings produce", render: renderSample },
    repos: { title: "Repositories", crumb: "Connect GitHub and choose repos to review", render: renderRepos },
    reports: { title: "Reports", crumb: "ROI and quality across your workspace", render: renderReports },
    learnings: { title: "Learnings", crumb: "What Cavix has learned from your accept/reject decisions", render: renderLearnings },
    feed: { title: "Proven catches", crumb: "Publicly verified findings across the community", render: renderFeed },
    byok: { title: "AI & BYOK", crumb: "Bring your own AI key, Cavix never marks up tokens", render: renderByok },
    settings: { title: "Review settings", crumb: "How Cavix reviews your pull requests", render: renderSettings },
    integrations: { title: "Integrations", crumb: "Source control, chat and issue trackers", render: renderIntegrations },
    team: { title: "Team", crumb: "People in your workspace and their roles", render: renderTeam },
    billing: { title: "Plan & billing", crumb: "Your subscription and usage", render: renderBilling },
    admin: { title: "Admin console", crumb: "Founder controls, every org's tier, trial, limits & status", render: renderAdmin },
  };

  // ---------- boot ----------
  (async function boot() {
    try {
      const data = await api("/api/auth/me");
      me = data.user;
      org = me.org;
    } catch { location.href = "/login"; return; }

    $("userName").textContent = me.name;
    $("userOrg").textContent = `${me.org} · ${me.role}`;
    $("avatar").textContent = (me.name || me.email)[0].toUpperCase();
    if (me.platformAdmin) document.querySelectorAll(".admin-only").forEach((el) => el.classList.remove("hidden"));
    // Consistent SVG nav icons (view name maps 1:1 to an icon).
    if (window.icon) document.querySelectorAll(".nav-item").forEach((el) => { const s = el.querySelector(".ni-ico"); if (s) s.innerHTML = window.icon(el.dataset.view); });
    // Every button in a rendered view says what it does in data attributes and is
    // handled here. Nothing is ever written into an onclick: these pages are full
    // of names other people chose, and the site's own policy refuses inline
    // script anyway.
    root.addEventListener("click", (e) => {
      const to = e.target.closest("[data-go]");
      if (to) { e.preventDefault(); return go(to.dataset.go); }
      const el = e.target.closest("[data-act]");
      if (el && el.tagName !== "SELECT" && el.type !== "checkbox") ACTIONS[el.dataset.act]?.(el);
    });
    root.addEventListener("change", (e) => {
      const el = e.target.closest("[data-act]");
      if (el && (el.tagName === "SELECT" || el.type === "checkbox")) ACTIONS[el.dataset.act]?.(el);
    });

    $("logout").addEventListener("click", async () => { await api("/api/auth/logout", { method: "POST" }); location.href = "/"; });
    $("menuBtn").addEventListener("click", () => setNav($("sidebar").classList.toggle("open")));
    $("topAction").addEventListener("click", (e) => { e.preventDefault(); go("repos"); });

    document.querySelectorAll(".nav-item").forEach((el) => {
      // Reachable without a mouse.
      el.setAttribute("role", "button");
      el.tabIndex = 0;
      el.addEventListener("click", () => go(el.dataset.view));
      el.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); go(el.dataset.view); } });
    });
    window.addEventListener("hashchange", () => go(location.hash.slice(1) || "overview", true));

    // Returning from the GitHub App install flow. The server handles the real
    // callback at /api/github/setup and redirects here with a plain outcome, so
    // everything below is presentation and nothing here is trusted.
    const q = new URLSearchParams(location.search);
    if (q.has("connected") || q.has("pending") || q.has("installation_id") || q.get("setup_action") === "install") {
      const account = q.get("connected");
      const pending = q.get("pending");
      history.replaceState(null, "", "/app#repos");
      setTimeout(() => {
        if (pending) {
          // An org that requires an owner's approval. A real state with a real
          // answer: telling somebody nothing happened, when a request is sitting
          // in a queue, is how they conclude the product is broken.
          toast(`Install requested${pending && pending !== "1" ? ` for ${pending}` : ""}. An owner of that organization has to approve it before Cavix can read anything.`);
        } else {
          toast(q.has("connected") && !account ? "Your repository choices on GitHub are up to date." : account ? `Connected ${account}. Toggle the repositories you want reviewed.` : "Cavix installed. Toggle the repositories you want reviewed.");
        }
      }, 400);
      go("repos", true);
      return;
    }
    if (q.has("error")) {
      const err = q.get("error");
      history.replaceState(null, "", "/app#repos");
      const said = {
        github_state: "That GitHub link had expired. Try connecting again.",
        github_unconfigured: "GitHub is not set up on this deployment yet.",
        recovering: "Cavix is still starting up. Try again in a minute.",
      };
      setTimeout(() => toast(said[err] || `GitHub: ${err}`), 400);
      go("repos", true);
      return;
    }
    go(location.hash.slice(1) || "overview", true);
  })();

  function go(view, fromHash) {
    if (!VIEWS[view]) view = "overview";
    if (!fromHash && location.hash !== `#${view}`) { location.hash = view; return; } // hashchange brings us back
    document.querySelectorAll(".nav-item").forEach((el) => el.classList.toggle("active", el.dataset.view === view));
    $("viewTitle").textContent = VIEWS[view].title;
    $("viewCrumb").textContent = VIEWS[view].crumb;
    $("sidebar").classList.remove("open");
    setNav(false);
    // A fresh pane per visit, handed to the page that draws in it. One that is
    // slow to load then finishes into a pane nobody is looking at any more,
    // instead of over the page they moved on to.
    const content = document.createElement("div");
    content.style.display = "contents";
    content.innerHTML = `<div class="empty">Loading…</div>`;
    root.replaceChildren(content);
    VIEWS[view].render(content).catch((err) => {
      // Any page that needed GitHub and found the connection dead offers the way
      // back, rather than showing the raw API error it used to.
      content.innerHTML = err.reconnect ? connectHero(err.message) : `<div class="empty">${esc(err.message)}</div>`;
    });
  }

  // ---------- OVERVIEW ----------
  /**
   * Severity as labelled meters, not a five-colour chart.
   *
   * critical/high/medium/low/info forces red, orange and yellow next to each
   * other, and that trio cannot clear the normal-vision separation floor at any
   * stepping. So the name, the geometric mark (the same one the posted review
   * uses) and the count carry identity, and length carries magnitude.
   */
  const SEV_ROWS = [
    { key: "critical", mark: "●", color: "#F0857E" },
    { key: "high", mark: "●", color: "#E6B45F" },
    { key: "medium", mark: "○", color: "#C98500" },
    { key: "low", mark: "●", color: "#8FBCFF" },
    { key: "info", mark: "▫", color: "#7C93B5" },
  ];
  const severityMeters = (bySeverity) =>
    CavixCharts.meters(
      SEV_ROWS.map((r) => ({ label: r.key, mark: r.mark, color: r.color, value: bySeverity[r.key] || 0 })),
    );

  async function renderOverview(content) {
    const [s, a] = await Promise.all([
      api(`/api/orgs/${encodeURIComponent(org)}/stats`),
      api(`/api/orgs/${encodeURIComponent(org)}/analytics?days=30`),
    ]);

    content.innerHTML = `
      <div class="stat-grid">
        ${CavixCharts.tile("Reviews run", s.reviews, { note: "all time" })}
        ${CavixCharts.tile("Verified findings", s.verified, { note: "proven in a sandbox" })}
        ${CavixCharts.tile("Action rate", `${Math.round(s.actionRate * 100)}%`, {
          delta: a.actionRateTrend,
          unit: "pt",
          note: a.actionRateTrend ? "vs the previous fortnight" : "accepted of decided",
        })}
        ${CavixCharts.tile("Reviewer-hours saved", a.reviewerHoursSaved, { note: "last 30 days" })}
      </div>
      <div class="grid grid-2">
        <div class="panel">
          <div class="panel-head"><h2>Activity, last 30 days</h2></div>
          <div class="panel-body">${CavixCharts.trend(a.days)}</div>
        </div>
        <div class="panel">
          <div class="panel-head"><h2>Findings by severity</h2></div>
          <div class="panel-body">${severityMeters(s.bySeverity)}</div>
        </div>
      </div>
      <div class="panel">
        <div class="panel-head"><h2>Getting started</h2><span class="sub">${s.reposConnected} repositor${s.reposConnected === 1 ? "y" : "ies"} connected</span></div>
        <div class="panel-body">
          <div class="settings-row"><div><div class="sr-label">1 · Add your AI key (BYOK)</div><div class="sr-desc">Plug in your Claude, GPT, or Gemini key so reviews can run.</div></div><button class="btn btn-soft btn-sm" data-go="byok">Add key</button></div>
          <div class="settings-row"><div><div class="sr-label">2 · Connect a repository</div><div class="sr-desc">Point Cavix at a repo to start reviewing its pull requests.</div></div><button class="btn btn-soft btn-sm" data-go="repos">Connect repo</button></div>
          <div class="settings-row"><div><div class="sr-label">3 · Open a pull request</div><div class="sr-desc">Cavix reviews it automatically and posts a ✓/✗ check.</div></div><a class="btn btn-soft btn-sm" href="https://github.com" target="_blank">Open GitHub</a></div>
        </div>
      </div>`;
  }

  // ---------- REVIEWS ----------
  //
  // One card per reviewed pull request, newest first. Findings are ordered worst
  // first inside a card, the same order the PR comment uses, so the two surfaces
  // read the same way round.
  const SEV_RANK = { critical: 4, high: 3, medium: 2, low: 1, info: 0 };
  const rel = (iso) => {
    const mins = Math.round((Date.now() - Date.parse(iso)) / 60000);
    if (!Number.isFinite(mins)) return "";
    if (mins < 1) return "just now";
    if (mins < 60) return `${mins}m ago`;
    if (mins < 1440) return `${Math.round(mins / 60)}h ago`;
    if (mins < 20160) return `${Math.round(mins / 1440)}d ago`;
    return new Date(iso).toLocaleDateString();
  };

  /**
   * Stage 13, on the review card.
   *
   * Says what was MEASURED, not that all is well. "Zero retention: yes" is a
   * claim and a security review will ask what backs it, so the row names the
   * sandboxes, the backend and the check that ran, and an auditor can expand it
   * months later. A review with no attestation renders nothing rather than an
   * implied pass.
   */
  function retentionRow(a) {
    if (!a || typeof a !== "object") return "";
    const marks = { proven: ["●", "var(--green)"], partial: ["●", "var(--amber, #C99A2E)"], unverified: ["▫", "var(--text-dim)"], violated: ["●", "var(--red)"] };
    const [mark, colour] = marks[a.verdict] || marks.unverified;
    const checks = (a.checks || [])
      .map((c) => `<div class="t-faint" style="margin-top:4px">${esc(c.status)} · ${esc(c.backend)} · ${esc(c.check)}</div>`)
      .join("");
    return `<details class="finding" style="display:block">
      <summary style="cursor:pointer;display:flex;align-items:center;gap:10px">
        <b style="color:${colour}">${mark}</b>
        <span><b>Zero retention</b> <span class="t-faint">${esc(a.verdict)} · ${Number(a.sandboxes) || 0} sandbox${Number(a.sandboxes) === 1 ? "" : "es"}</span></span>
      </summary>
      <div style="padding:10px 0 0 28px">
        <div class="sr-desc">${esc(a.explain || "")}</div>
        ${checks}
        <div class="t-faint" style="margin-top:8px">Recorded ${esc(new Date(a.at).toLocaleString())}. This record names no file, path or code.</div>
      </div>
    </details>`;
  }

  async function renderReviews(content) {
    const reviews = await api(`/api/reviews?org=${encodeURIComponent(org)}`);
    if (!reviews.length) {
      content.innerHTML = `
        <div class="empty">
          <div class="big">●</div>
          <div><b>No reviews yet.</b></div>
          <div style="margin-top:6px">Connect a repository and open a pull request. Every review Cavix posts shows up here with its findings.</div>
          <div style="margin-top:16px"><button class="btn btn-soft btn-sm" data-go="repos">Connect a repository</button></div>
        </div>`;
      return;
    }

    content.innerHTML = reviews.map((r) => {
      const sorted = [...r.findings].sort(
        (a, b) => (SEV_RANK[b.severity] ?? 0) - (SEV_RANK[a.severity] ?? 0) || a.line - b.line,
      );
      const findings = sorted.map((f) => {
        const source = f.immutable ? `<span class="badge badge-policy">policy</span>` : `<span class="badge">${esc(f.source)}</span>`;
        const verified = f.verified ? `<span class="badge badge-verified">✓ verified</span>` : "";
        const decided = f.decision ? `<span class="decided ${esc(f.decision.state)}">${esc(f.decision.state)} by ${esc(f.decision.user)}</span>` : "";
        const actions = f.decision ? decided : !canDecide() ? "" : `
          <button class="btn btn-soft btn-sm" data-act="decide" data-id="${esc(f.id)}" data-state="accepted">Accept</button>
          <button class="btn btn-danger btn-sm" data-act="decide" data-id="${esc(f.id)}" data-state="rejected">Reject</button>`;
        return `<div class="finding" data-fid="${esc(f.id)}">
          ${sevBadge(f.severity)}
          <div class="f-body">
            <div class="f-title">${esc(f.title)}</div>
            <div class="f-loc">${esc(f.path)}:${Number(f.line)}</div>
            <div class="f-tags">${source}${verified}<span class="badge">${esc(f.category)}</span></div>
          </div>
          <div class="f-actions">${actions}</div>
        </div>`;
      }).join("");

      // A clean review is a result, not an empty card: say so rather than
      // showing a heading with nothing under it.
      const bodyHtml = findings || `<div class="finding"><span class="badge badge-verified">✓ clean</span>
        <div class="f-body"><div class="f-title">No issues found</div>
        <div class="f-loc">Cavix reviewed this pull request and had nothing to raise.</div></div></div>`;

      const verified = r.findings.filter((f) => f.verified).length;
      const meta = [
        `${r.findings.length} finding${r.findings.length === 1 ? "" : "s"}`,
        ...(verified ? [`${verified} verified in a sandbox`] : []),
        rel(r.createdAt),
      ].join(" · ");
      const title = `${esc(r.repo)} <span style="color:var(--text-faint)">#${Number(r.pr)}</span> ${esc(r.title)}`;
      // The pull request link: what the orchestrator sent, or, for rows recorded
      // before it sent one, the review link with its fragment removed (a review
      // URL is the pull request URL plus "#pullrequestreview-N").
      const prLink = r.prUrl || (r.url ? String(r.url).split("#")[0] : "");
      const actions = [
        prLink ? `<a class="btn btn-soft btn-sm" href="${esc(prLink)}" target="_blank" rel="noopener noreferrer">Open PR</a>` : "",
        r.url ? `<a class="btn btn-soft btn-sm" href="${esc(r.url)}" target="_blank" rel="noopener noreferrer">Open review</a>` : "",
      ].filter(Boolean).join(" ");

      return `<div class="review">
        <div class="review-head">
          <div>
            <div class="r-title">${prLink ? `<a href="${esc(prLink)}" target="_blank" rel="noopener noreferrer" style="color:inherit">${title}</a>` : title}</div>
            <div class="r-meta">${esc(meta)}</div>
          </div>
          ${actions || `<span class="badge">${esc(new Date(r.createdAt).toLocaleDateString())}</span>`}
        </div>${bodyHtml}${retentionRow(r.retention)}
      </div>`;
    }).join("");
  }

  async function decide(btn) {
    const { id, state } = btn.dataset;
    try {
      // The server attributes the decision to the signed-in session, so the
      // label here comes back from it rather than being guessed client-side.
      const updated = await api(`/api/findings/${id}/decision`, { method: "POST", body: JSON.stringify({ state }) });
      const row = btn.closest(".finding").querySelector(".f-actions");
      const who = (updated && updated.decision && updated.decision.user) || me.email;
      row.innerHTML = `<span class="decided ${esc(state)}">${esc(state)} by ${esc(who)}</span>`;
      toast(`Finding ${state}, Cavix will learn from this`);
    } catch (e) { toast(e.message); }
  }

  // ---------- SAMPLE REVIEW (live preview of the configured comments) ----------
  //
  // This has to match what the orchestrator's poster actually renders. If you
  // change the shape of the posted review, change it here too: a preview that
  // has drifted from reality is worse than no preview.
  //
  // Four surfaces, in the order a reader meets them: the summary in the pull
  // request description, the walkthrough comment, the review comment, and the
  // comments on the lines at fault.
  async function renderSample(content) {
    const s = await api(`/api/orgs/${encodeURIComponent(org)}/settings`);
    const rs = s.reviewSections || {};
    const pm = s.preMergeChecks || { enabled: false, rules: [] };
    // Compile status is needed here too: landing on this page directly must not
    // show a rule that cannot run as a passing check.
    if (pm.enabled && pm.rules.length) {
      settingsRules = [...pm.rules];
      await checkRuleCompilation();
    }
    const walkthroughText = {
      concise: "Refund flow refactor with Stripe retry handling.",
      detailed: "Refactors the refund flow and adds Stripe retry handling to the payments service. Refunds are issued against the original charge, and the webhook handler now accepts repeat deliveries of the same event.",
      educational: "Refactors the refund flow. Payment webhooks can be delivered more than once, so the handler has to be safe to run twice, which is what the new retry handling is for.",
      assertive: "Refactors the refund flow and adds Stripe retry handling. The refund path must stay safe to run twice.",
      chill: "Nice clean-up of the refund flow, with Stripe retries handled along the way.",
    };
    const explanation = {
      concise: "A repeat webhook delivery reaches this call again and issues a second refund.",
      detailed: "Stripe delivers a webhook again whenever the first attempt is slow to answer. Nothing here checks whether this refund was already issued, so the second delivery reaches the same call and the customer is refunded twice.",
      educational: "Webhooks are delivered at least once, not exactly once. An operation that moves money has to be idempotent: doing it twice must have the same effect as doing it once. This one is not, so a repeat delivery refunds the customer again.",
      assertive: "A repeat webhook delivery issues a second refund. Guard this before merging.",
      chill: "Heads up: if Stripe sends this webhook twice, the customer gets refunded twice. A small guard sorts it.",
    };
    const say = (t) => esc(t[s.tone] || t.concise);

    const card = (label, body) => `
      <div class="summary-card" style="margin-bottom:18px">
        <div class="sc-head"><span class="logo-mark" style="width:22px;height:22px;font-size:12px"><img class="lm-svg" src="/cavix-mark.svg?v=52" alt="" aria-hidden="true"></span><span class="who">cavix</span> <span class="badge">${label}</span> <span class="ago">preview</span></div>
        <div class="sc-body">${body}</div>
      </div>`;
    const fold = (title, body, open) =>
      `<details${open ? " open" : ""} style="margin:10px 0"><summary class="sr-desc" style="cursor:pointer">${title}</summary><div style="padding:10px 0 0 16px">${body}</div></details>`;

    const notes = `
      <ul class="sr-desc" style="line-height:1.9;margin-left:18px">
        <li><b>New features</b><ul style="margin-left:18px"><li>Refunds now handle repeat Stripe deliveries.</li></ul></li>
        <li><b>Tests</b><ul style="margin-left:18px"><li>Added a regression test for a retried refund.</li></ul></li>
      </ul>`;
    // Off, the summary moves into the walkthrough comment, folded.
    const descriptionCard = rs.summary && s.summaryInDescription
      ? card("pull request description", `<h4>Summary by Cavix</h4>${notes}`)
      : "";

    const walkthroughCard = card("walkthrough comment", `
      <h4>Walkthrough</h4><p>${say(walkthroughText)}</p>
      ${rs.changedFiles ? `<h4>Changes</h4>
        <table class="changes-table"><thead><tr><th>Cohort / File(s)</th><th>Summary</th></tr></thead><tbody>
          <tr><td><b>Refund flow</b><br><code>services/payments/refund.ts</code><br><code>services/payments/webhook.ts</code></td><td>Issues the refund against the original charge and accepts repeat deliveries.</td></tr>
          <tr><td><b>Tests</b><br><code>test/refund.test.ts</code></td><td>Covers a refund that is retried.</td></tr>
        </tbody></table>` : ""}
      ${rs.sequenceDiagram ? `<h4>Sequence Diagram(s)</h4><p class="t-faint">Stripe → webhook.ts → refund.ts → Stripe, drawn as a diagram. It appears only when the change crosses more than one file.</p>` : ""}
      ${rs.reviewEffort ? `<h4>Estimated code review effort</h4><p>🎯 3 (Moderate) | ⏱️ ~20 minutes</p>` : ""}
      <h4>Pre-merge checks</h4>${fold("✅ Passed checks (2)", `<div class="sr-desc">Title check · Description check</div>`)}
      ${rs.summary && !s.summaryInDescription ? fold("📝 Summary by Cavix", notes) : ""}`);

    // Your organization's rules, reported on the review itself. Three states,
    // not two: an unknown compile status means the answer has not arrived, and
    // showing that as a pass is the one thing a gate preview must never do.
    const gate = pm.enabled && pm.rules.length ? `
      <div class="premerge" style="margin:14px 0">
        <div class="pm-head"><div><b>Pre-merge checks</b> <span class="badge badge-policy">your org's rules</span></div>
          <span class="badge ${s.requestChangesOnFail ? "badge-high" : ""}">${s.requestChangesOnFail ? "a failure blocks merge" : "reporting only"}</span></div>
        ${pm.rules.slice(0, 4).map((r) => {
          const c = ruleCompile[r];
          const state = !c ? "pending" : c.ok ? "pass" : "skipped";
          const ico = { pending: "…", pass: "✓", skipped: "○" }[state];
          const sub = {
            pending: "checking whether this compiles into a check…",
            pass: "3 changed files scanned · pass",
            skipped: "does not compile into a check, it will not run",
          }[state];
          return `<div class="pm-row ${state === "pass" ? "pass" : ""}"><span class="pm-ico">${ico}</span><div class="pm-rule">${esc(r)}<div class="pm-sub">${sub}</div></div><span class="badge ${state === "pass" ? "badge-verified" : ""}">${state === "pending" ? "checking…" : state}</span></div>`;
        }).join("")}
      </div>` : "";

    const proof = rs.proof && s.verifyFindings ? fold("🔬 Execution proof: the bug reproduced in a sealed sandbox", `<div class="cc-proof"><span class="t-key">[repro]</span>     node --test refund.retry.test.mjs → <span class="t-bad">exit 1</span>  <span class="t-dim">bug reproduced</span>
<span class="t-key">[after-fix]</span> node --test refund.retry.test.mjs → <span class="t-ok">exit 0</span>  <span class="t-dim">suggested fix resolves it</span>
<span class="t-key">[suite]</span>     node --test                       → <span class="t-ok">exit 0</span>  <span class="t-dim">existing suite still green</span></div>`, true) : "";
    const blocks = s.requestChangesOnFail && (s.failOn || []).includes("high");
    const labels = `<div class="t-faint" style="margin-bottom:10px">⚠️ Potential issue | 🟠 Major${s.verifyFindings ? " | 🔬 Verified" : ""}</div>`;
    const finding = `${labels}<b>Refund can double-apply on retry.</b><p style="margin:8px 0">${say(explanation)}</p>${proof}`;

    const reviewCard = card("review comment", `
      <p><b>Actionable comments posted: 1</b></p>
      ${blocks ? `<div class="gh-alert warning"><div class="ga-title">Changes requested</div><div class="ga-body">1 high finding has to be resolved before this can merge.</div></div>` : ""}
      ${rs.inlineFindings ? "" : fold("⚠️ Review comments (1)", `<div class="t-faint" style="margin-bottom:8px"><code>services/payments/refund.ts</code> line 87</div>${finding}`, true)}
      ${gate}
      ${fold("🧹 Nitpick comments (1)", `<div class="sr-desc"><code>services/payments/refund.ts</code> line 12: duplicated retry constant.</div>`)}
      ${fold("🤖 Prompt for all review comments with AI agents", `<div class="sr-desc">Every finding as one instruction, ready to paste into a coding agent.</div>`)}
      <div class="gh-alert"><div class="ga-title">Fix with Cavix</div><div class="ga-body">Comment <code>@cavixcode fix</code> and Cavix opens a draft pull request that applies the suggested fix.</div></div>
      ${fold("📜 Review details", `<div class="sr-desc">Model, commits, files read, analysis run and what was verified.</div>`)}`);

    const inlineCard = rs.inlineFindings ? `
      <div class="cr-window">
        <div class="cr-head"><span class="fname">services/payments/refund.ts</span> <span class="pill-sm">line 87</span></div>
        <div class="cr-code">
<div class="cr-line del"><span class="ln">87</span><span class="k">  await</span> charge.<span class="f">refund</span>(amount)</div>
<div class="cr-line add"><span class="ln">87</span><span class="k">  if</span> (!refund.<span class="f">isSettled</span>(id)) <span class="k">await</span> charge.<span class="f">refund</span>(amount)</div>
        </div>
        <div class="cr-comment">
          <div class="cc-head"><span class="logo-mark" style="width:22px;height:22px;font-size:12px"><img class="lm-svg" src="/cavix-mark.svg?v=52" alt="" aria-hidden="true"></span><span class="cc-bot">cavix</span></div>
          <div class="cc-body">${finding}</div>
          ${fold("📝 Committable suggestion", `<div class="sr-desc">One click on GitHub and GitLab applies exactly the lines above.</div>`)}
          ${fold("🤖 Prompt for AI Agents", `<div class="sr-desc">This finding as an instruction for a coding agent.</div>`)}
        </div>
      </div>` : "";

    content.innerHTML = `
      <div class="panel"><div class="panel-body" style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">
        <div><div class="sr-label">This is what Cavix posts with your current settings</div><div class="sr-desc">The code is made up; the layout, sections and <b>${esc(s.tone)}</b> tone are yours. ${s.verifyFindings ? "Findings are run in a sandbox first, and one the code disproves is dropped." : "Verification is <b>off</b>, so findings post without being run first."}</div></div>
        <a class="btn btn-soft btn-sm" href="#settings">Edit structure &amp; tone</a>
      </div></div>
      <div style="max-width:860px">${descriptionCard}${walkthroughCard}${reviewCard}${inlineCard}</div>`;
  }

  // ---------- REPOS (GitHub App installations → per-repo enable toggles) ----------
  const GH_SVG = '<svg viewBox="0 0 16 16" width="16" height="16" fill="currentColor"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0016 8c0-4.42-3.58-8-8-8z"/></svg>';

  /**
   * The one way back from "we have no working GitHub credential", whether that
   * is a first-time connect or a token GitHub expired underneath us.
   */
  function connectHero(message) {
    return `
      <div class="panel"><div class="connect-hero">
        <div class="gh-badge">${GH_SVG}</div>
        <h2>Connect your GitHub account</h2>
        <p>${esc(message || "Sign in with GitHub to see your organizations and repositories, then enable reviews on the ones you choose, all from here.")}</p>
        <a class="btn btn-github" href="/api/auth/github/start">${GH_SVG} Continue with GitHub</a>
      </div></div>`;
  }

  async function renderRepos(content) {
    const status = await api(`/api/github/status`);

    // Real mode but no usable credential → prompt to connect (or reconnect).
    if (status.configured && !status.connected) {
      content.innerHTML = connectHero();
      return;
    }

    const data = await api(`/api/github/installations`);
    const connectedNote = data.demo ? `<span class="badge">demo data</span>` : `<span class="badge badge-verified">signed in as ${esc(status.login || "you")}</span>`;
    // Cavix's own route, never a github.com link. The route mints and stores the
    // state that ties the install GitHub sends back to this session.
    const connectUrl = data.connectUrl || "/api/github/connect";

    const orgCards = data.orgs.map((o) => {
      if (!o.installed) {
        return `<div class="panel">
          <div class="panel-head">
            <div class="ao-name"><span class="ao-av">${esc(o.login[0].toUpperCase())}</span><div>${esc(o.login)}${o.isUser ? " (you)" : ""}<div class="ao-meta">Cavix can't read anything here yet</div></div></div>
            <a class="btn btn-primary btn-sm" href="${esc(o.manageUrl || connectUrl)}">${GH_SVG} Choose repositories</a>
          </div>
        </div>`;
      }
      // "All repositories" and "3 of 47 selected" are different promises, and the
      // difference decides whether a repo created tomorrow gets reviewed.
      const scope = o.repositorySelection === "all"
        ? `all repositories, including ones added later`
        : `${o.repos.length} ${o.repos.length === 1 ? "repository" : "repositories"} selected`;
      const rows = o.unavailable ? `<div class="empty" style="padding:24px">GitHub did not answer for this account. Reload the page in a moment.</div>` : o.repos.length ? o.repos.map((r) => `
        <div class="repo-row">
          <div class="r-ico">${r.private ? ic("lock") : ic("repos")}</div>
          <div class="r-main">
            <div class="r-name">${esc(r.name)} <span class="badge">${r.private ? "private" : "public"}</span></div>
            <div class="r-desc">${esc(r.description || "No description")}</div>
          </div>
          ${r.language ? `<span class="r-lang">${esc(r.language)}</span>` : ""}
          <label class="switch"><input type="checkbox" aria-label="Review ${esc(r.fullName)}" data-act="toggleRepo" data-repo="${esc(r.fullName)}" data-private="${!!r.private}"${r.enabled ? " checked" : ""}${canManage() ? "" : " disabled"}><span class="slider"></span></label>
        </div>`).join("") : `<div class="empty" style="padding:24px">Cavix has access to no repositories here. <a href="${esc(o.manageUrl || connectUrl)}" target="_blank" rel="noopener">Choose repositories on GitHub ↗</a></div>`;
      return `<div class="panel">
        <div class="panel-head">
          <div class="ao-name"><span class="ao-av">${esc(o.login[0].toUpperCase())}</span><div>${esc(o.login)}${o.isUser ? " (you)" : ""}<div class="ao-meta">Cavix can read ${esc(scope)} &middot; ${o.repos.filter((r) => r.enabled).length} enabled for review</div></div></div>
          <a class="btn btn-soft btn-sm" href="${esc(o.manageUrl || connectUrl)}" target="_blank" rel="noopener">Change repositories ↗</a>
        </div>
        <div class="repo-list" style="border:none">${rows}</div>
      </div>`;
    }).join("");

    // Signed in and installed nowhere is its own state. It is NOT "connected",
    // and showing an empty list here is what made this look silently broken:
    // signing in grants Cavix your profile and no repository at all.
    const nothingInstalled = data.orgs.length > 0 && data.orgs.every((o) => !o.installed);
    const banner = nothingInstalled
      ? `<div class="panel"><div class="panel-body">
          <div class="sr-label">Cavix cannot read any repository yet</div>
          <div class="sr-desc">Signing in with GitHub identified you. It did not give Cavix access to any code. GitHub keeps those two things separate, so choosing repositories is a second, deliberate step.</div>
          <div style="margin-top:12px"><a class="btn btn-primary" href="${esc(connectUrl)}">${GH_SVG} Choose repositories</a></div>
        </div></div>`
      : "";

    content.innerHTML = `
      <div class="panel"><div class="panel-body" style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">
        <div><div class="sr-label">${GH_SVG} Your GitHub organizations</div><div class="sr-desc">Choose which repositories Cavix may read on GitHub, then toggle the ones it should review. Only enabled repositories are reviewed.</div></div>
        <div style="display:flex;gap:10px;align-items:center">${connectedNote}<a class="btn btn-primary btn-sm" href="${esc(connectUrl)}">${GH_SVG} Add repositories</a></div>
      </div></div>
      ${banner}
      ${orgCards || `<div class="empty" style="padding:40px">No organizations found.</div>`}`;
  }
  async function toggleRepo(el) {
    const fullName = el.dataset.repo;
    const on = el.checked;
    // One change at a time per switch, or a quick double click ends with the
    // switch showing one thing and Cavix doing the other.
    el.disabled = true;
    try {
      if (on) { await api(`/api/github/repos`, { method: "POST", body: JSON.stringify({ fullName, private: el.dataset.private === "true" }) }); toast(`Enabled ${fullName}`); }
      else { await api(`/api/github/repos?fullName=${encodeURIComponent(fullName)}`, { method: "DELETE" }); toast(`Disabled ${fullName}`); }
    } catch (e) { el.checked = !on; toast(e.message); }
    el.disabled = false;
  }

  // ---------- PROVEN FEED ----------
  async function renderFeed(content) {
    const feed = await api(`/api/feed/proven`);
    if (!feed.length) {
      content.innerHTML = `<div class="empty">No proven catches yet. Verified findings from opted-in public repositories appear here.</div>`;
      return;
    }
    content.innerHTML = `<div class="panel"><div class="panel-head"><h2>Proven catches</h2><span class="sub">Execution-verified findings, opted in by their owners</span></div>
      <table class="table"><thead><tr><th>Repository</th><th>Finding</th><th>Category</th><th>Severity</th><th>When</th></tr></thead><tbody>
      ${feed.map((f) => `<tr><td><b>${esc(f.org)}/${esc(f.repo)}</b></td><td>${esc(f.title)}</td><td><span class="badge">${esc(f.category)}</span></td><td>${sevBadge(f.severity)}</td><td style="color:var(--text-faint)">${new Date(f.at).toLocaleDateString()}</td></tr>`).join("")}
      </tbody></table></div>`;
  }

  // ---------- BYOK ----------
  const PROVIDERS = { anthropic: "Anthropic (Claude)", openai: "OpenAI (GPT)", google: "Google (Gemini)", selfhosted: "Self-hosted / open model" };
  const MODELS = {
    anthropic: ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-opus-5", "claude-opus-4-8", "claude-sonnet-4-6"],
    openai: ["gpt-5", "gpt-5-mini", "gpt-4.1", "gpt-4o", "o4-mini"],
    google: ["gemini-2.5-pro", "gemini-2.5-flash", "gemini-2.0-flash"],
    selfhosted: ["llama-3.1-70b-instruct", "qwen2.5-coder-32b", "deepseek-coder-v2", "mistral-large"],
  };
  // MODELS above is only the FALLBACK, used before a key is saved or if the
  // provider's listing endpoint is unreachable. The real list comes from the
  // provider and reflects what this specific key is entitled to call, so we
  // never offer a model that is retired or gated off the user's plan.
  let liveModels = null;   // [{id,label,contextWindow}] once loaded
  let liveNote = "";       // why the live list is unavailable, if it is

  function modelList(provider) {
    if (liveModels && liveModels.length) return liveModels;
    return (MODELS[provider] || []).map((id) => ({ id }));
  }
  function modelLabel(m) {
    const ctx = m.contextWindow ? ` · ${Math.round(m.contextWindow / 1000)}K ctx` : "";
    return m.label && m.label !== m.id ? `${m.label} (${m.id})${ctx}` : `${m.id}${ctx}`;
  }
  function modelOptions(provider, selected) {
    const list = modelList(provider);
    const known = list.map((m) => `<option value="${esc(m.id)}"${m.id === selected ? " selected" : ""}>${esc(modelLabel(m))}</option>`).join("");
    const isCustom = selected && !list.some((m) => m.id === selected);
    return known + `<option value="__custom__"${isCustom ? " selected" : ""}>Custom…</option>`;
  }
  /** Ask the server which models this org's key can actually use. */
  async function loadModels(provider) {
    liveModels = null; liveNote = "";
    try {
      const r = await api(`/api/orgs/${encodeURIComponent(org)}/models?provider=${encodeURIComponent(provider)}`);
      if (r.source === "live" && r.models.length) liveModels = r.models;
      else liveNote = r.reason || "";
    } catch (e) { liveNote = e.message; }
  }
  function modelsHint(provider) {
    if (liveModels) return `<span class="badge badge-verified">${liveModels.length} available on your key</span>`;
    if (liveNote) return `<span class="sr-desc">Showing the built-in list. ${esc(liveNote)}</span>`;
    return `<span class="sr-desc">Save an API key to see the models it unlocks.</span>`;
  }
  async function renderByok(content) {
    const s = await api(`/api/orgs/${encodeURIComponent(org)}/settings`);
    await loadModels(s.llmProvider);
    const status = s.apiKeyFingerprint
      ? `<div class="key-box"><code>${esc(s.apiKeyFingerprint)}</code><span class="badge badge-verified">active</span></div>
         <div class="sr-desc" style="margin-top:8px">Set ${s.apiKeySetAt ? new Date(s.apiKeySetAt).toLocaleString() : ""}. Your key is encrypted at rest (AES-256-GCM) and never shown again.</div>`
      : `<div class="sr-desc">No key yet. Add one so Cavix can run reviews with your own AI account.</div>`;
    const customModel = !modelList(s.llmProvider).some((m) => m.id === s.llmModel);

    content.innerHTML = `
      <div class="panel">
        <div class="panel-head"><h2>AI provider &amp; model</h2><span class="sub">Model-agnostic, switch anytime</span></div>
        <div class="panel-body">
          <div class="grid grid-2" style="gap:16px">
            <div class="field" style="margin:0"><label>Provider</label><select id="provider">${Object.entries(PROVIDERS).map(([v, l]) => `<option value="${v}"${v === s.llmProvider ? " selected" : ""}>${l}</option>`).join("")}</select></div>
            <div class="field" style="margin:0"><label>Model</label><select id="model">${modelOptions(s.llmProvider, s.llmModel)}</select></div>
          </div>
          <div id="modelsHint" style="margin-top:10px">${modelsHint(s.llmProvider)}</div>
          <div class="field" id="customWrap" style="margin:14px 0 0;${customModel ? "" : "display:none"}"><label>Custom model id</label><input id="customModel" value="${customModel ? esc(s.llmModel) : ""}" placeholder="your-model-id"></div>
          <button class="btn btn-primary btn-sm" id="saveModel" style="margin-top:16px">Save provider &amp; model</button>
        </div>
      </div>
      <div class="panel">
        <div class="panel-head"><h2>API key (BYOK)</h2><span class="sub">Encrypted at rest · only a fingerprint is ever displayed</span></div>
        <div class="panel-body">
          <div style="margin-bottom:16px">${status}</div>
          <div class="field" style="margin:0"><label>Paste a new key</label><input id="apiKey" type="password" placeholder="sk-ant-… / sk-… / your model token"></div>
          <button class="btn btn-primary btn-sm" id="saveKey" style="margin-top:14px">Save key securely</button>
          <p class="sr-desc" style="margin-top:14px">Cavix never logs your key and never marks up tokens, you pay your AI provider directly. For air-gapped installs, choose <b>Self-hosted</b> and your in-cluster model is used with zero outbound calls.</p>
        </div>
      </div>`;

    if (!canManage()) return readOnly(content, "Only an owner or admin can change the provider, model or key.");
    const providerSel = $("provider"), modelSel = $("model");
    providerSel.addEventListener("change", async () => {
      $("modelsHint").innerHTML = `<span class="sr-desc">Checking which models your key can use…</span>`;
      const provider = providerSel.value;
      await loadModels(provider);
      if (providerSel.value !== provider) return; // changed again while this loaded
      const first = modelList(provider)[0];
      modelSel.innerHTML = modelOptions(providerSel.value, first && first.id);
      $("modelsHint").innerHTML = modelsHint(providerSel.value);
      toggleCustom();
    });
    modelSel.addEventListener("change", toggleCustom);
    function toggleCustom() { $("customWrap").style.display = modelSel.value === "__custom__" ? "" : "none"; }

    $("saveModel").addEventListener("click", async () => {
      const model = modelSel.value === "__custom__" ? $("customModel").value.trim() : modelSel.value;
      if (!model) return toast("Enter a model id");
      try { await api(`/api/orgs/${encodeURIComponent(org)}/settings`, { method: "PUT", body: JSON.stringify({ llmProvider: providerSel.value, llmModel: model }) }); toast("Provider & model saved"); }
      catch (e) { toast(e.message); }
    });
    $("saveKey").addEventListener("click", async () => {
      const key = $("apiKey").value.trim();
      if (!key) return toast("Paste a key first");
      try { await api(`/api/orgs/${encodeURIComponent(org)}/apikey`, { method: "POST", body: JSON.stringify({ apiKey: key }) }); toast("Key saved securely"); go("byok"); }
      catch (e) { toast(e.message); }
    });
  }

  // ---------- REVIEW SETTINGS ----------
  async function renderSettings(content) {
    const s = await api(`/api/orgs/${encodeURIComponent(org)}/settings`);
    const toggle = (key, label, desc, checked) => `
      <div class="settings-row"><div><div class="sr-label">${label}</div><div class="sr-desc">${desc}</div></div>
      <label class="switch"><input type="checkbox" data-key="${key}"${checked ? " checked" : ""}><span class="slider"></span></label></div>`;
    const sevChecks = ["critical", "high", "medium", "low"].map((sev) =>
      `<label style="display:inline-flex;align-items:center;gap:6px;margin-right:14px"><input type="checkbox" class="failOn" value="${sev}"${s.failOn.includes(sev) ? " checked" : ""}> ${sevBadge(sev)}</label>`).join("");

    const tones = [["concise", "Concise, short and to the point"], ["detailed", "Detailed, thorough explanations"], ["educational", "Educational, teaches the why"], ["assertive", "Assertive, direct and prescriptive"], ["chill", "Chill, friendly, nits downplayed"]];
    const pm = s.preMergeChecks || { enabled: false, rules: [] };
    const pf = s.pathFilters || { include: [], exclude: [] };
    const rs = s.reviewSections || {};
    settingsRules = [...(pm.rules || [])];
    const rsToggle = (key, label, desc) => `
      <div class="settings-row"><div><div class="sr-label">${label}</div><div class="sr-desc">${desc}</div></div>
      <label class="switch"><input type="checkbox" data-rs="${key}"${rs[key] ? " checked" : ""}><span class="slider"></span></label></div>`;
    // How many reviews one pull request may receive.
    //
    // Rendered from what the API says about THIS workspace rather than from a
    // tier guessed on the page. On free the number is a fixed property of the
    // tier and the input is locked with the reason, because a box you can type
    // into that refuses to save is worse than one that is plainly not yours.
    const prLimitRow = (b) => {
      if (!b) return "";
      const desc = b.raisable
        ? "After this many reviews Cavix stops reviewing the pull request. The check keeps whatever the last review concluded, so nothing is cleared by running out."
        : `Fixed at ${b.limit} on the free tier and not changeable here. Cavix stops reviewing a pull request after that; the check keeps whatever the last review concluded, so nothing is cleared by running out. Upgrade to set your own.`;
      const control = b.raisable
        ? `<input id="prLimit" type="number" min="1" max="1000" value="${b.limit}" style="width:110px">`
        : `<span class="badge">${b.limit} per pull request</span>`;
      return `<div class="settings-row" style="border-bottom:none"><div><div class="sr-label">Reviews per pull request${b.raisable ? "" : ` <span class="badge">free tier</span>`}</div><div class="sr-desc">${desc}</div></div><div>${control}</div></div>`;
    };
    // Not built yet. Showing a live switch for these would promise something the
    // review does not do, so they are marked and disabled until they are real.
    const rsSoon = (label, desc) => `
      <div class="settings-row" style="opacity:.55"><div><div class="sr-label">${label} <span class="badge">soon</span></div><div class="sr-desc">${desc}</div></div>
      <label class="switch"><input type="checkbox" disabled><span class="slider"></span></label></div>`;

    content.innerHTML = `
      <div class="panel">
        <div class="panel-head"><h2>Automation</h2><span class="sub">A <code>.cavix.yaml</code> in a repository overrides these for that repository</span></div>
        <div class="panel-body" style="padding-top:6px">
          ${toggle("autoReview", "Auto-review pull requests", "Review automatically on open and every push.", s.autoReview)}
          ${toggle("reviewDraftPRs", "Review draft PRs", "Also review pull requests still marked as draft.", s.reviewDraftPRs)}
          <div class="settings-row"><div><div class="sr-label">Air-gapped mode</div><div class="sr-desc">Whether this Cavix deployment can reach the internet at all. Set by whoever runs the service, not from here: it is enforced by the gateway's egress guard and a network policy, both of which apply to the whole process. A switch on this page could only ever disagree with them.</div></div>
            <span class="badge${s.airgapped ? " badge-verified" : ""}">${s.airgapped ? "air-gapped" : "standard"}</span></div>
        </div>
      </div>
      <div class="panel">
        <div class="panel-head"><div><h2>Proof &amp; placement</h2><span class="sub">What Cavix does before it speaks, and where it speaks</span></div></div>
        <div class="panel-body" style="padding-top:6px">
          ${toggle("verifyFindings", "Execution-grounded verification", "Reproduce each significant finding by running your code in a sealed, network-less sandbox before posting it, and drop the ones that don't reproduce. Turning this off is faster and cheaper, but every finding becomes a claim instead of a fact.", s.verifyFindings)}
          ${toggle("summaryInDescription", "Put the summary in the PR description", "A short list of what the change brings is written into the pull request description, below whatever the author wrote. Off keeps it in the walkthrough comment instead.", s.summaryInDescription)}
        </div>
      </div>
      <div class="panel">
        <div class="panel-head"><h2>Tone &amp; merge gate</h2></div>
        <div class="panel-body">
          <div class="settings-row"><div><div class="sr-label">Comment tone</div><div class="sr-desc">How Cavix writes its comments.</div></div>
            <select id="tone" style="min-width:280px">${tones.map(([v, l]) => `<option value="${v}"${s.tone === v ? " selected" : ""}>${l}</option>`).join("")}</select></div>
          ${toggle("requestChangesOnFail", "Let Cavix request changes", "When something below fails, post the review as <b>Request changes</b> instead of a comment, which blocks merge on a protected branch. Off by default, Cavix never blocks your team unless you say so.", s.requestChangesOnFail)}
          <div class="settings-row"><div><div class="sr-label">Blocking severities</div><div class="sr-desc">Which severities count as a failure. Only applies while "request changes" is on.</div></div>
            <div>${sevChecks}</div></div>
          ${prLimitRow(s.prBudget)}
        </div>
      </div>
      <div class="panel">
        <div class="panel-head"><div><h2>Review comment structure</h2><span class="sub">What the posted PR review includes</span></div><a class="btn btn-soft btn-sm" data-go="sample">Preview</a></div>
        <div class="panel-body" style="padding-top:6px">
          ${rsToggle("summary", "Summary", "A plain-English list of what the change brings.")}
          ${rsToggle("changedFiles", "Changed-files table", "The changed files grouped by purpose, one line on each group, in the walkthrough comment.")}
          ${rsToggle("reviewEffort", "Review effort", "A 1 to 5 estimate, with minutes, of how long a person will need to review the change.")}
          ${rsToggle("inlineFindings", "Inline findings", "Line-level comments with severity and one-click suggestions. Off moves every explanation into the review comment instead.")}
          ${rsToggle("proof", "Verification proof", "The sandbox transcript, commands and exit codes, that proves a verified finding.")}
          ${rsToggle("sequenceDiagram", "Call-flow diagram", "A Mermaid sequence diagram of the call path your change sits on, drawn in the walkthrough comment. Only appears when the change crosses more than one file, because a sequence diagram of one file is a list.")}
          ${rsSoon("Labels &amp; linked issues", "Auto labels and linked tickets (Jira / Linear).")}
        </div>
      </div>
      <div class="panel">
        <div class="panel-head"><div><h2>Path filters</h2><span class="sub">Which files Cavix reviews</span></div></div>
        <div class="panel-body">
          <div class="settings-row" style="align-items:flex-start"><div style="flex:1">
            <div class="sr-label">Include</div><div class="sr-desc">If set, only these globs are reviewed. Leave empty to review everything.</div>
            <div class="chips" id="pfIncList" style="margin-top:12px"></div>
            <div class="chip-input"><input id="pfIncInput" placeholder="src/**"><button class="btn btn-soft" id="pfIncAdd">Add</button></div>
          </div></div>
          <div class="settings-row" style="align-items:flex-start;border-bottom:none"><div style="flex:1">
            <div class="sr-label">Exclude</div><div class="sr-desc">These globs are always skipped.</div>
            <div class="chips" id="pfExcList" style="margin-top:12px"></div>
            <div class="chip-input"><input id="pfExcInput" placeholder="**/*.min.js"><button class="btn btn-soft" id="pfExcAdd">Add</button></div>
          </div></div>
        </div>
      </div>
      <div class="panel">
        <div class="panel-head"><div><h2>Pre-merge checks</h2><span class="sub">Optional gate · off by default</span></div>
          <label class="switch"><input type="checkbox" id="pmEnabled"${pm.enabled ? " checked" : ""}><span class="slider"></span></label></div>
        <div class="panel-body">
          <p class="sr-desc" style="margin-bottom:16px">Write rules in plain English. Each one is compiled into a deterministic check that runs over the files a pull request changes, no model gets a vote on whether it passed. Cavix tells you below whether a rule compiled, because a rule that silently never runs is worse than no rule.</p>
          <div id="rulesList"></div>
          <div class="chip-input"><input id="ruleInput" placeholder="e.g. Every new endpoint must have an authentication check"><button class="btn btn-primary" id="addRule">Add rule</button></div>
          <details style="margin-top:16px"><summary class="sr-desc" style="cursor:pointer">Rule shapes Cavix can compile today</summary>
            <ul class="sr-desc" style="margin:10px 0 0 18px;line-height:1.9">
              <li>Every new endpoint must have an authentication check</li>
              <li>Disallow calls to <code>console.log</code></li>
              <li>Ban the <code>request</code> module / package</li>
              <li>No TODO or FIXME markers in committed code</li>
              <li>Files must be under 500 lines</li>
              <li>Every file requires a license header</li>
            </ul>
          </details>
        </div>
      </div>
      <button class="btn btn-primary" id="saveSettings">Save settings</button>`;

    if (!canManage()) readOnly(content, "Only an owner or admin can change these settings.");
    pfInc = [...(pf.include || [])]; pfExc = [...(pf.exclude || [])]; settingsRules = [...(pm.rules || [])];
    repaintSettings();
    checkRuleCompilation();
    const addFrom = (inputId, arr) => { const v = $(inputId).value.trim(); if (!v) return; arr.push(v); $(inputId).value = ""; repaintSettings(); if (arr === settingsRules) checkRuleCompilation(); };
    $("pfIncAdd").addEventListener("click", () => addFrom("pfIncInput", pfInc));
    $("pfExcAdd").addEventListener("click", () => addFrom("pfExcInput", pfExc));
    $("addRule").addEventListener("click", () => addFrom("ruleInput", settingsRules));
    [["pfIncInput", "pfIncAdd"], ["pfExcInput", "pfExcAdd"], ["ruleInput", "addRule"]].forEach(([inp, btn]) =>
      $(inp).addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); $(btn).click(); } }));

    $("saveSettings").addEventListener("click", async () => {
      // Start from what is stored so the not-yet-built sections (which have no
      // switch on the page) keep their values instead of being dropped.
      const reviewSections = Object.assign({}, rs);
      document.querySelectorAll("[data-rs]").forEach((el) => { reviewSections[el.dataset.rs] = el.checked; });
      const patch = {
        tone: $("tone").value,
        failOn: [...document.querySelectorAll(".failOn:checked")].map((c) => c.value),
        pathFilters: { include: pfInc, exclude: pfExc },
        preMergeChecks: { enabled: $("pmEnabled").checked, rules: settingsRules },
        reviewSections,
      };
      document.querySelectorAll("[data-key]").forEach((el) => { patch[el.dataset.key] = el.checked; });
      // Only sent when the input exists, which is only on a workspace allowed to
      // move it. Sending it from a free workspace would earn a 403 and fail the
      // whole save, taking every other setting on the page down with it.
      if ($("prLimit")) patch.reviewsPerPullRequest = Number($("prLimit").value);
      try { await api(`/api/orgs/${encodeURIComponent(org)}/settings`, { method: "PUT", body: JSON.stringify(patch) }); toast("Settings saved"); }
      catch (e) { toast(e.message); }
    });
  }

  /**
   * Ask the server which rules actually compiled into a runnable check. Shown
   * per rule so an owner never believes a gate is protecting them when the
   * sentence produced nothing.
   */
  async function checkRuleCompilation() {
    if (!settingsRules.length) { ruleCompile = {}; return; }
    try {
      const results = await api(`/api/orgs/${encodeURIComponent(org)}/policy/compile`, { method: "POST", body: JSON.stringify({ rules: settingsRules }) });
      ruleCompile = {};
      results.forEach((r) => { ruleCompile[r.text] = r; });
      repaintSettings();
    } catch { /* status is an aid, never a blocker for editing rules */ }
  }

  let pfInc = [], pfExc = [], settingsRules = [], ruleCompile = {};
  function chipHtml(arr, kind, emptyMsg) {
    return arr.length ? arr.map((v, i) => `<span class="chip"><code>${esc(v)}</code><button type="button" class="x" aria-label="Remove ${esc(v)}" data-act="removeItem" data-kind="${kind}" data-i="${i}">×</button></span>`).join("") : `<span class="chips-empty">${emptyMsg}</span>`;
  }
  function repaintSettings() {
    if ($("pfIncList")) $("pfIncList").innerHTML = chipHtml(pfInc, "inc", "Reviewing everything.");
    if ($("pfExcList")) $("pfExcList").innerHTML = chipHtml(pfExc, "exc", "Nothing excluded.");
    const rl = $("rulesList");
    if (rl) rl.innerHTML = settingsRules.length
      ? settingsRules.map((r, i) => {
          const c = ruleCompile[r];
          const status = !c
            ? `<span class="badge">checking…</span>`
            : c.ok
              ? `<span class="badge badge-verified" title="Compiles to ${esc(c.ruleId)}">✓ compiles</span>`
              : `<span class="badge badge-critical" title="${esc(c.error || "")}">✕ won't run</span>`;
          return `<div class="rule-row"><span class="mono-badge" style="width:24px;height:24px;font-size:11px">${i + 1}</span><span class="rule-txt">${esc(r)}</span>${status}<button class="btn btn-danger btn-sm" data-act="removeItem" data-kind="rule" data-i="${i}">Remove</button></div>`;
        }).join("")
      : `<div class="chips-empty" style="padding:6px 0">No rules yet, add one below.</div>`;
  }
  function removeItem(el) {
    const { kind, i } = el.dataset;
    const a = kind === "inc" ? pfInc : kind === "exc" ? pfExc : settingsRules;
    a.splice(Number(i), 1);
    repaintSettings();
  }
  /** Show a page as it is, with nothing on it that will be refused. */
  function readOnly(content, why) {
    content.querySelectorAll("input, select, button:not([data-go])").forEach((el) => { el.disabled = true; });
    content.insertAdjacentHTML("afterbegin", `<div class="panel"><div class="panel-body"><div class="sr-desc">${esc(why)}</div></div></div>`);
  }

  // ---------- TEAM ----------
  async function renderTeam(content) {
    const manage = canManage();
    const [team, invite] = await Promise.all([
      api(`/api/orgs/${encodeURIComponent(org)}/team`),
      manage ? api(`/api/orgs/${encodeURIComponent(org)}/invite`) : { url: null },
    ]);
    const roles = ["owner", "admin", "reviewer", "member"];
    const rows = team.map((u) => {
      // Owners are changed by owners only.
      const mayEdit = manage && u.id !== me.id && (me.role === "owner" || u.role !== "owner");
      const roleCell = mayEdit
        ? `<div style="display:flex;gap:8px;align-items:center"><select data-act="setRole" data-id="${esc(u.id)}" aria-label="Role for ${esc(u.name)}">${roles.filter((r) => me.role === "owner" || r !== "owner").map((r) => `<option value="${r}"${r === u.role ? " selected" : ""}>${r}</option>`).join("")}</select>
           <button class="btn btn-danger btn-sm" data-act="removeMember" data-id="${esc(u.id)}" data-name="${esc(u.name)}">Remove</button></div>`
        : `<span class="badge">${esc(u.role)}</span>`;
      return `<tr><td><div style="display:flex;align-items:center;gap:10px"><div class="avatar" style="width:28px;height:28px;font-size:12px">${esc((u.name || u.email)[0].toUpperCase())}</div><div><b>${esc(u.name)}</b>${u.id === me.id ? ' <span class="badge">you</span>' : ""}</div></div></td><td style="color:var(--text-dim)">${esc(u.email)}</td><td>${roleCell}</td><td style="color:var(--text-faint)">${new Date(u.createdAt).toLocaleDateString()}</td></tr>`;
    }).join("");

    content.innerHTML = `
      <div class="panel">
        <div class="panel-head"><h2>Members</h2><span class="sub">${team.length} in ${esc(org)}</span></div>
        <table class="table"><thead><tr><th>Name</th><th>Email</th><th>Role</th><th>Joined</th></tr></thead><tbody>${rows}</tbody></table>
      </div>
      <div class="panel"><div class="panel-body">
        <div class="settings-row"><div><div class="sr-label">Invite teammates</div><div class="sr-desc">${
          !manage
            ? `Ask an owner or admin for an invite link to <b>${esc(org)}</b>.`
            : invite.url
              ? `Anybody with this link can join <b>${esc(org)}</b> as a reviewer until ${esc(new Date(invite.expiresAt).toLocaleDateString())}. A new link switches the old one off.`
              : `Create a link that lets teammates join <b>${esc(org)}</b> as reviewers. Knowing the workspace's name is not enough to get in.`
        }</div></div>
        ${!manage ? "" : `<div style="display:flex;gap:8px;flex-wrap:wrap">
          ${invite.url ? `<button class="btn btn-primary btn-sm" data-act="copy" data-text="${esc(invite.url)}">Copy invite link</button>` : ""}
          <button class="btn ${invite.url ? "btn-soft" : "btn-primary"} btn-sm" data-act="newInvite">${invite.url ? "New link" : "Create invite link"}</button>
          ${invite.url ? `<button class="btn btn-danger btn-sm" data-act="endInvite">Switch off</button>` : ""}
        </div>`}</div>
        ${invite.url ? `<div class="key-box" style="margin-top:12px"><code style="overflow-wrap:anywhere">${esc(invite.url)}</code></div>` : ""}
      </div></div>`;
  }
  const teamCall = async (path, opts, done) => {
    try { await api(`/api/orgs/${encodeURIComponent(org)}/${path}`, opts); toast(done); }
    catch (e) { toast(e.message); }
    go("team");
  };

  /** What each data-act does. One table, so a button with no handler is easy to see. */
  const ACTIONS = {
    decide,
    toggleRepo,
    removeItem,
    setRole: (el) => teamCall(`team/${encodeURIComponent(el.dataset.id)}/role`, { method: "POST", body: JSON.stringify({ role: el.value }) }, "Role updated"),
    removeMember: (el) => {
      if (!confirm(`Remove ${el.dataset.name} from ${org}? They lose access straight away.`)) return;
      teamCall(`team/${encodeURIComponent(el.dataset.id)}`, { method: "DELETE" }, `${el.dataset.name} removed`);
    },
    newInvite: () => teamCall("invite", { method: "POST", body: "{}" }, "New invite link ready"),
    endInvite: () => teamCall("invite", { method: "DELETE" }, "Invite link switched off"),
    copy: async (el) => {
      try { await navigator.clipboard.writeText(el.dataset.text); toast("Copied"); }
      catch { toast("Could not copy. Select the link and copy it by hand."); }
    },
    upgrade: () => toast("Online checkout is not open yet. Contact us to change your plan."),
  };

  // ---------- BILLING ----------
  async function renderBilling(content) {
    const orgs = await api(`/api/orgs`);
    const current = orgs.find((o) => o.name === org) || { tier: "free" };
    const tier = current.tier;
    const P = window.CAVIX_PRICING;
    const trialDays = current.trialEndsAt ? Math.ceil((Date.parse(current.trialEndsAt) - Date.now()) / 86400000) : 0;
    const price = (t) => t.custom ? "Custom" : (t.byok === 0 ? "$0" : (t.byok === t.managed ? `$${t.byok}/seat/mo` : `$${t.byok}-${t.managed}/seat/mo`));
    content.innerHTML = `
      <div class="panel"><div class="panel-head"><h2>Current plan</h2></div>
        <div class="panel-body"><div class="settings-row"><div><div class="sr-label">${tier === "free" ? "Free and open source" : "Team / Pro"}</div><div class="sr-desc">${trialDays > 0 ? "Your trial includes everything in the paid plans, private repositories too. When it ends you move to the free plan; nothing is charged." : "Nothing is charged from this page. Online checkout is not open yet."}</div></div>${current.suspended ? `<span class="badge badge-critical">suspended</span>` : trialDays > 0 ? `<span class="badge badge-verified">trial, ${trialDays} day${trialDays === 1 ? "" : "s"} left</span>` : `<span class="badge badge-verified">active</span>`}</div></div>
      </div>
      <div class="pricing">
        ${P.tiers.map((t) => `<div class="plan${t.featured ? " featured" : ""}"><h3>${esc(t.name)}</h3><div class="price">${price(t)}</div><div class="srcnote">${esc(t.source)}</div><ul>${t.features.map((f) => `<li>${esc(f)}</li>`).join("")}</ul>
          ${(t.tierMatch === tier) ? `<button class="btn btn-soft btn-block" disabled>Current plan</button>` : `<button class="btn ${t.featured ? "btn-primary" : "btn-soft"} btn-block" data-act="upgrade">${t.id === "enterprise" ? "Contact sales" : "Choose plan"}</button>`}
        </div>`).join("")}
      </div>
      <div class="overage" style="margin-top:22px">Verification overage billed at <code>${esc(P.overage)}</code> beyond your included pool. ${esc(P.seatNote)}.</div>`;
  }

  // ---------- REPORTS (ROI + quality) ----------
  /** The window the Reports page is showing. Persists while the tab is open. */
  let reportDays = 30;

  async function renderReports(content) {
    const [s, a] = await Promise.all([
      api(`/api/orgs/${encodeURIComponent(org)}/stats`),
      api(`/api/orgs/${encodeURIComponent(org)}/analytics?days=${reportDays}`),
    ]);
    const decided = s.accepted + s.rejected;
    const money = (n) => (n >= 1 ? `$${n.toFixed(2)}` : `$${n.toFixed(4)}`);

    // Mutes lead when there are any. A repo switched off is the earliest churn
    // signal there is, and it is worth more than any number below it.
    const mutes = a.muteEvents.filter((mm) => !mm.restored);
    const muteCard = mutes.length
      ? `<div class="panel" style="border-color:rgba(240,133,126,.35)">
          <div class="panel-head"><div><h2>Cavix was switched off</h2><span class="sub">${mutes.length} time${mutes.length === 1 ? "" : "s"} in the last ${reportDays} days</span></div><span class="badge badge-high">worth a look</span></div>
          <div class="panel-body">
            ${mutes.slice(0, 8).map((mm) => `<div class="mute-row"><span class="mark-att">●</span><code>${esc(mm.target)}</code><span class="badge">${esc(mm.scope === "repo" ? "repository" : "pull request")}</span><span class="mr-when">${new Date(mm.at).toLocaleDateString()}</span></div>`).join("")}
            <div class="ch-note">A team turning Cavix off is the first thing that happens before they stop paying for it. Worth asking why while the reason is still fresh.</div>
          </div>
        </div>`
      : "";

    content.innerHTML = `
      <div class="panel"><div class="panel-body" style="display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap">
        <div><div class="sr-label">Reporting window</div><div class="sr-desc">Trends, ROI and the per-repository rollup are computed over this period.</div></div>
        <div style="display:flex;gap:8px">
          ${[7, 30, 90].map((d) => `<button class="btn ${d === reportDays ? "btn-primary" : "btn-soft"} btn-sm" data-days="${d}">${d} days</button>`).join("")}
        </div>
      </div></div>

      <div class="stat-grid">
        ${CavixCharts.tile("Action rate", `${Math.round(a.actionRate * 100)}%`, {
          delta: a.actionRateTrend,
          unit: "pt",
          note: a.actionRateTrend ? "vs the first half of the window" : "acted on, of everything posted",
        })}
        ${CavixCharts.tile("Defects caught", a.defectsCaught, { note: "proven by execution" })}
        ${CavixCharts.tile("Reviewer-hours saved", a.reviewerHoursSaved, { note: `over ${reportDays} days` })}
        ${CavixCharts.tile("Cost per review", a.costPerReview ? money(a.costPerReview) : "not reported", {
          note: a.totalCostUsd ? `${money(a.totalCostUsd)} total` : "older reviews predate cost reporting",
        })}
      </div>

      ${muteCard}

      <div class="panel">
        <div class="panel-head"><div><h2>Reviews and proven findings</h2><span class="sub">Per day, over the window</span></div></div>
        <div class="panel-body">${CavixCharts.trend(a.days)}</div>
      </div>

      <div class="grid grid-2">
        <div class="panel">
          <div class="panel-head"><div><h2>Where the findings are</h2><span class="sub">By repository</span></div></div>
          <div class="panel-body">${CavixCharts.ranked(
            a.repos.map((r) => ({ label: r.repo, value: r.findings, display: `${r.findings}` })),
            { emptyText: "No reviews in this window." },
          )}</div>
        </div>
        <div class="panel">
          <div class="panel-head"><div><h2>Hours saved</h2><span class="sub">By repository</span></div></div>
          <div class="panel-body">${CavixCharts.ranked(
            [...a.repos].sort((x, y) => y.hoursSaved - x.hoursSaved).map((r) => ({ label: r.repo, value: r.hoursSaved, display: `${r.hoursSaved}h` })),
            { emptyText: "No reviews in this window." },
          )}</div>
        </div>
      </div>

      <div class="grid grid-2">
        <div class="panel"><div class="panel-head"><h2>Findings by severity</h2></div><div class="panel-body">${severityMeters(s.bySeverity)}</div></div>
        <div class="panel"><div class="panel-head"><h2>Quality</h2></div><div class="panel-body">
          <div class="settings-row"><div class="sr-label">Accepted</div><b style="color:var(--green)">${s.accepted}</b></div>
          <div class="settings-row"><div class="sr-label">Rejected</div><b style="color:var(--red)">${s.rejected}</b></div>
          <div class="settings-row"><div class="sr-label">False-positive rate</div><b>${decided ? Math.round(s.falsePositiveRate * 100) : 0}%</b></div>
          <div class="settings-row"><div class="sr-label">Verified share of findings</div><b>${Math.round(a.verifiedShare * 100)}%</b></div>
          <div class="settings-row"><div class="sr-label">Repositories connected</div><b>${s.reposConnected}</b></div>
        </div></div>
      </div>

      <div class="panel"><div class="panel-body"><div class="ch-note">
        Reviewer-hours saved uses an explicit per-severity model: how long a human would have spent finding and confirming an issue of that severity, less the overhead a false alarm costs. It is the same model the analytics package exports, so this page and any report built on it quote the same number.
        ${decided === 0 ? " Accept or reject some findings on the Reviews page to populate action rate." : ""}
      </div></div></div>`;

    content.querySelectorAll("[data-days]").forEach((b) =>
      b.addEventListener("click", () => {
        reportDays = Number(b.dataset.days);
        renderReports(content);
      }),
    );
  }

  // ---------- LEARNINGS ----------
  async function renderLearnings(content) {
    // Two calls, deliberately: the decisions are the raw history, the
    // calibration is what Cavix DID about it. The second is the same object the
    // orchestrator is handed on every review, so this page cannot describe a
    // calibration that differs from the one running on the pull requests.
    const [decisions, cal] = await Promise.all([
      api(`/api/decisions`),
      api(`/api/orgs/${encodeURIComponent(org)}/calibration`).catch(() => null),
    ]);
    const mine = decisions.slice(0, 100);
    const accepted = mine.filter((d) => d.state === "accepted").length;
    const rejected = mine.length - accepted;

    // What the team keeps rejecting is the single most useful thing on this
    // page: it is the category Cavix should stop raising for them, stated in
    // their own data rather than asserted.
    const byCategory = {};
    for (const d of mine) {
      if (d.state !== "rejected") continue;
      byCategory[d.category] = (byCategory[d.category] || 0) + 1;
    }
    const noisiest = Object.entries(byCategory).sort((a, b) => b[1] - a[1]).slice(0, 5);

    const sevMark = (s) => (SEV_ROWS.find((r) => r.key === s) || { mark: "▫", color: "#7C93B5" });

    // What actually changed on your pull requests. Everything here is a number
    // this workspace produced: a bar that moved says which decisions moved it,
    // and a bar that did not says why not, rather than going quiet.
    const moved = cal ? cal.categories.filter((c) => c.moved) : [];
    const held = cal ? cal.categories.filter((c) => !c.moved) : [];
    const pct = (n) => `${Math.round(n * 100)}%`;
    const barRow = (c, live) => `
      <div class="settings-row">
        <div class="sr-label">
          <b>${esc(c.category)}</b>
          <div class="t-faint" style="margin-top:4px;max-width:640px">${esc(c.reason)}</div>
        </div>
        <div style="text-align:right;white-space:nowrap">
          <b style="color:${live ? (c.threshold > cal.base ? "var(--amber, #C99A2E)" : "var(--green)") : "var(--text-dim)"}">${pct(c.threshold)}</b>
          <div class="t-faint">${c.samples} decided</div>
        </div>
      </div>`;

    // The OTHER half of the loop: where your history moved the SANDBOX, not the
    // threshold. It answers a different question about the same decisions, so it
    // gets its own panel rather than a column nobody would read: a bar decides
    // what a model is trusted to say, this decides where proof is spent.
    const proofRows = cal ? cal.categories.filter((c) => c.verify) : [];
    const proofRow = (c) => `
      <div class="settings-row">
        <div class="sr-label">
          <b>${esc(c.category)}</b>
          <div class="t-faint" style="margin-top:4px;max-width:640px">${esc(c.verifyReason || "")}</div>
        </div>
        <div style="text-align:right;white-space:nowrap">
          <b style="color:${c.verify === "always" ? "var(--green)" : "var(--text-dim)"}">${c.verify === "always" ? "● proved" : "not proved"}</b>
          <div class="t-faint">${c.samples} decided</div>
        </div>
      </div>`;

    const calibrationPanel = !cal
      ? ""
      : `<div class="panel">
        <div class="panel-head"><div><h2>What your decisions changed</h2>
          <span class="sub">${cal.active
            ? `Live on your pull requests now. Standard bar ${pct(cal.base)}, from the last ${cal.windowDays} days.`
            : `Not applied yet. ${cal.decisionsUntilActive} more decided findings and Cavix starts tuning to you.`}</span></div></div>
        <div class="panel-body">
          ${moved.length
            ? `<p class="sr-desc" style="margin-bottom:16px">A finding in these categories now has to clear <b>your</b> bar, not the default one.${cal.active ? "" : " These are what <i>would</i> apply once there is enough history."}</p>${moved.map((c) => barRow(c, cal.active)).join("")}`
            : `<div class="empty" style="padding:24px">No bar has moved yet. Cavix only changes one when your rejections sit at a different confidence from your accepts, because a threshold that cannot tell them apart drops the good findings too.</div>`}
          ${held.length
            ? `<div style="margin-top:24px"><div class="t-faint" style="margin-bottom:8px;text-transform:uppercase;letter-spacing:.06em;font-size:11px">Measured, left alone</div>${held.map((c) => barRow(c, false)).join("")}</div>`
            : ""}
        </div>
      </div>
      ${proofRows.length ? `<div class="panel">
        <div class="panel-head"><div><h2>Where your decisions moved the proof</h2>
          <span class="sub">${cal.active ? "Live on your pull requests now." : "Not applied yet."} Sandbox time follows the same history.</span></div></div>
        <div class="panel-body">
          <p class="sr-desc" style="margin-bottom:16px">A confidence bar decides what a model is trusted to <b>say</b>. This decides where Cavix spends a sandbox. Where your accepts and rejects overlap at every confidence level, no bar can tell them apart, so Cavix proves them by running the code instead. Where you accept nearly everything, a proof changes nothing you were going to do. Anything critical, high or security is proved either way.</p>
          ${proofRows.map(proofRow).join("")}
        </div>
      </div>` : ""}`;

    content.innerHTML = `
      <div class="stat-grid" style="grid-template-columns:repeat(3,1fr)">
        ${CavixCharts.tile("Preferences learned", mine.length, { note: "from your accept and reject history" })}
        ${CavixCharts.tile("Confirmed real", accepted, { note: "raised again without hesitation" })}
        ${CavixCharts.tile("Told to stop", rejected, { note: "the bar Cavix is calibrating to" })}
      </div>

      ${calibrationPanel}

      ${noisiest.length ? `<div class="panel">
        <div class="panel-head"><div><h2>What your team keeps rejecting</h2><span class="sub">Cavix weights these down first</span></div></div>
        <div class="panel-body">${CavixCharts.ranked(noisiest.map(([c, n]) => ({ label: c, value: n })), { limit: 5 })}</div>
      </div>` : ""}

      <div class="panel">
        <div class="panel-head"><div><h2>Every decision</h2><span class="sub">Newest first</span></div></div>
        <div class="panel-body">
          <p class="sr-desc" style="margin-bottom:16px">Every accept and reject tunes Cavix to <b>your</b> team's bar. What it changed is in the panel above, in your own numbers. A competitor starts cold; Cavix starts tuned.</p>
          ${mine.length ? `<table class="table"><thead><tr><th>Finding</th><th>Where</th><th>Source</th><th>Decision</th><th>By</th></tr></thead><tbody>
            ${mine.map((d) => {
              const sv = sevMark(d.severity);
              return `<tr>
                <td><b style="color:${sv.color}">${sv.mark}</b> ${esc(d.title)}${d.verified ? ` <span class="mark-ok" title="proven by execution">●</span>` : ""}<div class="t-faint">${esc(d.severity)} · ${esc(d.category)}</div></td>
                <td class="mono" style="color:var(--text-faint);font-size:12px">${esc(d.repo)}<div>${esc(d.path)}:${Number(d.line)}</div></td>
                <td><span class="badge">${esc(d.source)}</span></td>
                <td><span class="decided ${esc(d.state)}">${esc(d.state)}</span></td>
                <td style="color:var(--text-dim)">${esc(d.user)}</td>
              </tr>`;
            }).join("")}
          </tbody></table>` : `<div class="empty" style="padding:40px">No learnings yet. Accept or reject findings on the Reviews page and they'll appear here.</div>`}
        </div>
      </div>`;
  }

  // ---------- INTEGRATIONS ----------
  async function renderIntegrations(content) {
    // If status itself fails, say "not connected" rather than claiming a demo
    // connection that does not exist.
    const gh = await api(`/api/github/status`).catch(() => ({ connected: false, demo: false }));
    // Which token hosts this deployment currently INVITES people to connect, as
    // against which ones it can review. Empty right now: GitHub only, on
    // purpose, while the product is opened up with one host to support rather
    // than five.
    //
    // Nothing is switched off to achieve that, and nothing here reaches the
    // orchestrator. Every client, normalizer, differ and credential path for the
    // other four is intact, tested and running; a workspace that has already
    // connected one keeps working and still reads "connected" below, because it
    // is. This set only decides who is invited to connect a NEW one.
    //
    // To open a host: add its key. That is the whole change — the row's wording,
    // its badge and its Connect button all read from this.
    //
    // GitHub is not in here because it is not a token host: it connects through
    // the App's OAuth flow below, on its own row.
    const OFFERED_TOKEN_HOSTS = new Set([]);

    // Every host with no per-install credential connects the same way: a token
    // the owner pastes, held per workspace. One list rather than four blocks,
    // because they differ only in the words.
    const TOKEN_HOSTS = [
      {
        key: "gitlab",
        mono: "GL",
        name: "GitLab",
        connected: "Connected. Merge requests on gitlab.com and self-managed are reviewed.",
        idle: "Merge-request reviews, gitlab.com or self-managed. Needs an access token with api scope.",
        soon: "Merge-request reviews on gitlab.com and self-managed. Built and working; opening after GitHub.",
        prompt:
          "Paste a GitLab access token with `api` scope.\n\nA project or group access token is best: it belongs to the project rather than to you, so reviews keep working after you leave.",
      },
      {
        key: "bitbucket",
        mono: "BB",
        name: "Bitbucket Cloud",
        connected: "Connected. Pull request events are reviewed. Chat commands are off on Bitbucket.",
        idle: "Pull request reviews on bitbucket.org. Needs a workspace access token with pullrequest:write.",
        soon: "Pull request reviews on bitbucket.org. Built and working; opening after GitHub.",
        prompt:
          "Paste a Bitbucket Cloud access token with `pullrequest:write` and `repository` scopes.\n\nA workspace access token is best: it outlives whoever set it up.",
      },
      {
        key: "bitbucket-server",
        mono: "DC",
        name: "Bitbucket Data Center",
        connected: "Connected. Pull request events on your own server are reviewed.",
        idle: "Self-hosted Bitbucket Server / Data Center. Needs an HTTP access token with repository write.",
        soon: "Self-hosted Bitbucket Server / Data Center. Built and working; opening after GitHub.",
        prompt:
          "Paste a Bitbucket Data Center HTTP access token with repository WRITE.\n\nA project token is best: it belongs to the project rather than to you.",
      },
      {
        key: "azure",
        mono: "AZ",
        name: "Azure DevOps",
        connected: "Connected. Pull requests are reviewed; Cavix builds the diff itself and names anything it could not.",
        idle: "Pull request reviews on Azure DevOps. Needs a PAT with Code (read & write) and Build (read).",
        soon: "Pull request reviews on Azure DevOps. Built and working; opening after GitHub.",
        prompt:
          "Paste an Azure DevOps personal access token with Code (read & write), Pull Request Threads (read & write) and Build (read).",
      },
    ];
    // Still asked for EVERY host, including the ones not being offered. A
    // workspace that connected GitLab before it was taken off the list is still
    // having its merge requests reviewed, and the page has to say so: marking a
    // live connection "soon" is the same failure as advertising a host that does
    // not work, pointing the other way.
    const statuses = await Promise.all(
      TOKEN_HOSTS.map((h) =>
        api(`/api/orgs/${encodeURIComponent(org)}/${h.key}-token`).catch(() => ({ connected: false })),
      ),
    );

    const row = (mono, name, desc, state, action) => `<div class="repo-row"><div class="mono-badge">${esc(mono)}</div><div class="r-main"><div class="r-name">${esc(name)}</div><div class="r-desc">${esc(desc)}</div></div>${state}${action || ""}</div>`;
    const connected = `<span class="badge badge-verified">connected</span>`;
    const soon = `<span class="badge">soon</span>`;
    content.innerHTML = `
      <div class="panel">
        <div class="panel-head"><h2>Source control</h2><span class="sub">Where Cavix reviews pull requests</span></div>
        <div class="repo-list" style="border:none">
          ${row(
            "GH",
            "GitHub",
            gh.demo
              ? "Sample data. Configure a GitHub App to connect real repositories."
              : gh.connected
                ? "Connected, reviews & checks active"
                : "Sign in to connect your orgs and repos",
            gh.demo ? `<span class="badge">demo data</span>` : gh.connected ? connected : `<span class="badge">not connected</span>`,
            gh.connected && !gh.demo ? "" : `<a class="btn btn-soft btn-sm" href="/api/auth/github/start">Connect</a>`,
          )}
          ${TOKEN_HOSTS.map((h, i) => {
            // A host already connected is shown as connected even while it is
            // not being offered, and it keeps its Replace button. It is
            // genuinely reviewing their merge requests, and marking it "soon"
            // would be the page contradicting the pull requests — the same
            // failure as claiming a host that does not work, pointing the other
            // way. Only a host nobody here has connected reads "soon".
            if (statuses[i].connected) {
              return row(
                h.mono,
                h.name,
                h.connected,
                connected,
                `<button class="btn btn-soft btn-sm" data-connect="${h.key}">Replace</button>`,
              );
            }
            if (!OFFERED_TOKEN_HOSTS.has(h.key)) {
              // No Connect button, so the row has to say what "soon" means on
              // its own. It is not a promise of unwritten work: the host is
              // finished and running, and what is pending is the decision to
              // open it.
              return row(h.mono, h.name, h.soon, soon);
            }
            return row(
              h.mono,
              h.name,
              h.idle,
              `<span class="badge">not connected</span>`,
              `<button class="btn btn-soft btn-sm" data-connect="${h.key}">Connect</button>`,
            );
          }).join("")}
        </div>
      </div>
      <div class="panel">
        <div class="panel-head"><h2>Chat &amp; issues</h2><span class="sub">Notifications and ticket linking</span></div>
        <div class="repo-list" style="border:none">
          ${row("SL", "Slack", "Post review summaries to a channel", soon)}
          ${row("JR", "Jira", "Link PRs to issues in the summary", soon)}
          ${row("LN", "Linear", "Link PRs to Linear tickets", soon)}
        </div>
      </div>`;

    // A token, not an OAuth flow, on every one of these. OAuth issues a USER
    // token that expires and that reviews would then post under a human's name;
    // a project or workspace token belongs to the project and outlives whoever
    // set it up, which is what a bot needs.
    for (const el of content.querySelectorAll("[data-connect]")) {
      el.addEventListener("click", async () => {
        const host = TOKEN_HOSTS.find((h) => h.key === el.getAttribute("data-connect"));
        if (!host) return;
        const token = prompt(host.prompt);
        if (token === null) return;
        if (!token.trim()) return toast("No token entered");
        try {
          await api(`/api/orgs/${encodeURIComponent(org)}/${host.key}-token`, {
            method: "POST",
            body: JSON.stringify({ token: token.trim() }),
          });
          toast(`${host.name} connected`);
          renderIntegrations(content);
        } catch (e) {
          toast(e.message);
        }
      });
    }
  }

  // ---------- ADMIN (founder / core team only) ----------
  //
  // The operator's whole picture on one page: who signed up, who is actually
  // using it, whose trial is about to run out, what that is worth, and the
  // controls to act on any of it without leaving the row.
  let adminSort = "activity";

  async function renderAdmin(content) {
    const [stats, orgs] = await Promise.all([api(`/api/admin/stats`), api(`/api/admin/orgs`)]);
    adminOrgs = orgs;

    const money = (n) => `$${n.toLocaleString()}`;
    const tile = (label, value, sub, cls) =>
      `<div class="admin-tile${cls ? " " + cls : ""}"><div class="t-lbl">${label}</div><div class="t-val">${value}</div>${sub ? `<div class="t-sub">${sub}</div>` : ""}</div>`;

    const maxDay = Math.max(1, ...stats.reviews.perDay14);
    const spark = stats.reviews.perDay14
      // Buckets end at now, so the last one is the trailing 24h — i.e. today.
      .map((n, i) => {
        const daysAgo = 13 - i;
        const when = daysAgo === 0 ? "today" : `${daysAgo} day${daysAgo === 1 ? "" : "s"} ago`;
        return `<div class="bar" style="height:${Math.round((n / maxDay) * 100)}%" title="${n} reviews, ${when}"></div>`;
      })
      .join("");

    // Things that need a human today, stated plainly rather than buried in a table.
    const attention = [];
    if (stats.orgs.trialExpiring7d) attention.push(`<b>${stats.orgs.trialExpiring7d}</b> trial${stats.orgs.trialExpiring7d === 1 ? "" : "s"} end within 7 days`);
    const noKey = orgs.filter((o) => !o.apiKeySet && o.repos > 0);
    if (noKey.length) attention.push(`<b>${noKey.length}</b> org${noKey.length === 1 ? " has" : "s have"} repos connected but no AI key, so every review fails until they add one`);
    const atLimit = orgs.filter((o) => o.usagePct >= 90 && o.effectiveReviewsPerDay < 1000000);
    if (atLimit.length) attention.push(`<b>${atLimit.length}</b> org${atLimit.length === 1 ? " is" : "s are"} at 90%+ of the daily review limit`);
    if (stats.orgs.suspended) attention.push(`<b>${stats.orgs.suspended}</b> suspended`);

    content.innerHTML = `
      <div class="admin-tiles">
        ${tile("Organizations", stats.orgs.total, `${stats.orgs.new7d} new this week · ${stats.orgs.activeLast7d} active`, "accent")}
        ${tile("People", stats.users.total, `${stats.users.new7d} new this week · ${stats.users.withGithub} via GitHub`)}
        ${tile("Active trials", stats.orgs.trialActive, `${stats.orgs.trialExpiring7d} ending in 7d · ${stats.orgs.trialExpired} expired`)}
        ${tile("Est. MRR", money(stats.revenue.estimatedMrr), `${stats.revenue.paidSeats} paid seats @ ${money(stats.revenue.pricePerSeat)} · ${money(stats.revenue.pipelineMrr)} in trial`)}
      </div>
      <div class="admin-tiles">
        ${tile("Reviews", stats.reviews.total, `${stats.reviews.last24h} today · ${stats.reviews.last7d} this week`)}
        ${tile("Verified findings", stats.findings.verified, `of ${stats.findings.total} total findings`)}
        ${tile("Repositories", stats.repos.enabled, `${stats.repos.private} private · ${stats.repos.public} public`)}
        ${tile("BYOK configured", `${stats.orgs.withApiKey}/${stats.orgs.total}`, "orgs with a working AI key")}
      </div>

      ${attention.length ? `<div class="panel"><div class="panel-head"><h2>Needs attention</h2></div><div class="panel-body" style="padding-top:6px">
        ${attention.map((a) => `<div class="settings-row"><div class="sr-desc" style="font-size:14px">${a}</div></div>`).join("")}
      </div></div>` : ""}

      <div class="panel">
        <div class="panel-head"><div><h2>Platform activity</h2><span class="sub">reviews per day, last 14 days</span></div>
          <span class="badge">${stats.findings.accepted} accepted · ${stats.findings.rejected} rejected</span></div>
        <div class="panel-body"><div class="spark">${spark}</div>
          <div style="display:flex;justify-content:space-between;color:var(--text-faint);font-size:12px;margin-top:10px"><span>14d ago</span><span>today</span></div>
        </div>
      </div>

      <div class="panel">
        <div class="panel-head"><div><h2>All organizations</h2><span class="sub">${orgs.length} total · you are a platform admin</span></div>
          <div style="display:flex;gap:8px;align-items:center">
            <select id="adminSort" style="max-width:170px">
              <option value="activity">Most recently active</option>
              <option value="reviews">Most reviews</option>
              <option value="members">Most members</option>
              <option value="trial">Trial ending soonest</option>
              <option value="name">Name (A→Z)</option>
            </select>
            <input id="adminSearch" placeholder="Search orgs…" style="max-width:200px">
          </div></div>
        <div id="adminRows"></div>
      </div>
      <div class="panel"><div class="panel-body"><div class="sr-desc">Only accounts named in <code>CAVIX_ADMIN_EMAILS</code> reach this console, as an email or a GitHub login written <code>@login</code>. You are here as <code>${esc(me.email)}</code>${me.githubLogin ? ` / <code>@${esc(me.githubLogin)}</code>` : ""}. Tier, trial, limit and suspend take effect on that org's very next review. MRR is an <b>estimate</b> (seats × <code>CAVIX_PRICE_PER_SEAT</code>), not billed revenue, connect Stripe for real numbers. See GUIDE.md §8E.</div></div></div>`;

    $("adminSort").value = adminSort;
    $("adminSort").addEventListener("change", (e) => { adminSort = e.target.value; paintAdminRows($("adminSearch").value); });
    $("adminSearch").addEventListener("input", (e) => paintAdminRows(e.target.value));
    paintAdminRows("");
  }

  let adminOrgs = [];
  function paintAdminRows(query) {
    const q = (query || "").toLowerCase();
    const sorters = {
      activity: (a, b) => (b.lastActivityAt || "").localeCompare(a.lastActivityAt || ""),
      reviews: (a, b) => b.reviews - a.reviews,
      members: (a, b) => b.members - a.members,
      trial: (a, b) => (a.trialDaysLeft ?? 1e9) - (b.trialDaysLeft ?? 1e9),
      name: (a, b) => a.name.localeCompare(b.name),
    };
    const rows = adminOrgs
      .filter((o) => o.name.toLowerCase().includes(q))
      .sort(sorters[adminSort] || sorters.activity)
      .map(adminRow)
      .join("");
    const el = $("adminRows");
    if (!el) return;
    el.innerHTML = rows || `<div class="empty" style="padding:32px">No organizations match “${esc(query)}”.</div>`;

    // Handlers are bound here, not written into onclick attributes. The org name
    // is user-chosen text: interpolating it into inline JS lets a workspace named
    // with a quote run script in a platform admin's session.
    el.querySelectorAll("[data-org-action]").forEach((node) => {
      const org = node.dataset.org;
      const action = node.dataset.orgAction;
      if (action === "tier") {
        node.addEventListener("change", () => window.cavixAdmin(org, { tier: node.value }));
      } else if (action === "trial") {
        node.addEventListener("click", () => window.cavixAdminTrial(org));
      } else if (action === "limit") {
        node.addEventListener("click", () => window.cavixAdminLimit(org));
      } else if (action === "suspend") {
        node.addEventListener("click", () => window.cavixAdmin(org, { suspended: node.dataset.suspend === "true" }));
      }
    });
  }

  function adminRow(o) {
    const status = o.suspended
      ? `<span class="badge badge-critical">suspended</span>`
      : o.trialActive
        ? `<span class="badge badge-verified">trial · ${o.trialDaysLeft}d left</span>`
        : o.trialDaysLeft !== undefined && o.trialDaysLeft <= 0
          ? `<span class="badge badge-high">trial ended</span>`
          : `<span class="badge">${esc(o.tier)}</span>`;
    const limit = o.effectiveReviewsPerDay >= 1000000 ? "∞" : o.effectiveReviewsPerDay;
    const usage = o.effectiveReviewsPerDay >= 1000000
      ? `<span style="color:var(--text-faint);font-size:12px">${o.reviewsToday} today</span>`
      : `<div class="usage-bar" title="${o.reviewsToday} of ${limit} today"><span style="width:${o.usagePct}%"></span></div><span style="color:var(--text-faint);font-size:12px">${o.reviewsToday}/${limit}</span>`;
    const flags = [
      o.apiKeySet ? "" : `<span class="badge badge-high" title="No BYOK key saved, reviews will fail">no key</span>`,
      o.verifyFindings ? "" : `<span class="badge" title="Verification is off for this org">unverified</span>`,
    ].filter(Boolean).join(" ");
    const last = o.lastActivityAt ? `last review ${timeAgo(o.lastActivityAt)}` : "never reviewed";

    return `<div class="admin-org">
      <div class="ao-name"><span class="ao-av">${esc(o.name[0].toUpperCase())}</span><div>${esc(o.name)} ${flags}
        <div class="ao-meta">${o.members} member${o.members === 1 ? "" : "s"} · ${o.repos} repo${o.repos === 1 ? "" : "s"} · ${o.reviews} reviews · ${last}</div></div></div>
      <div><select data-org-action="tier" data-org="${esc(o.name)}"><option value="free"${o.tier === "free" ? " selected" : ""}>Free</option><option value="paid"${o.tier === "paid" ? " selected" : ""}>Paid</option></select></div>
      <div>${status}</div>
      <div style="display:flex;flex-direction:column;gap:4px;min-width:96px">${usage}</div>
      <div class="admin-actions">
        <button class="btn btn-soft btn-sm" data-org-action="trial" data-org="${esc(o.name)}">Trial…</button>
        <button class="btn btn-soft btn-sm" data-org-action="limit" data-org="${esc(o.name)}">Limit</button>
        <button class="btn ${o.suspended ? "btn-soft" : "btn-danger"} btn-sm" data-org-action="suspend" data-org="${esc(o.name)}" data-suspend="${!o.suspended}">${o.suspended ? "Unsuspend" : "Suspend"}</button>
      </div>
    </div>`;
  }

  function timeAgo(iso) {
    const mins = Math.round((Date.now() - Date.parse(iso)) / 60000);
    if (mins < 1) return "just now";
    if (mins < 60) return `${mins}m ago`;
    if (mins < 1440) return `${Math.round(mins / 60)}h ago`;
    return `${Math.round(mins / 1440)}d ago`;
  }
  window.cavixAdmin = async function (org, patch) {
    try { await api(`/api/admin/orgs/${encodeURIComponent(org)}`, { method: "POST", body: JSON.stringify(patch) }); toast(`Updated ${org}`); go("admin"); }
    catch (e) { toast(e.message); go("admin"); }
  };
  window.cavixAdminLimit = function (org) {
    const v = prompt(`Reviews/day override for ${org}\n(number, or blank to clear the override)`, "");
    if (v === null) return;
    const n = v.trim() === "" ? null : Number(v);
    if (v.trim() !== "" && (isNaN(n) || n < 0)) return toast("Enter a non-negative number");
    window.cavixAdmin(org, { reviewsPerDay: n });
  };
  window.cavixAdminTrial = function (org) {
    const v = prompt(`Trial length in days for ${org}\n(a number to start or extend, or 0 to end the trial now)`, "14");
    if (v === null) return;
    const n = Number(v);
    if (isNaN(n) || n < 0) return toast("Enter a non-negative number of days");
    window.cavixAdmin(org, n === 0 ? { endTrial: true } : { trialDays: n });
  };
})();
