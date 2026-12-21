package webhook

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/cavix/edge/internal/queue"
)

type recordingSink struct {
	got []InstallationChange
	err error
}

func (s *recordingSink) Apply(_ context.Context, c InstallationChange) error {
	if s.err != nil {
		return s.err
	}
	s.got = append(s.got, c)
	return nil
}

func TestIsInstallationEvent(t *testing.T) {
	for _, e := range []string{"installation", "installation_repositories", "installation_target"} {
		if !IsInstallationEvent(e) {
			t.Fatalf("expected %q to be an installation event", e)
		}
	}
	for _, e := range []string{"pull_request", "issue_comment", "push", ""} {
		if IsInstallationEvent(e) {
			t.Fatalf("did not expect %q to be an installation event", e)
		}
	}
}

func TestNormalizeInstallationCreated(t *testing.T) {
	body := []byte(`{
	  "action": "created",
	  "installation": {
	    "id": 4242,
	    "account": {"id": 77, "login": "acme-inc", "type": "Organization"},
	    "repository_selection": "selected",
	    "html_url": "https://github.com/organizations/acme-inc/settings/installations/4242",
	    "updated_at": "2026-08-13T10:00:00Z"
	  },
	  "repositories": [{"id": 1, "full_name": "acme-inc/api", "private": true}]
	}`)

	c, err := NormalizeInstallation(body, "d1", "installation")
	if err != nil {
		t.Fatalf("normalize: %v", err)
	}
	if c.InstallationID != 4242 || c.AccountLogin != "acme-inc" || c.AccountType != "Organization" {
		t.Fatalf("wrong identity: %+v", c)
	}
	if c.RepositorySelection != "selected" {
		t.Fatalf("selection = %q", c.RepositorySelection)
	}
	if len(c.Repositories) != 1 || c.Repositories[0].ID != 1 {
		t.Fatalf("repositories not carried: %+v", c.Repositories)
	}
	if c.UpdatedAt != "2026-08-13T10:00:00Z" {
		t.Fatalf("updated_at = %q", c.UpdatedAt)
	}
}

// "all" is not a cosmetic difference. It means repositories created in future
// are automatically in scope, and a snapshot of today's repository list cannot
// express that.
func TestNormalizeInstallationRepositorySelectionAll(t *testing.T) {
	body := []byte(`{"action":"created","installation":{"id":1,"repository_selection":"all","account":{"login":"a"}}}`)
	c, err := NormalizeInstallation(body, "d", "installation")
	if err != nil {
		t.Fatalf("normalize: %v", err)
	}
	if c.RepositorySelection != "all" {
		t.Fatalf("selection = %q", c.RepositorySelection)
	}
}

// An absent selection reads as "selected": the narrowest claim, so a wrong guess
// under-reaches rather than reviewing a repository nobody granted.
func TestNormalizeInstallationDefaultsToSelected(t *testing.T) {
	body := []byte(`{"action":"created","installation":{"id":1,"account":{"login":"a"}}}`)
	c, err := NormalizeInstallation(body, "d", "installation")
	if err != nil {
		t.Fatalf("normalize: %v", err)
	}
	if c.RepositorySelection != "selected" {
		t.Fatalf("selection = %q", c.RepositorySelection)
	}
	if c.UpdatedAt == "" {
		t.Fatal("an unordered delivery is still ordered by arrival")
	}
}

// The repository picker's output. This is the control customers are told to use,
// and before this it had no effect until something else happened to refresh.
func TestNormalizeInstallationRepositoriesDelta(t *testing.T) {
	body := []byte(`{
	  "action": "added",
	  "installation": {"id": 9, "account": {"login": "acme"}, "repository_selection": "selected", "updated_at": "2026-08-13T11:00:00Z"},
	  "repositories_added": [{"id": 2, "full_name": "acme/web", "private": false}],
	  "repositories_removed": [{"id": 1, "full_name": "acme/api", "private": true}]
	}`)
	c, err := NormalizeInstallation(body, "d", "installation_repositories")
	if err != nil {
		t.Fatalf("normalize: %v", err)
	}
	if len(c.Added) != 1 || c.Added[0].ID != 2 {
		t.Fatalf("added: %+v", c.Added)
	}
	if len(c.Removed) != 1 || c.Removed[0].ID != 1 {
		t.Fatalf("removed: %+v", c.Removed)
	}
}

