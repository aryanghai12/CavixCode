package webhook

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/cavix/edge/internal/canonical"
)

// Command handling: a human types "@cavix review" (or resolve/pause/…) on a PR.
// GitHub delivers that as an `issue_comment` event. We parse the command, confirm
// it targets a pull request, and turn it into a command ReviewJob. Command jobs
// are ALWAYS fresh (never deduped) so re-invoking review re-reviews.

// Recognized commands and their aliases → canonical name.
var commandAliases = map[string]string{
	"review":    "review",
	"re-review": "review",
	"rereview":  "review",
	"full":      "review",
	"resolve":   "resolve",
	"dismiss":   "resolve",
	"pause":     "pause",
	"stop":      "pause",
	"resume":    "resume",
	"start":     "resume",
	"help":      "help",
	"summary":   "summary",
	"summarize": "summary",
	"ask":       "ask",
	"configure": "configure",
	"fix":       "fix",
	"autofix":   "fix",
}

// ParsedCommand is a recognized "@handle <cmd> [args]" instruction.
type ParsedCommand struct {
	Name string
	Args string
}

// SplitHandles turns a handle setting into the list of mentions we answer to.
// It accepts a comma/space separated list ("cavixcode, cavix") so one deployment
// can respond to the GitHub App's slug AND any shorter alias people actually type.
// Handles are returned longest-first so "@cavixcode" never matches as "@cavix".
func SplitHandles(setting string) []string {
	var out []string
	for _, h := range strings.FieldsFunc(setting, func(r rune) bool { return r == ',' || r == ' ' || r == '\t' }) {
		h = strings.TrimSpace(strings.TrimPrefix(h, "@"))
		if h != "" {
			out = append(out, h)
		}
	}
	sort.SliceStable(out, func(i, j int) bool { return len(out[i]) > len(out[j]) })
	return out
}

// ParseCommand finds "@<handle> <command> [args]" in a comment body.
// Quoted lines ("> ...") and fenced code are skipped: replying to somebody's
// "@cavixcode review" by quoting it is not asking for another one.
//
// Rules: a recognized command → that command; a mention followed by other text →
// "ask" (free-text Q&A); a bare mention → "help". Returns ok=false if the bot is
// not mentioned at all.
//
// handle may be a single handle or a comma-separated list; GitHub renders an App
// mention as either "@slug" or "@slug[bot]", so both forms are accepted.
func ParseCommand(body, handle string) (ParsedCommand, bool) {
	handles := SplitHandles(handle)
	if len(handles) == 0 {
		return ParsedCommand{}, false
	}
	alts := make([]string, 0, len(handles))
	for _, h := range handles {
		alts = append(alts, regexp.QuoteMeta(h))
	}
	// Match "@handle" or "@handle[bot]" (case-insensitive), then capture the rest
	// of that line. Alternatives are longest-first, so "@cavixcode review" is not
	// mis-read as a bare "@cavix" mention.
	//
	// Both ends are checked. The character before "@" may not be part of a word,
	// or "ops@cavix.dev" reads as a question for the bot. The one after the handle
	// may not continue a name, or "@cavix-labs" and "@cavix/reviewers", which are
	// other people, do too.
	re := regexp.MustCompile(`(?i)(?:^|[^\w.@/-])@(?:` + strings.Join(alts, "|") + `)(?:\[bot\])?($|[^\w/-].*$)`)
	var m []string
	for _, line := range commandLines(body) {
		if m = re.FindStringSubmatch(line); m != nil {
			break
		}
	}
	if m == nil {
		return ParsedCommand{}, false
	}
	// "@cavixcode, review" and "@cavixcode: review" are the same instruction.
	rest := strings.TrimSpace(strings.TrimLeft(strings.TrimSpace(m[1]), ",:"))
	if rest == "" {
		return ParsedCommand{Name: "help"}, true
	}
	fields := strings.Fields(rest)
	first := strings.ToLower(strings.TrimLeft(fields[0], "-/"))
	if canon, ok := commandAliases[first]; ok {
		args := strings.TrimSpace(strings.TrimPrefix(rest, fields[0]))
		return ParsedCommand{Name: canon, Args: args}, true
	}
	// Mention + free text that isn't a known command → treat as a question.
	return ParsedCommand{Name: "ask", Args: rest}, true
}

// commandLines returns the lines a human wrote as prose: no quotes, no fences.
func commandLines(body string) []string {
	var out []string
	fence := ""
	for _, line := range strings.Split(strings.ReplaceAll(body, "\r\n", "\n"), "\n") {
		t := strings.TrimSpace(line)
		if fence != "" {
			if strings.HasPrefix(t, fence) {
				fence = ""
			}
			continue
		}
		if strings.HasPrefix(t, "```") || strings.HasPrefix(t, "~~~") {
			fence = t[:3]
			continue
		}
		if strings.HasPrefix(t, ">") {
			continue
		}
		out = append(out, line)
	}
	return out
}

