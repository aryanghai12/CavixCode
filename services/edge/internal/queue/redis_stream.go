package queue

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/cavix/edge/internal/canonical"
	"github.com/cavix/edge/internal/resp"
)

// RedisStreamProducer writes ReviewJobs to a Redis Stream via XADD. The whole
// job is stored as a single "job" field holding canonical JSON, which keeps the
// consumer (orchestrator bridge) trivial: read one field, json.parse, done.
//
// Why a Stream and not a list: a consumer group gives the orchestrator
// at-least-once delivery with explicit acks and a pending-entries list, so a
// crash mid-review re-delivers the job instead of losing it.
//
// The connection is reopened when it breaks. Managed Redis closes idle
// connections as a matter of course, and a producer holding one dead socket for
// the life of the process refuses every webhook from that moment on.
type RedisStreamProducer struct {
	mu      sync.Mutex   // RESP client is single-connection; serialize XADDs
	client  *resp.Client // nil when the last one broke and none has been opened since
	addr    string
	opts    resp.Options
	stream  string
	timeout time.Duration
}

// NewRedisStreamProducer dials addr ("host:port") and targets the given stream.
func NewRedisStreamProducer(addr, stream string, timeout time.Duration) (*RedisStreamProducer, error) {
	return NewRedisStreamProducerWithOptions(addr, stream, resp.Options{Timeout: timeout})
}

// NewRedisStreamProducerWithOptions dials with auth/TLS (managed Redis).
func NewRedisStreamProducerWithOptions(addr, stream string, opts resp.Options) (*RedisStreamProducer, error) {
	c, err := resp.DialWithOptions(addr, opts)
	if err != nil {
		return nil, err
	}
	timeout := opts.Timeout
	if timeout == 0 {
		timeout = 3 * time.Second
	}
	return &RedisStreamProducer{client: c, addr: addr, opts: opts, stream: stream, timeout: timeout}, nil
}

// Enqueue serializes job to JSON and XADDs it. Returns the stream entry ID.
func (p *RedisStreamProducer) Enqueue(ctx context.Context, job canonical.ReviewJob) (string, error) {
	payload, err := json.Marshal(job)
	if err != nil {
		return "", fmt.Errorf("marshal review job: %w", err)
	}
	p.mu.Lock()
	defer p.mu.Unlock()

	// Twice at most: once on the connection already open, and once on a fresh one
	// if that turned out to be dead. The usual death is an idle close, which only
	// shows itself on the next command.
	id, err := p.add(ctx, payload)
	var refused *resp.ServerError
	if err == nil || errors.As(err, &refused) || ctx.Err() != nil {
		return id, err
	}
	return p.add(ctx, payload)
}

// add runs one XADD, opening a connection first if there is none. Any failure
// that is not a reply from Redis drops the connection: it is no longer known to
// be in step.
func (p *RedisStreamProducer) add(ctx context.Context, payload []byte) (string, error) {
	// Bounded by the smaller of the context deadline and the timeout, so a slow
	// Redis cannot hold a webhook open.
	deadline := time.Now().Add(p.timeout)
	if d, ok := ctx.Deadline(); ok && d.Before(deadline) {
		deadline = d
	}
	if p.client == nil {
		opts := p.opts
		opts.Timeout = time.Until(deadline)
		if opts.Timeout <= 0 {
			return "", context.DeadlineExceeded
		}
		c, err := resp.DialWithOptions(p.addr, opts)
		if err != nil {
			return "", err
		}
		p.client = c
	}
	if err := p.client.SetDeadline(deadline); err != nil {
		p.drop()
		return "", err
	}

	// XADD <stream> MAXLEN ~ <cap> * job <payload>  ("*" = let Redis assign the ID)
	//
	// Capped. Acked entries are never deleted by a consumer group, so an
	// uncapped stream grows for as long as the deployment lives, and a consumer
	// group recreated at "0" (a renamed group, a Redis that lost its group
	// metadata) would replay every review job ever received. "~" lets Redis trim
	// in whole macro-nodes, which keeps XADD O(1).
	reply, err := p.client.Do("XADD", p.stream, "MAXLEN", "~", streamMaxLen, "*", "job", string(payload))
	if err != nil {
		var refused *resp.ServerError
		if !errors.As(err, &refused) {
			p.drop()
		}
		return "", fmt.Errorf("xadd to %s: %w", p.stream, err)
	}
	id, ok := reply.(string)
	if !ok {
		p.drop()
		return "", fmt.Errorf("xadd: unexpected reply type %T", reply)
	}
	return id, nil
}

func (p *RedisStreamProducer) drop() {
	if p.client != nil {
		_ = p.client.Close()
		p.client = nil
	}
}

// streamMaxLen bounds the stream. Far above any realistic backlog: at 10k the
// orchestrator would have to be down for days of steady traffic to lose a job.
const streamMaxLen = "10000"

// Close closes the underlying connection.
func (p *RedisStreamProducer) Close() error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.client == nil {
		return nil
	}
	return p.client.Close()
}