func TestNormalizeInstallationSuspended(t *testing.T) {
	body := []byte(`{"action":"suspend","installation":{"id":1,"account":{"login":"a"},"suspended_at":"2026-08-13T00:00:00Z"}}`)
	c, err := NormalizeInstallation(body, "d", "installation")
	if err != nil {
		t.Fatalf("normalize: %v", err)
	}
	if !c.Suspended {
		t.Fatal("a suspended installation must be reported as suspended, not as deleted")
	}
}

// A rename leaves every stored "owner/name" pointing at nothing. Carrying the
// previous login is what lets those be rewritten instead of silently breaking.
func TestNormalizeInstallationRename(t *testing.T) {
	body := []byte(`{"action":"renamed","installation":{"id":1,"account":{"login":"new-name"}},"changes":{"login":{"from":"old-name"}}}`)
	c, err := NormalizeInstallation(body, "d", "installation_target")
	if err != nil {
		t.Fatalf("normalize: %v", err)
	}
	if c.PreviousLogin != "old-name" || c.AccountLogin != "new-name" {
		t.Fatalf("rename not carried: %+v", c)
	}
}

func TestNormalizeInstallationIgnoresOtherActions(t *testing.T) {
	body := []byte(`{"action":"member_added","installation":{"id":1,"account":{"login":"a"}}}`)
	if _, err := NormalizeInstallation(body, "d", "installation"); !errors.Is(err, ErrNotInstallationEvent) {
		t.Fatalf("expected ErrNotInstallationEvent, got %v", err)
	}
}

func TestNormalizeInstallationRejectsMissingID(t *testing.T) {
	body := []byte(`{"action":"created","installation":{"account":{"login":"a"}}}`)
	if _, err := NormalizeInstallation(body, "d", "installation"); err == nil {
		t.Fatal("a payload with no installation id must not be accepted")
	}
}

func TestHandlerAppliesInstallationEvent(t *testing.T) {
	sink := &recordingSink{}
	h := newTestHandler(queue.NewFakeProducer()).WithInstallations(sink)

	body := []byte(`{"action":"created","installation":{"id":7,"account":{"id":1,"login":"acme","type":"Organization"},"repository_selection":"all","updated_at":"2026-08-13T10:00:00Z"}}`)
	rec := post(t, h, "installation", "d-install", string(body))

	if rec.Code != http.StatusAccepted {
		t.Fatalf("status = %d, body = %s", rec.Code, rec.Body.String())
	}
	if len(sink.got) != 1 || sink.got[0].InstallationID != 7 {
		t.Fatalf("sink did not receive the change: %+v", sink.got)
	}
	var out map[string]string
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	if out["status"] != "applied" {
		t.Fatalf("status field = %q", out["status"])
	}
}

// A deployment with no control-plane wired has nothing to tell, and that is a
// supported configuration. What is never acceptable is REJECTING the delivery:
// GitHub would retry forever an event Cavix has no intention of accepting.
func TestHandlerAcksInstallationWithNoSink(t *testing.T) {
	h := newTestHandler(queue.NewFakeProducer())
	body := []byte(`{"action":"created","installation":{"id":7,"account":{"login":"acme"}}}`)
	rec := post(t, h, "installation", "d-install", string(body))
	if rec.Code != http.StatusAccepted {
		t.Fatalf("status = %d", rec.Code)
	}
}

// Same reasoning when the sink is down: log it, ACK it, and let reconciliation
// repair it. A 500 here turns one dropped update into an indefinite retry loop.
func TestHandlerAcksWhenSinkFails(t *testing.T) {
	h := newTestHandler(queue.NewFakeProducer()).WithInstallations(&recordingSink{err: errors.New("control-plane unreachable")})
	body := []byte(`{"action":"created","installation":{"id":7,"account":{"login":"acme"}}}`)
	rec := post(t, h, "installation", "d-install", string(body))
	if rec.Code != http.StatusAccepted {
		t.Fatalf("status = %d", rec.Code)
	}
	var out map[string]string
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	if out["status"] != "deferred" {
		t.Fatalf("status field = %q", out["status"])
	}
}

