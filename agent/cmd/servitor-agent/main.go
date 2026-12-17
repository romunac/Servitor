package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"time"

	"github.com/servitor/agent/internal/collect"
)

type sample struct {
	Name       string    `json:"name"`
	Value      float64   `json:"value"`
	Unit       string    `json:"unit"`
	Source     string    `json:"source,omitempty"`
	ObservedAt time.Time `json:"observedAt"`
}
type batch struct {
	HostID       string   `json:"hostId"`
	AgentVersion string   `json:"agentVersion"`
	Sequence     uint64   `json:"sequence"`
	BatchID      string   `json:"batchId"`
	Metrics      []sample `json:"metrics"`
}

var version = "0.1.0"

// Environment variables that carry secrets. Secrets are never accepted as
// command-line arguments: argv is world-readable through /proc/<pid>/cmdline
// and `ps`, and often ends up in shell history and process-accounting logs.
const (
	envEnrollToken = "SERVITOR_ENROLL_TOKEN"
	envAgentToken  = "SERVITOR_AGENT_TOKEN"
)

func main() {
	api := flag.String("api", "", "Servitor API base URL")
	tokenFile := flag.String("token-file", "", "file holding the development agent bearer token (fallback only; prefer enrollment). Also read from $"+envAgentToken)
	enrollTokenFile := flag.String("enroll-token-file", "", "file holding the one-time enrollment token. Also read from $"+envEnrollToken)
	legacyToken := flag.String("token", "", "REMOVED: secrets on the command line are visible to other users; use --token-file or $"+envAgentToken)
	legacyEnrollToken := flag.String("enroll-token", "", "REMOVED: secrets on the command line are visible to other users; use --enroll-token-file or $"+envEnrollToken)
	credentialFile := flag.String("credential-file", "./data/agent-credential", "file holding the per-agent credential (0600)")
	hostID := flag.String("host-id", "", "registered host UUID")
	interval := flag.Duration("interval", 5*time.Second, "sample interval")
	spool := flag.String("spool", "./data/spool.jsonl", "bounded offline spool file")
	showVersion := flag.Bool("version", false, "print the agent version and exit")
	listSensors := flag.Bool("list-sensors", false, "print discovered temperature sensors as JSON and exit")
	flag.Parse()
	if *showVersion {
		fmt.Println(version)
		return
	}
	if *listSensors {
		if err := printSensors(os.Stdout); err != nil {
			log.Fatal(err)
		}
		return
	}
	if *api == "" || *hostID == "" {
		log.Fatal("--api and --host-id are required")
	}
	if *interval < time.Second {
		log.Fatal("--interval must be at least 1s")
	}
	if *legacyToken != "" || *legacyEnrollToken != "" {
		log.Fatalf("--token and --enroll-token are no longer accepted because command-line arguments are visible to every local user; use --token-file/--enroll-token-file or $%s/$%s", envAgentToken, envEnrollToken)
	}
	enrollToken, err := readSecret(*enrollTokenFile, envEnrollToken)
	if err != nil {
		log.Fatalf("enrollment token: %v", err)
	}
	token, err := readSecret(*tokenFile, envAgentToken)
	if err != nil {
		log.Fatalf("agent token: %v", err)
	}
	client := &http.Client{Timeout: 4 * time.Second}
	credential, err := resolveCredential(*api, enrollToken, *credentialFile, token, *hostID, client)
	if err != nil {
		log.Fatalf("credential: %v", err)
	}
	// SIGTERM (systemctl stop, an upgrade or rollback) and SIGINT end the loop
	// between ticks, so a batch being sent or spooled is finished rather than
	// cut off mid-write.
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, os.Interrupt)
	defer stop()
	ticker := time.NewTicker(*interval)
	defer ticker.Stop()
	var sequence uint64
	link := &deliveryState{}
	for {
		select {
		case <-ctx.Done():
			log.Print("stopping")
			return
		case <-ticker.C:
		}
		sequence++
		metrics := collect.Read()
		if len(metrics) == 0 {
			log.Print("no supported metrics collected")
			continue
		}
		id, err := uuid()
		if err != nil {
			log.Printf("batch id: %v", err)
			continue
		}
		// One timestamp for the whole batch: its samples are one reading.
		observedAt := time.Now().UTC()
		body := batch{HostID: *hostID, AgentVersion: version, Sequence: sequence, BatchID: id, Metrics: make([]sample, 0, len(metrics))}
		for _, m := range metrics {
			body.Metrics = append(body.Metrics, sample{Name: m.Name, Value: m.Value, Unit: m.Unit, Source: m.Source, ObservedAt: observedAt})
		}
		payload, err := json.Marshal(body)
		if err != nil {
			log.Printf("encode: %v", err)
			continue
		}
		link.deliver(*api, credential, *spool, payload, client)
	}
}

