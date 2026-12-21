package webhook

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/cavix/edge/internal/canonical"
)

// Bitbucket Data Center (self-hosted Bitbucket Server) ingestion.
//
// It shares a header and a signature scheme with Bitbucket Cloud and nothing
// else. The events have different names ("pr:opened", not
// "pullrequest:created"), and the payload is a different document. The
// orchestrator has had a client for it from the start; without this file no job
// for it could ever be created, so the client was unreachable.
//
// Pull request events only, for the reason given in bitbucket.go.

// BitbucketServerPingEvent is what the "Test connection" button sends.
const BitbucketServerPingEvent = "diagnostics:ping"

// bitbucketServerTriggerEvents are the pull request events worth a review.
//
// "pr:from_ref_updated" is a new push. "pr:modified" is an edited title,
// description or target branch, and also how a draft is marked ready; the
// idempotency key keeps an edited title from costing a second review.
var bitbucketServerTriggerEvents = map[string]bool{
	"pr:opened":           true,
	"pr:from_ref_updated": true,
	"pr:modified":         true,
}

// IsBitbucketServerEvent reports whether an X-Event-Key came from Data Center.
func IsBitbucketServerEvent(event string) bool { return strings.HasPrefix(event, "pr:") }

type bitbucketServerRef struct {
	LatestCommit string `json:"latestCommit"`
	Repository   struct {
		Slug    string `json:"slug"`
		Project struct {
			Key string `json:"key"`
		} `json:"project"`
	} `json:"repository"`
}

// bitbucketServerPullRequestEvent is the strict subset we consume.
type bitbucketServerPullRequestEvent struct {
	PullRequest struct {
		ID     int    `json:"id"`
		Title  string `json:"title"`
		State  string `json:"state"`
		Draft  bool   `json:"draft"`
		Author struct {
			User struct {
				Name string `json:"name"`
			} `json:"user"`
		} `json:"author"`
		FromRef bitbucketServerRef `json:"fromRef"`
		ToRef   bitbucketServerRef `json:"toRef"`
	} `json:"pullRequest"`
}

// NormalizeBitbucketServerPullRequest converts a Data Center event into a job.
func NormalizeBitbucketServerPullRequest(body []byte, deliveryID, event string) (canonical.ReviewJob, error) {
	if !bitbucketServerTriggerEvents[event] {
		return canonical.ReviewJob{}, ErrNotTrigger
	}
	var ev bitbucketServerPullRequestEvent
	if err := json.Unmarshal(body, &ev); err != nil {
		return canonical.ReviewJob{}, fmt.Errorf("decode data center payload: %w", err)
	}
	pr := ev.PullRequest
	if st := strings.ToUpper(pr.State); st == "MERGED" || st == "DECLINED" {
		return canonical.ReviewJob{}, ErrNotTrigger
	}
	// The TARGET repository is the one the pull request lives in. The source may
	// be somebody's fork, and a review posted there would go nowhere.
	project, slug := pr.ToRef.Repository.Project.Key, pr.ToRef.Repository.Slug
	if pr.ID == 0 || project == "" || slug == "" || pr.FromRef.LatestCommit == "" {
		return canonical.ReviewJob{}, errors.New("payload missing required fields (pr id / project / repo / head commit)")
	}

	job := canonical.ReviewJob{
		SchemaVersion: canonical.SchemaVersion,
		Platform:      canonical.PlatformBitbucketServer,
		DeliveryID:    deliveryID,
		Org:           project,
		Repo:          project + "/" + slug,
		PRNumber:      pr.ID,
		Action:        event,
		HeadSHA:       pr.FromRef.LatestCommit,
		BaseSHA:       pr.ToRef.LatestCommit,
		Priority:      canonical.DefaultPriority,
		Title:         pr.Title,
		Author:        pr.Author.User.Name,
		EnqueuedAt:    time.Now().UTC().Format(time.RFC3339),
		Trigger:       canonical.TriggerPullRequest,
	}
	job.IdempotencyKey = headKey(job, changeEvent, pr.Draft)
	return job, nil
}
