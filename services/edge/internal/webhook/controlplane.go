package webhook

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"time"
)

// ControlPlaneSink forwards installation lifecycle changes to the control-plane,
// which is the service that owns the installation record.
//
// The split is deliberate. The edge is the only service holding the GitHub App's
// webhook secret, so it is the only one that can authenticate a delivery; the
// control-plane is the only service holding the workspace and its repositories,
// so it is the only one that can act on it. Forwarding one small authenticated
// message between them beats giving either service the other's secrets.
//
// Delivery happens on a background worker, one change at a time and in order.
// GitHub is answered straight away and the control-plane is retried for a couple
// of minutes, because a control-plane on a free host takes most of a minute to
// wake: posting to it inside the webhook's own time budget meant the change that
// woke it up was the change that got lost.
type ControlPlaneSink struct {
	baseURL string
	token   string
	client  *http.Client
	pending chan InstallationChange
	backoff []time.Duration
	log     *slog.Logger
}

// sinkBacklog is how many changes may wait. Installs are rare, so a full backlog
// means the control-plane has been unreachable for a long time.
const sinkBacklog = 256

// NewControlPlaneSink builds a sink, or nil when it is not configured.
//
// Nil is a supported state, not a failure: a deployment with no control-plane
// (the offline demo, an edge-only test rig) has nothing to tell, and the handler
// acknowledges these deliveries and moves on rather than failing every one.
func NewControlPlaneSink(baseURL, token string, timeout time.Duration, log *slog.Logger) *ControlPlaneSink {
	return newControlPlaneSink(baseURL, token, timeout, log,
		[]time.Duration{2 * time.Second, 10 * time.Second, 30 * time.Second, 60 * time.Second})
}

func newControlPlaneSink(baseURL, token string, timeout time.Duration, log *slog.Logger, backoff []time.Duration) *ControlPlaneSink {
	baseURL = strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if baseURL == "" || strings.TrimSpace(token) == "" {
		return nil
	}
	if timeout <= 0 {
		timeout = 60 * time.Second
	}
	s := &ControlPlaneSink{
		baseURL: baseURL,
		token:   token,
		client:  &http.Client{Timeout: timeout},
		pending: make(chan InstallationChange, sinkBacklog),
		backoff: backoff,
		log:     log,
	}
	go s.run()
	return s
}

// Apply accepts one change for delivery. It fails only when the backlog is full,
// and the handler ACKs either way.
func (s *ControlPlaneSink) Apply(_ context.Context, change InstallationChange) error {
	select {
	case s.pending <- change:
		return nil
	default:
		return errors.New("too many installation changes are already waiting for the control-plane")
	}
}

func (s *ControlPlaneSink) run() {
	for change := range s.pending {
		var err error
		for attempt := 0; ; attempt++ {
			if err = s.deliver(change); err == nil || attempt >= len(s.backoff) {
				break
			}
			// A refusal is an answer. Only an outage is worth asking again.
			var refused *refusedError
			if errors.As(err, &refused) {
				break
			}
			time.Sleep(s.backoff[attempt])
		}
		if err != nil && s.log != nil {
			s.log.Error("installation change not applied; the dashboard repairs it on its next refresh",
				"installation", change.InstallationID, "action", change.Action, "err", err.Error())
		}
	}
}

// refusedError is a 4xx: the control-plane heard the change and said no.
type refusedError struct{ status int }

func (e *refusedError) Error() string { return fmt.Sprintf("control-plane returned %d", e.status) }

func (s *ControlPlaneSink) deliver(change InstallationChange) error {
	payload, err := json.Marshal(change)
	if err != nil {
		return fmt.Errorf("encode installation change: %w", err)
	}
	req, err := http.NewRequest(
		http.MethodPost, s.baseURL+"/api/internal/github/installation", bytes.NewReader(payload))
	if err != nil {
		return err
	}
	req.Header.Set("content-type", "application/json")
	req.Header.Set("authorization", "Bearer "+s.token)

	res, err := s.client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, 1<<20))
	if res.StatusCode >= 400 && res.StatusCode < 500 {
		return &refusedError{status: res.StatusCode}
	}
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return fmt.Errorf("control-plane returned %d", res.StatusCode)
	}
	return nil
}