// spoolLimit bounds the offline spool file.
const spoolLimit = 5 * 1024 * 1024

// deliveryState remembers whether the last delivery failed, so that an API
// outage is logged once when it starts and once when it ends rather than on
// every tick.
type deliveryState struct {
	failing bool
}

// deliver sends spooled batches first, then payload. A batch that fails for
// a reason that may pass (network error, 5xx, 429, revoked or mismatched
// credential) is spooled for a later attempt; a batch the server rejected as
// invalid is dropped, because resending it can never succeed.
//
// While older batches are still waiting in the spool because the API is
// unreachable, payload is appended behind them without being sent: that
// keeps batches in order, and spends one request timeout per tick instead of
// two, so a slow outage does not stretch the sample interval.
func (d *deliveryState) deliver(api, credential, spoolPath string, payload []byte, client *http.Client) {
	flushErr := flush(api, credential, spoolPath, client)
	var sendErr error
	var blocked *spoolBlockedError
	if errors.As(flushErr, &blocked) {
		sendErr = blocked
	} else {
		sendErr = send(api, credential, payload, client)
	}
	var rejected *rejectedError
	switch {
	case sendErr == nil:
	case errors.As(sendErr, &rejected):
		log.Printf("dropping batch: %v", sendErr)
	default:
		if err := appendBounded(spoolPath, payload, spoolLimit); err != nil {
			log.Printf("buffer failed: %v", err)
		}
	}

	failure := sendErr
	if failure == nil || errors.As(failure, &rejected) {
		failure = flushErr
	}
	switch {
	case failure != nil && !d.failing:
		d.failing = true
		log.Printf("telemetry delivery failing, spooling to %s: %v", spoolPath, failure)
	case failure == nil && d.failing:
		d.failing = false
		log.Print("telemetry delivery recovered")
	}
}

// printSensors writes the temperature sensor discovery report: every
// candidate input with its status, so a host with no usable sensor shows
// "sensors": [] rather than a reading.
func printSensors(w io.Writer) error {
	sensors := collect.DiscoverTemperatures()
	ok := 0
	for _, s := range sensors {
		if s.Status == "ok" {
			ok++
		}
	}
	enc := json.NewEncoder(w)
	enc.SetIndent("", "  ")
	return enc.Encode(struct {
		AgentVersion string                 `json:"agentVersion"`
		Usable       int                    `json:"usableSensors"`
		Sensors      []collect.SensorReport `json:"sensors"`
	}{version, ok, append([]collect.SensorReport{}, sensors...)})
}

// readSecret returns a secret from a file (preferred) or an environment
// variable, never from argv. The environment variable is cleared once read
// so that child processes do not inherit it.
func readSecret(path, envName string) (string, error) {
	if path != "" {
		data, err := os.ReadFile(path)
		if err != nil {
			return "", err
		}
		return strings.TrimSpace(string(data)), nil
	}
	value := strings.TrimSpace(os.Getenv(envName))
	_ = os.Unsetenv(envName)
	return value, nil
}

// resolveCredential picks the per-agent credential, in priority order:
//  1. enrol once with the enrollment token and store the returned credential;
//  2. load it from the credential file;
//  3. fall back to the development token (development only; the server rejects it
//     outside development mode).
//
// The credential value is never logged.
func resolveCredential(api, enrollToken, credentialFile, token, hostID string, client *http.Client) (string, error) {
	if enrollToken != "" {
		credential, err := enroll(api, enrollToken, hostID, client)
		if err == nil {
			if err := saveCredential(credentialFile, credential); err != nil {
				return "", err
			}
			return credential, nil
		}
		// A restart with the same one-time token still in the environment
		// must not stop an agent that already enrolled: keep the credential
		// it stored then. Any other failure is reported as it is.
		var spent *enrollmentError
		if !errors.As(err, &spent) || !spent.tokenSpent() {
			return "", err
		}
		stored, loadErr := loadCredential(credentialFile)
		if loadErr != nil || stored == "" {
			return "", err
		}
		log.Printf("%v; using the credential already stored in %s (remove the enrollment token from the environment)", err, credentialFile)
		return stored, nil
	}
	stored, err := loadCredential(credentialFile)
	if err == nil && stored != "" {
		return stored, nil
	}
	if err != nil && !os.IsNotExist(err) {
		return "", err
	}
	if token != "" {
		return token, nil
	}
	return "", fmt.Errorf("provide an enrollment token ($%s or --enroll-token-file), a credential file at %s, or a development token ($%s or --token-file)", envEnrollToken, credentialFile, envAgentToken)
}

