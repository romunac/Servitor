package main

import (
	"bytes"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// stubAPI answers each telemetry request with the status chosen for its
// body, and records the bodies it saw in order.
type stubAPI struct {
	mu     sync.Mutex
	seen   []string
	status func(body string) int
}

func (s *stubAPI) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	s.mu.Lock()
	s.seen = append(s.seen, string(body))
	s.mu.Unlock()
	w.WriteHeader(s.status(string(body)))
	_, _ = w.Write([]byte(`{"error":"stub"}`))
}

func (s *stubAPI) bodies() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]string(nil), s.seen...)
}

func writeSpool(t *testing.T, lines ...string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "spool.jsonl")
	if err := os.WriteFile(path, []byte(strings.Join(lines, "\n")+"\n"), 0600); err != nil {
		t.Fatal(err)
	}
	return path
}

func readSpool(t *testing.T, path string) []string {
	t.Helper()
	data, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		t.Fatal(err)
	}
	return strings.Split(strings.TrimSpace(string(data)), "\n")
}

func TestSendClassifiesRejections(t *testing.T) {
	for _, tc := range []struct {
		status   int
		ok       bool
		rejected bool
	}{
		{http.StatusAccepted, true, false},
		{http.StatusBadRequest, false, true},
		{http.StatusRequestEntityTooLarge, false, true},
		{http.StatusUnprocessableEntity, false, true},
		{http.StatusUnauthorized, false, false},
		{http.StatusForbidden, false, false},
		{http.StatusTooManyRequests, false, false},
		{http.StatusInternalServerError, false, false},
		{http.StatusServiceUnavailable, false, false},
	} {
		api := &stubAPI{status: func(string) int { return tc.status }}
		server := httptest.NewServer(api)
		err := send(server.URL, "c", []byte(`{}`), server.Client())
		server.Close()
		var rejected *rejectedError
		if (err == nil) != tc.ok || errors.As(err, &rejected) != tc.rejected {
			t.Errorf("status %d: err = %v, want ok=%v rejected=%v", tc.status, err, tc.ok, tc.rejected)
		}
	}
}

func TestFlushDropsRejectedBatchesAndKeepsGoing(t *testing.T) {
	// The first spooled line is too old for the API (400) and the second
	// was cut short by a crash; neither may block the valid ones behind it.
	api := &stubAPI{status: func(body string) int {
		if strings.Contains(body, "stale") || !strings.HasSuffix(body, "}") {
			return http.StatusBadRequest
		}
		return http.StatusAccepted
	}}
	server := httptest.NewServer(api)
	defer server.Close()
	path := writeSpool(t, `{"id":"stale"}`, `{"id":"trunc`, `{"id":"a"}`, `{"id":"b"}`)

	if err := flush(server.URL, "c", path, server.Client()); err != nil {
		t.Fatalf("flush: %v", err)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("spool should be removed once every batch is delivered or dropped (stat err = %v)", err)
	}
	if got := api.bodies(); len(got) != 4 || got[2] != `{"id":"a"}` || got[3] != `{"id":"b"}` {
		t.Fatalf("sent = %q", got)
	}
}

