// Login / signup logic. The same page serves both /login and /signup, we detect
// which from the URL and toggle the extra fields.
(function () {
  const isSignup = location.pathname === "/signup";
  const $ = (id) => document.getElementById(id);
  const alertBox = $("alert");

  // Carried through every way in: the form, the GitHub button, and the link
  // between the two pages.
  const query = new URLSearchParams(location.search);
  const invite = query.get("invite") || "";
  const wantedNext = query.get("next") || "";
  const next = /^\/(?![/\\])[^\\\s]*$/.test(wantedNext) ? wantedNext : "";
  const carry = new URLSearchParams();
  if (invite) carry.set("invite", invite);
  if (next) carry.set("next", next);
  const withQuery = (path) => (carry.size ? `${path}?${carry}` : path);
  $("githubBtn").href = withQuery("/api/auth/github/start");
  $("switchLink").href = withQuery("/signup");

  if (isSignup) {
    document.title = "Sign up · Cavix";
    $("title").textContent = "Create your account";
    $("subtitle").textContent = "Free to start, no credit card required";
    $("nameField").style.display = "";
    $("orgField").style.display = "";
    $("pwHint").style.display = "";
    $("submit").textContent = "Create account →";
    $("password").autocomplete = "new-password";
    $("switch").innerHTML = 'Already have an account? <a id="switchLink" href="/login">Log in</a>';
    $("switchLink").href = withQuery("/login");
  }

  if (invite) {
    $("orgField").style.display = "none";
    fetch(`/api/invites/${encodeURIComponent(invite)}`).then(async (r) => {
      const data = await r.json();
      if (!r.ok) return showError(data.error);
      $("title").textContent = `Join ${data.org}`;
      $("subtitle").textContent = isSignup ? "Create an account to join your team on Cavix" : "Log in to join your team on Cavix";
      document.title = `Join ${data.org} · Cavix`;
    }).catch(() => {});
  }

  function showError(msg) {
    alertBox.textContent = msg;
    alertBox.className = "alert alert-error show";
  }

  // Show the GitHub button only when GitHub sign-in is actually available.
  fetch("/api/auth/providers").then((r) => r.json()).then((p) => {
    if (p.github || p.demo) {
      $("githubBtn").classList.remove("hidden");
      if (!invite) $("githubNote").classList.remove("hidden");
      $("orDivider").classList.remove("hidden");
      if (p.demo && !p.github) $("githubBtn").lastChild.textContent = " Continue with GitHub (demo)";
    }
  }).catch(() => {});

  // Surface an error returned from the GitHub OAuth callback (?error=...).
  const errParam = query.get("error");
  if (errParam) {
    const messages = {
      github_state: "GitHub sign-in expired, please try again.",
      github_denied: "GitHub sign-in was cancelled.",
      recovering: "Cavix is still starting up. Try again in a minute.",
      github_unconfigured: "GitHub sign-in isn't set up yet. Use email below, or ask the admin to configure GitHub OAuth.",
    };
    showError(messages[errParam] || "GitHub sign-in failed: " + errParam);
  }

  $("form").addEventListener("submit", async (e) => {
    e.preventDefault();
    alertBox.className = "alert alert-error";
    const btn = $("submit");
    btn.disabled = true;
    const original = btn.textContent;
    btn.textContent = isSignup ? "Creating…" : "Logging in…";

    const payload = {
      email: $("email").value.trim(),
      password: $("password").value,
      ...(invite ? { invite } : {}),
    };
    if (isSignup) {
      payload.name = $("name").value.trim();
      payload.org = $("org").value.trim().toLowerCase().replace(/\s+/g, "-");
      if (!payload.org && !invite) { showError("Please enter an organization name."); btn.disabled = false; btn.textContent = original; return; }
      if (payload.password.length < 8) { showError("Password must be at least 8 characters."); btn.disabled = false; btn.textContent = original; return; }
    }

    try {
      const res = await fetch(isSignup ? "/api/auth/signup" : "/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) { showError(data.error || "Something went wrong."); btn.disabled = false; btn.textContent = original; return; }
      location.href = next || "/app";
    } catch (err) {
      showError("Network error, is the server running?");
      btn.disabled = false;
      btn.textContent = original;
    }
  });
})();
