package queue

import (
	"bufio"
	"context"
	"net"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/cavix/edge/internal/canonical"
)

// fakeRedis is a loopback TCP server that speaks just enough RESP to accept one
// XADD and reply with a stream entry ID. It lets us test the real wire encoding
// of RedisStreamProducer without a running Redis (fully hermetic).
type fakeRedis struct {
	ln       net.Listener
	gotArgs  []string
	gotReady chan struct{}
}

func startFakeRedis(t *testing.T) *fakeRedis {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	f := &fakeRedis{ln: ln, gotReady: make(chan struct{})}
	go f.serve()
	t.Cleanup(func() { _ = ln.Close() })
	return f
}

func (f *fakeRedis) addr() string { return f.ln.Addr().String() }

func (f *fakeRedis) serve() {
	conn, err := f.ln.Accept()
	if err != nil {
		return
	}
	defer conn.Close()
	r := bufio.NewReader(conn)

	// Parse one RESP array of bulk strings (the command).
	line, _ := r.ReadString('\n')
	if !strings.HasPrefix(line, "*") {
		return
	}
	n := atoi(strings.TrimSpace(line[1:]))
	args := make([]string, 0, n)
	for i := 0; i < n; i++ {
		hdr, _ := r.ReadString('\n') // $len
		l := atoi(strings.TrimSpace(hdr[1:]))
		buf := make([]byte, l+2) // value + CRLF
		_, _ = readFull(r, buf)
		args = append(args, string(buf[:l]))
	}
	f.gotArgs = args
	close(f.gotReady)

	// Reply with a bulk-string stream ID, as real XADD does.
	_, _ = conn.Write([]byte("$15\r\n1700000000000-0\r\n"))
}

func TestRedisStreamProducer_XADDWireFormat(t *testing.T) {
	f := startFakeRedis(t)
	p, err := NewRedisStreamProducer(f.addr(), "cavix:reviewjobs", 2*time.Second)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer p.Close()

	job := canonical.ReviewJob{
		SchemaVersion: "1", Repo: "acme/widget", PRNumber: 7, HeadSHA: "abc",
		IdempotencyKey: "key-1",
	}
	id, err := p.Enqueue(context.Background(), job)
	if err != nil {
		t.Fatalf("enqueue: %v", err)
	}
	if id != "1700000000000-0" {
		t.Fatalf("returned id = %q, want the stream entry id", id)
	}

	select {
	case <-f.gotReady:
	case <-time.After(2 * time.Second):
		t.Fatal("fake redis never received the command")
	}

	// Expect: XADD cavix:reviewjobs MAXLEN ~ 10000 * job <json>
	if len(f.gotArgs) != 8 {
		t.Fatalf("got %d args, want 8: %v", len(f.gotArgs), f.gotArgs)
	}
	if f.gotArgs[0] != "XADD" || f.gotArgs[1] != "cavix:reviewjobs" || f.gotArgs[2] != "MAXLEN" || f.gotArgs[3] != "~" ||
		f.gotArgs[4] != "10000" || f.gotArgs[5] != "*" || f.gotArgs[6] != "job" {
		t.Fatalf("command framing wrong: %v", f.gotArgs[:7])
	}
	if !strings.Contains(f.gotArgs[7], `"repo":"acme/widget"`) || !strings.Contains(f.gotArgs[7], `"idempotency_key":"key-1"`) {
		t.Fatalf("job payload not the canonical JSON: %s", f.gotArgs[7])
	}
}

func atoi(s string) int {
	n := 0
	neg := false
	for i, c := range s {
		if i == 0 && c == '-' {
			neg = true
			continue
		}
		if c < '0' || c > '9' {
			break
		}
		n = n*10 + int(c-'0')
	}
	if neg {
		return -n
	}
	return n
}

// readFull is duplicated minimally here to read an exact byte count from the
// bufio.Reader in the fake server.
func readFull(r *bufio.Reader, buf []byte) (int, error) {
	total := 0
	for total < len(buf) {
		n, err := r.Read(buf[total:])
		total += n
		if err != nil {
			return total, err
		}
	}
	return total, nil
}