func TestFlushKeepsBatchesOnTransientFailure(t *testing.T) {
	api := &stubAPI{status: func(body string) int {
		switch body {
		case `{"id":"bad"}`:
			return http.StatusBadRequest
		case `{"id":"b"}`:
			return http.StatusServiceUnavailable
		}
		return http.StatusAccepted
	}}
	server := httptest.NewServer(api)
	defer server.Close()
	path := writeSpool(t, `{"id":"a"}`, `{"id":"bad"}`, `{"id":"b"}`, `{"id":"c"}`)

	if err := flush(server.URL, "c", path, server.Client()); err == nil {
		t.Fatal("flush should report the transient failure")
	}
	got := readSpool(t, path)
	if len(got) != 2 || got[0] != `{"id":"b"}` || got[1] != `{"id":"c"}` {
		t.Fatalf("spool after flush = %q, want the failed batch and every later one", got)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0600 {
		t.Fatalf("spool permissions = %o, want 0600", info.Mode().Perm())
	}
}

func TestFlushKeepsBatchesOnAuthFailure(t *testing.T) {
	// A revoked credential is fixed by re-enrolling; the data must survive.
	api := &stubAPI{status: func(string) int { return http.StatusUnauthorized }}
	server := httptest.NewServer(api)
	defer server.Close()
	path := writeSpool(t, `{"id":"a"}`, `{"id":"b"}`)

	if err := flush(server.URL, "c", path, server.Client()); err == nil {
		t.Fatal("flush should report the 401")
	}
	if got := readSpool(t, path); len(got) != 2 {
		t.Fatalf("spool after 401 = %q, want both batches kept", got)
	}
	if got := api.bodies(); len(got) != 1 {
		t.Fatalf("flush should stop at the first 401, sent %d", len(got))
	}
}

func TestDeliverSpoolsTransientFailuresAndDropsRejected(t *testing.T) {
	status := http.StatusServiceUnavailable
	var mu sync.Mutex
	api := &stubAPI{status: func(body string) int {
		if body == `{"id":"invalid"}` {
			return http.StatusBadRequest
		}
		mu.Lock()
		defer mu.Unlock()
		return status
	}}
	server := httptest.NewServer(api)
	defer server.Close()
	client := &http.Client{Timeout: 2 * time.Second}
	path := filepath.Join(t.TempDir(), "data", "spool.jsonl")
	d := &deliveryState{}

	// Outage: the batch is spooled and the outage is noted.
	d.deliver(server.URL, "c", path, []byte(`{"id":"a"}`), client)
	if got := readSpool(t, path); len(got) != 1 || got[0] != `{"id":"a"}` {
		t.Fatalf("spool during outage = %q", got)
	}
	if !d.failing {
		t.Fatal("delivery state should record the outage")
	}

	// While the spool is blocked, a new batch queues behind it unsent: one
	// request per tick (the flush attempt), and order is kept.
	before := len(api.bodies())
	d.deliver(server.URL, "c", path, []byte(`{"id":"b"}`), client)
	if sent := len(api.bodies()) - before; sent != 1 {
		t.Fatalf("made %d requests during the outage, want 1 (the flush attempt)", sent)
	}
	if got := readSpool(t, path); len(got) != 2 || got[0] != `{"id":"a"}` || got[1] != `{"id":"b"}` {
		t.Fatalf("spool during outage = %q, want a then b", got)
	}

	// Recovery: the spool drains in order before the new batch.
	mu.Lock()
	status = http.StatusAccepted
	mu.Unlock()
	d.deliver(server.URL, "c", path, []byte(`{"id":"c"}`), client)
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("spool should be drained after recovery (stat err = %v)", err)
	}
	if d.failing {
		t.Fatal("delivery state should record the recovery")
	}
	got := api.bodies()
	if n := len(got); n < 3 || got[n-3] != `{"id":"a"}` || got[n-2] != `{"id":"b"}` || got[n-1] != `{"id":"c"}` {
		t.Fatalf("sent = %q, want the spooled batches before the new one", got)
	}

	// An invalid batch is dropped, never spooled.
	d.deliver(server.URL, "c", path, []byte(`{"id":"invalid"}`), client)
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("an invalid batch was spooled (stat err = %v)", err)
	}
}

func TestFlushLeavesSpoolUntouchedWhenFirstBatchFails(t *testing.T) {
	// During an outage the first batch fails on every tick; the spool file
	// must not be rewritten (and synced) each time.
	api := &stubAPI{status: func(string) int { return http.StatusServiceUnavailable }}
	server := httptest.NewServer(api)
	defer server.Close()
	path := writeSpool(t, `{"id":"a"}`, `{"id":"b"}`)
	old := time.Now().Add(-time.Hour)
	if err := os.Chtimes(path, old, old); err != nil {
		t.Fatal(err)
	}

	err := flush(server.URL, "c", path, server.Client())
	var blocked *spoolBlockedError
	if !errors.As(err, &blocked) {
		t.Fatalf("flush error = %v, want a spoolBlockedError", err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if !info.ModTime().Equal(old) {
		t.Fatalf("spool was rewritten (mtime %v, want %v)", info.ModTime(), old)
	}
}

func TestAppendBoundedStartsANewLineAfterACutShortOne(t *testing.T) {
	path := filepath.Join(t.TempDir(), "spool.jsonl")
	if err := os.WriteFile(path, []byte(`{"id":"a"}`+"\n"+`{"id":"tru`), 0600); err != nil {
		t.Fatal(err)
	}
	if err := appendBounded(path, []byte(`{"id":"b"}`), spoolLimit); err != nil {
		t.Fatal(err)
	}
	got := readSpool(t, path)
	if len(got) != 3 || got[1] != `{"id":"tru` || got[2] != `{"id":"b"}` {
		t.Fatalf("spool = %q, want the new batch on its own line", got)
	}
}

func TestSendDrainsResponseBodyForReuse(t *testing.T) {
	// A large error body must not stop the connection from being reused.
	var conns int
	var mu sync.Mutex
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusAccepted)
		_, _ = w.Write(bytes.Repeat([]byte("x"), 8*1024))
	}))
	server.Config.ConnState = func(_ net.Conn, state http.ConnState) {
		if state == http.StateNew {
			mu.Lock()
			conns++
			mu.Unlock()
		}
	}
	server.Start()
	defer server.Close()
	client := server.Client()
	for i := 0; i < 3; i++ {
		if err := send(server.URL, "c", []byte(`{}`), client); err != nil {
			t.Fatalf("send: %v", err)
		}
	}
	mu.Lock()
	defer mu.Unlock()
	if conns != 1 {
		t.Fatalf("opened %d connections for 3 sends, want 1 (body not drained)", conns)
	}
}