// enrollmentError is a refused enrollment. code is the API's error code
// (such as enrollment_expired) when the response carried one.
type enrollmentError struct {
	status string
	code   string
}

func (e *enrollmentError) Error() string {
	if e.code == "" {
		return "enrollment failed: " + e.status
	}
	return fmt.Sprintf("enrollment failed: %s (%s)", e.status, e.code)
}

// tokenSpent reports whether the token was valid once but can no longer be
// used, which is what a restart with an old token looks like.
func (e *enrollmentError) tokenSpent() bool {
	return e.code == "enrollment_already_used" || e.code == "enrollment_expired"
}

// errorCodePattern limits what is copied from a response into a log line to
// the API's own short snake_case codes.
var errorCodePattern = regexp.MustCompile(`^[a-z][a-z0-9_]{0,63}$`)

// errorCode returns the "error" field of an API error body, or "" when the
// body has none or it does not look like an API error code.
func errorCode(body []byte) string {
	var parsed struct {
		Error string `json:"error"`
	}
	if json.Unmarshal(body, &parsed) != nil || !errorCodePattern.MatchString(parsed.Error) {
		return ""
	}
	return parsed.Error
}

// enroll exchanges a single-use enrollment token for a per-agent
// credential, which the server returns once only.
func enroll(api, enrollToken, hostID string, client *http.Client) (string, error) {
	request := map[string]string{"enrollmentToken": enrollToken, "hostId": hostID, "agentVersion": version}
	// The hostname names the host in the dashboard and in alerts until an
	// admin renames it. Enrollment does not depend on it.
	if name, err := os.Hostname(); err == nil && name != "" {
		request["hostname"] = name
	}
	payload, err := json.Marshal(request)
	if err != nil {
		return "", err
	}
	req, err := http.NewRequest(http.MethodPost, strings.TrimRight(api, "/")+"/v1/agents/enroll", bytes.NewReader(payload))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseDrain))
	if err != nil {
		return "", err
	}
	if resp.StatusCode != http.StatusCreated {
		return "", &enrollmentError{status: resp.Status, code: errorCode(body)}
	}
	var result struct {
		Credential string `json:"credential"`
	}
	if err := json.Unmarshal(body, &result); err != nil {
		return "", err
	}
	if result.Credential == "" {
		return "", fmt.Errorf("enrollment response contained no credential")
	}
	return result.Credential, nil
}

// ensurePrivateDir creates dir with owner-only permissions, and tightens
// the permissions of a directory that already exists (MkdirAll leaves an
// existing directory's mode untouched).
func ensurePrivateDir(dir string) error {
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	info, err := os.Stat(dir)
	if err != nil {
		return err
	}
	if info.Mode().Perm()&0077 != 0 {
		return os.Chmod(dir, 0700)
	}
	return nil
}

// writePrivateFile atomically replaces path with data, readable by the owner
// only. os.WriteFile applies its mode only when it creates the file, so an
// existing file with loose permissions (or a pre-planted one) would keep
// them; writing a fresh temporary file and renaming it over path avoids
// that and never leaves a partially written file behind.
func writePrivateFile(path string, data []byte) error {
	dir := filepath.Dir(path)
	if err := ensurePrivateDir(dir); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, "."+filepath.Base(path)+".tmp-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	defer os.Remove(tmpName) // no-op after a successful rename
	if err := tmp.Chmod(0600); err != nil {
		tmp.Close()
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmpName, path)
}

// saveCredential stores the credential with owner-only permissions.
func saveCredential(path, credential string) error {
	return writePrivateFile(path, []byte(credential+"\n"))
}

// loadCredential reads a credential previously stored by saveCredential.
// Like ssh with private keys, it refuses a credential file that other users
// can read or write, or that is not a regular file.
func loadCredential(path string) (string, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return "", err
	}
	if !info.Mode().IsRegular() {
		return "", fmt.Errorf("credential file %s is not a regular file", path)
	}
	if info.Mode().Perm()&0077 != 0 {
		return "", fmt.Errorf("credential file %s has permissions %o; it must be accessible by its owner only (chmod 600)", path, info.Mode().Perm())
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(string(data)), nil
}