// ownCommentMarker opens the hidden marker on every comment Cavix posts.
const ownCommentMarker = "<!-- cavix:"

// IsOwnComment reports whether a comment was posted by Cavix itself.
func IsOwnComment(body string) bool { return strings.Contains(body, ownCommentMarker) }

type issueCommentEvent struct {
	Action string `json:"action"`
	Issue  struct {
		Number      int    `json:"number"`
		Title       string `json:"title"`
		PullRequest *struct {
			URL string `json:"url"`
		} `json:"pull_request"`
	} `json:"issue"`
	Comment struct {
		ID                int64  `json:"id"`
		Body              string `json:"body"`
		AuthorAssociation string `json:"author_association"`
		User              struct {
			Login string `json:"login"`
			Type  string `json:"type"` // "User" or "Bot"
		} `json:"user"`
	} `json:"comment"`
	Repository struct {
		ID       int64  `json:"id"`
		FullName string `json:"full_name"`
		Owner    struct {
			Login string `json:"login"`
		} `json:"owner"`
	} `json:"repository"`
	Installation struct {
		ID int64 `json:"id"`
	} `json:"installation"`
}

// NormalizeIssueComment turns an issue_comment webhook into a command ReviewJob,
// or returns ErrNotTrigger if it isn't a Cavix command on a pull request.
func NormalizeIssueComment(body []byte, deliveryID, handle string) (canonical.ReviewJob, error) {
	var ev issueCommentEvent
	if err := json.Unmarshal(body, &ev); err != nil {
		return canonical.ReviewJob{}, fmt.Errorf("decode issue_comment payload: %w", err)
	}
	if ev.Action != "created" {
		return canonical.ReviewJob{}, ErrNotTrigger // ignore edited/deleted
	}
	if ev.Issue.PullRequest == nil {
		return canonical.ReviewJob{}, ErrNotTrigger // a plain issue, not a PR
	}
	// Never react to our own (or any other bot's) comments: Cavix quotes the
	// command back in its status comments, which would otherwise loop forever.
	// The marker covers a deployment posting with a personal token, whose comments
	// come from an ordinary user account.
	if IsOwnComment(ev.Comment.Body) || strings.EqualFold(ev.Comment.User.Type, "Bot") || strings.HasSuffix(strings.ToLower(ev.Comment.User.Login), "[bot]") {
		return canonical.ReviewJob{}, ErrNotTrigger
	}
	cmd, ok := ParseCommand(ev.Comment.Body, handle)
	if !ok {
		return canonical.ReviewJob{}, ErrNotTrigger // bot not mentioned
	}
	if ev.Repository.ID == 0 || ev.Issue.Number == 0 {
		return canonical.ReviewJob{}, fmt.Errorf("issue_comment missing repo id / issue number")
	}

	org := ev.Repository.Owner.Login
	if org == "" {
		if i := strings.IndexByte(ev.Repository.FullName, '/'); i > 0 {
			org = ev.Repository.FullName[:i]
		}
	}

	job := canonical.ReviewJob{
		SchemaVersion:     canonical.SchemaVersion,
		DeliveryID:        deliveryID,
		Org:               org,
		Repo:              ev.Repository.FullName,
		RepoID:            ev.Repository.ID,
		PRNumber:          ev.Issue.Number,
		Action:            "command",
		InstallationID:    ev.Installation.ID,
		Priority:          canonical.DefaultPriority - 10, // human-invoked → slightly higher priority
		Title:             ev.Issue.Title,
		Author:            ev.Comment.User.Login,
		EnqueuedAt:        time.Now().UTC().Format(time.RFC3339),
		Trigger:           canonical.TriggerCommand,
		Command:           cmd.Name,
		CommandArgs:       cmd.Args,
		CommentID:         ev.Comment.ID,
		AuthorAssociation: ev.Comment.AuthorAssociation,
		ForceFresh:        cmd.Name == "review", // explicit review → fresh, dismiss stale
	}
	// Unique per comment so a command is NEVER deduped — each invocation runs.
	job.IdempotencyKey = commandIdempotencyKey(job)
	return job, nil
}

func commandIdempotencyKey(j canonical.ReviewJob) string {
	h := sha256.New()
	fmt.Fprintf(h, "cmd|%d|%d|%s|%d", j.RepoID, j.PRNumber, j.Command, j.CommentID)
	return hex.EncodeToString(h.Sum(nil))
}

// DefaultAllowedAssociations may trigger commands (prevents drive-by abuse).
var DefaultAllowedAssociations = map[string]bool{
	"OWNER":        true,
	"MEMBER":       true,
	"COLLABORATOR": true,
}

// IsAuthorized reports whether a comment author may run commands.
func IsAuthorized(association string, allowed map[string]bool) bool {
	if allowed == nil {
		allowed = DefaultAllowedAssociations
	}
	return allowed[strings.ToUpper(association)]
}