func TestHandlerRejectsUnsignedInstallationEvent(t *testing.T) {
	sink := &recordingSink{}
	h := newTestHandler(queue.NewFakeProducer()).WithInstallations(sink)
	req := httptest.NewRequest(http.MethodPost, "/webhook", strings.NewReader(`{"action":"created"}`))
	req.Header.Set("X-GitHub-Event", "installation")
	req.Header.Set(SignatureHeader, "sha256=deadbeef")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d", rec.Code)
	}
	if len(sink.got) != 0 {
		t.Fatal("an unsigned delivery must never reach the sink")
	}
}

// GitHub sends installation timestamps as Unix numbers on some events. Declaring
// them strings rejected the whole delivery.
func TestNormalizeInstallationReadsNumericTimestamps(t *testing.T) {
	body := []byte(`{"action":"created","installation":{"id":1,"account":{"login":"a"},"updated_at":1786615200,"suspended_at":null}}`)
	c, err := NormalizeInstallation(body, "d", "installation")
	if err != nil {
		t.Fatalf("normalize: %v", err)
	}
	if c.UpdatedAt != "2026-08-13T10:00:00Z" || c.Suspended {
		t.Fatalf("updated_at = %q, suspended = %v", c.UpdatedAt, c.Suspended)
	}
}

// Compared as text downstream, so an offset has to be folded into UTC.
func TestNormalizeInstallationTimestampsAreUTC(t *testing.T) {
	body := []byte(`{"action":"created","installation":{"id":1,"account":{"login":"a"},"updated_at":"2026-08-13T12:00:00.000+02:00"}}`)
	c, _ := NormalizeInstallation(body, "d", "installation")
	if c.UpdatedAt != "2026-08-13T10:00:00Z" {
		t.Fatalf("updated_at = %q", c.UpdatedAt)
	}
}

// The real shape of a rename: the account is at the top level.
func TestNormalizeInstallationTargetRename(t *testing.T) {
	body := []byte(`{"action":"renamed","account":{"id":5,"login":"new-name","type":"Organization"},
	  "installation":{"id":1,"node_id":"x"},"changes":{"login":{"from":"old-name"}},"target_type":"Organization"}`)
	c, err := NormalizeInstallation(body, "d", "installation_target")
	if err != nil {
		t.Fatalf("normalize: %v", err)
	}
	if c.AccountLogin != "new-name" || c.PreviousLogin != "old-name" || c.AccountID != 5 {
		t.Fatalf("rename not carried: %+v", c)
	}
}

func waitFor(t *testing.T, what string, ok func() bool) {
	t.Helper()
	for i := 0; i < 200; i++ {
		if ok() {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

// The change that wakes a sleeping control-plane has to survive waking it.
func TestControlPlaneSinkRetriesAnOutage(t *testing.T) {
	var calls, ok int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if atomic.AddInt32(&calls, 1) < 3 {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		if r.Header.Get("authorization") == "Bearer tok" && r.URL.Path == "/api/internal/github/installation" {
			atomic.StoreInt32(&ok, 1)
		}
	}))
	defer srv.Close()
	s := newControlPlaneSink(srv.URL+"/", "tok", time.Second, nil, []time.Duration{time.Millisecond, time.Millisecond, time.Millisecond})
	if err := s.Apply(context.Background(), InstallationChange{InstallationID: 1}); err != nil {
		t.Fatalf("apply: %v", err)
	}
	waitFor(t, "delivery", func() bool { return atomic.LoadInt32(&ok) == 1 })
}

func TestControlPlaneSinkDoesNotRepeatARefusal(t *testing.T) {
	var calls int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		atomic.AddInt32(&calls, 1)
		w.WriteHeader(http.StatusUnauthorized)
	}))
	defer srv.Close()
	s := newControlPlaneSink(srv.URL, "tok", time.Second, nil, []time.Duration{time.Millisecond, time.Millisecond})
	_ = s.Apply(context.Background(), InstallationChange{InstallationID: 1})
	_ = s.Apply(context.Background(), InstallationChange{InstallationID: 2})
	waitFor(t, "both changes", func() bool { return atomic.LoadInt32(&calls) >= 2 })
	time.Sleep(20 * time.Millisecond)
	if n := atomic.LoadInt32(&calls); n != 2 {
		t.Fatalf("calls = %d, want one per change", n)
	}
}