// spoolBlockedError reports that flush stopped at a spooled batch the API
// did not accept for a reason that may pass (network error, 5xx, 429, 401),
// so the spool still holds batches waiting to be delivered.
type spoolBlockedError struct {
	err error
}

func (e *spoolBlockedError) Error() string { return e.err.Error() }
func (e *spoolBlockedError) Unwrap() error { return e.err }

// rejectedError reports a batch the server refused as malformed or too
// large. Sending the same bytes again cannot succeed.
type rejectedError struct {
	status string
}

func (e *rejectedError) Error() string {
	return "server rejected the batch as invalid: " + e.status
}

// permanentRejection reports whether a telemetry response status means the
// batch itself is unacceptable. Authentication failures (401, 403) are not
// included: the batch may still be delivered after the credential is fixed.
func permanentRejection(code int) bool {
	switch code {
	case http.StatusBadRequest, http.StatusRequestEntityTooLarge, http.StatusUnprocessableEntity:
		return true
	}
	return false
}

// maxResponseDrain bounds how much of a response body is read so that the
// connection can be reused for the next request.
const maxResponseDrain = 64 * 1024

func send(api, token string, payload []byte, client *http.Client) error {
	req, err := http.NewRequest(http.MethodPost, strings.TrimRight(api, "/")+"/v1/telemetry", bytes.NewReader(payload))
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, maxResponseDrain))
	if resp.StatusCode == http.StatusAccepted {
		return nil
	}
	if permanentRejection(resp.StatusCode) {
		return &rejectedError{status: resp.Status}
	}
	return fmt.Errorf("server returned %s", resp.Status)
}

func appendBounded(path string, data []byte, limit int64) error {
	if err := ensurePrivateDir(filepath.Dir(path)); err != nil {
		return err
	}
	info, err := os.Stat(path)
	if err == nil && info.Size()+int64(len(data))+1 > limit {
		return fmt.Errorf("spool limit reached; oldest data retained")
	}
	if err != nil && !os.IsNotExist(err) {
		return err
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_RDWR, 0600)
	if err != nil {
		return err
	}
	defer f.Close()
	// A crash mid-write can leave the last line without its newline; start
	// a new line so this batch is not glued onto the cut-short one.
	prefix := ""
	if info != nil && info.Size() > 0 {
		last := make([]byte, 1)
		if _, err := f.ReadAt(last, info.Size()-1); err == nil && last[0] != '\n' {
			prefix = "\n"
		}
	}
	_, err = fmt.Fprintf(f, "%s%s\n", prefix, data)
	return err
}

// flush sends the spooled batches in order and removes the spool once all
// are delivered. It stops at the first batch that fails for a reason that
// may pass and keeps it and every later batch. A batch the server rejects as
// invalid (for example one older than the API accepts, or a line cut short
// by a crash) is dropped, so that it cannot block the spool for good.
func flush(api, token, path string, client *http.Client) error {
	data, err := os.ReadFile(path)
	if os.IsNotExist(err) || len(data) == 0 {
		return nil
	}
	if err != nil {
		return err
	}
	lines := bytes.Split(bytes.TrimSpace(data), []byte("\n"))
	dropped := 0
	for i, line := range lines {
		if len(bytes.TrimSpace(line)) == 0 {
			continue
		}
		err := send(api, token, line, client)
		var rejected *rejectedError
		if errors.As(err, &rejected) {
			dropped++
			continue
		}
		if err != nil {
			if dropped > 0 {
				log.Printf("dropped %d spooled batches the server rejected as invalid", dropped)
			}
			// Rewrite the spool only when something left it: during an
			// outage the first batch fails on every tick, and rewriting (and
			// syncing) up to spoolLimit bytes each time would only wear the disk.
			if i > 0 {
				remainder := bytes.Join(lines[i:], []byte("\n"))
				if werr := writePrivateFile(path, append(remainder, '\n')); werr != nil {
					return werr
				}
			}
			return &spoolBlockedError{err: err}
		}
	}
	if dropped > 0 {
		log.Printf("dropped %d spooled batches the server rejected as invalid", dropped)
	}
	return os.Remove(path)
}

func uuid() (string, error) {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	s := hex.EncodeToString(b)
	return fmt.Sprintf("%s-%s-%s-%s-%s", s[:8], s[8:12], s[12:16], s[16:20], s[20:]), nil
}
