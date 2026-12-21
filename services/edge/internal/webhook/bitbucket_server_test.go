package webhook

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/cavix/edge/internal/canonical"
	"github.com/cavix/edge/internal/queue"
)

const dataCenterPR = `{
  "eventKey": "pr:opened",
  "actor": {"name": "ada"},
  "pullRequest": {
    "id": 11, "title": "Fix refunds", "state": "OPEN", "draft": false,
    "author": {"user": {"name": "ada"}},
    "fromRef": {"latestCommit": "headsha", "repository": {"slug": "payments", "project": {"key": "~ADA"}}},
    "toRef": {"latestCommit": "basesha", "repository": {"slug": "payments", "project": {"key": "PAY"}}}
  }
}`

func postBitbucket(h *Handler, event, body, sig string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodPost, "/webhook", strings.NewReader(body))
	req.Header.Set(BitbucketEventHeader, event)
	req.Header.Set(BitbucketSignatureHeader, sig)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func TestDataCenterPullRequestIsQueuedForItsOwnClient(t *testing.T) {
	q := queue.NewFakeProducer()
	h := newTestHandler(q).WithBitbucket("bb-secret")
	rec := postBitbucket(h, "pr:opened", dataCenterPR, sign("bb-secret", []byte(dataCenterPR)))
	if rec.Code != http.StatusAccepted || q.Len() != 1 {
		t.Fatalf("status %d, queued %d: %s", rec.Code, q.Len(), rec.Body.String())
	}
	job := q.Jobs()[0]
	if job.Platform != canonical.PlatformBitbucketServer || job.Org != "PAY" || job.Repo != "PAY/payments" {
		t.Fatalf("wrong target: %+v (the target repository, never the fork)", job)
	}
	if job.PRNumber != 11 || job.HeadSHA != "headsha" || job.BaseSHA != "basesha" || job.Author != "ada" {
		t.Fatalf("fields wrong: %+v", job)
	}
}

func TestDataCenterNeedsAValidSignatureButAnswersItsConnectionTest(t *testing.T) {
	q := queue.NewFakeProducer()
	h := newTestHandler(q).WithBitbucket("bb-secret")
	if rec := postBitbucket(h, "pr:opened", dataCenterPR, "sha256=00"); rec.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401", rec.Code)
	}
	if rec := postBitbucket(h, BitbucketServerPingEvent, `{"test":true}`, ""); rec.Code != http.StatusOK {
		t.Fatalf("connection test = %d, want 200", rec.Code)
	}
	if q.Len() != 0 {
		t.Fatal("neither may enqueue")
	}
}

// One commit is one review, however many times the title is edited, and lifting a
// draft is a new occasion even though the commit has not moved.
func TestHeadKeyIsPerCommitAndPerDraftState(t *testing.T) {
	key := func(event, body string) string {
		t.Helper()
		job, err := NormalizeBitbucketServerPullRequest([]byte(body), "", event)
		if err != nil {
			t.Fatalf("normalize: %v", err)
		}
		return job.IdempotencyKey
	}
	opened := key("pr:opened", dataCenterPR)
	if opened != key("pr:modified", strings.Replace(dataCenterPR, "Fix refunds", "Fix all refunds", 1)) {
		t.Fatal("an edited title must not cost a second review")
	}
	if opened == key("pr:from_ref_updated", strings.Replace(dataCenterPR, "headsha", "newsha", 1)) {
		t.Fatal("a new commit is new work")
	}
	if opened == key("pr:modified", strings.Replace(dataCenterPR, `"draft": false`, `"draft": true`, 1)) {
		t.Fatal("a draft and a ready pull request are different occasions")
	}
}