// scriptedRedis answers one behaviour per accepted connection.
func scriptedRedis(t *testing.T, conns ...func(net.Conn, *bufio.Reader)) (string, *int32) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	var accepted int32
	go func() {
		for _, serve := range conns {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			atomic.AddInt32(&accepted, 1)
			go serve(conn, bufio.NewReader(conn))
		}
	}()
	return ln.Addr().String(), &accepted
}

func readCommand(r *bufio.Reader) bool {
	line, err := r.ReadString('\n')
	if err != nil {
		return false
	}
	for i := 0; i < atoi(strings.TrimSpace(line[1:])); i++ {
		hdr, err := r.ReadString('\n')
		if err != nil {
			return false
		}
		if _, err := readFull(r, make([]byte, atoi(strings.TrimSpace(hdr[1:]))+2)); err != nil {
			return false
		}
	}
	return true
}

func answerWith(reply string) func(net.Conn, *bufio.Reader) {
	return func(c net.Conn, r *bufio.Reader) {
		for readCommand(r) {
			_, _ = c.Write([]byte(reply))
		}
	}
}

// Managed Redis closes idle connections. That used to end the edge's career:
// every later webhook failed on the same dead socket until somebody restarted it.
func TestRedisStreamProducer_ReconnectsAfterTheConnectionDrops(t *testing.T) {
	addr, accepted := scriptedRedis(t,
		func(c net.Conn, _ *bufio.Reader) { _ = c.Close() },
		answerWith("$3\r\n1-0\r\n"),
	)
	p, err := NewRedisStreamProducer(addr, "s", 2*time.Second)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer p.Close()
	time.Sleep(20 * time.Millisecond) // let the close arrive
	id, err := p.Enqueue(context.Background(), canonical.ReviewJob{Repo: "a/b"})
	if err != nil || id != "1-0" {
		t.Fatalf("id = %q, err = %v; the job must survive a dropped connection", id, err)
	}
	if atomic.LoadInt32(accepted) != 2 {
		t.Fatalf("expected a second connection, got %d", atomic.LoadInt32(accepted))
	}
}

// After a timeout the late reply is still coming. Reusing the connection hands
// that reply to the NEXT job.
func TestRedisStreamProducer_DoesNotReuseAConnectionThatTimedOut(t *testing.T) {
	addr, accepted := scriptedRedis(t,
		func(_ net.Conn, r *bufio.Reader) { readCommand(r) }, // never answers
		answerWith("$3\r\n2-0\r\n"),
	)
	p, err := NewRedisStreamProducer(addr, "s", 2*time.Second)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer p.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	if _, err := p.Enqueue(ctx, canonical.ReviewJob{}); err == nil {
		t.Fatal("a silent Redis must be an error, not a success")
	}
	id, err := p.Enqueue(context.Background(), canonical.ReviewJob{})
	if err != nil || id != "2-0" {
		t.Fatalf("id = %q, err = %v", id, err)
	}
	if atomic.LoadInt32(accepted) != 2 {
		t.Fatalf("expected a fresh connection, got %d", atomic.LoadInt32(accepted))
	}
}

// A refusal is an answer: retrying it, or reconnecting over it, changes nothing.
func TestRedisStreamProducer_KeepsTheConnectionOnAServerError(t *testing.T) {
	addr, accepted := scriptedRedis(t, answerWith("-OOM command not allowed\r\n"))
	p, err := NewRedisStreamProducer(addr, "s", 2*time.Second)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer p.Close()
	for i := 0; i < 2; i++ {
		if _, err := p.Enqueue(context.Background(), canonical.ReviewJob{}); err == nil || !strings.Contains(err.Error(), "OOM") {
			t.Fatalf("err = %v, want Redis's own message", err)
		}
	}
	if atomic.LoadInt32(accepted) != 1 {
		t.Fatalf("connections = %d, want 1", atomic.LoadInt32(accepted))
	}
}
