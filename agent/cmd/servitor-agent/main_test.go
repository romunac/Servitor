package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestCredentialFileRoundTrip(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "agent-credential")

	if err := saveCredential(path, "secret-credential"); err != nil {
		t.Fatalf("saveCredential: %v", err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatalf("stat: %v", err)
	}
	if info.Mode().Perm() != 0600 {
		t.Fatalf("credential file permissions = %o, want 0600", info.Mode().Perm())
	}
	got, err := loadCredential(path)
	if err != nil {
		t.Fatalf("loadCredential: %v", err)
	}
	if got != "secret-credential" {
		t.Fatalf("loaded credential = %q, want %q", got, "secret-credential")
	}
	if _, err := loadCredential(filepath.Join(dir, "missing")); err == nil {
		t.Fatal("loadCredential of a missing file should fail")
	}
}

func TestEnrollThenTelemetryAgainstStub(t *testing.T) {
	var sawEnrollToken, sawAuth string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/agents/enroll":
			// The enrollment token is in the body, not a header; the stub
			// only needs to prove the flow, so it returns a credential.
			sawEnrollToken = r.Header.Get("Content-Type")
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusCreated)
			_, _ = w.Write([]byte(`{"credential":"per-agent-credential","hostId":"host-1","tenantId":"tenant-1"}`))
		case "/v1/telemetry":
			sawAuth = r.Header.Get("Authorization")
			w.WriteHeader(http.StatusAccepted)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()

	client := &http.Client{Timeout: 2 * time.Second}
	credential, err := enroll(server.URL, "one-time-enrollment-token", "host-1", client)
	if err != nil {
		t.Fatalf("enroll: %v", err)
	}
	if credential != "per-agent-credential" {
		t.Fatalf("credential = %q, want %q", credential, "per-agent-credential")
	}
	if sawEnrollToken != "application/json" {
		t.Fatalf("enroll request content-type = %q", sawEnrollToken)
	}
	if err := send(server.URL, credential, []byte(`{}`), client); err != nil {
		t.Fatalf("send: %v", err)
	}
	if sawAuth != "Bearer per-agent-credential" {
		t.Fatalf("telemetry Authorization = %q, want Bearer per-agent-credential", sawAuth)
	}
}

func TestResolveCredentialPriority(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write([]byte(`{"credential":"enrolled-credential"}`))
	}))
	defer server.Close()
	client := &http.Client{Timeout: 2 * time.Second}

	// Enrollment wins and the credential is stored in the file.
	dir := t.TempDir()
	path := filepath.Join(dir, "cred")
	got, err := resolveCredential(server.URL, "enroll-token", path, "dev-token", "host-1", client)
	if err != nil {
		t.Fatalf("resolveCredential (enroll): %v", err)
	}
	if got != "enrolled-credential" {
		t.Fatalf("credential = %q", got)
	}
	if stored, err := loadCredential(path); err != nil || stored != "enrolled-credential" {
		t.Fatalf("stored credential = %q, err = %v", stored, err)
	}

	// Without an enrollment token, the stored credential file wins.
	got, err = resolveCredential(server.URL, "", path, "dev-token", "host-1", client)
	if err != nil || got != "enrolled-credential" {
		t.Fatalf("credential from file = %q, err = %v", got, err)
	}

	// Without a file, the --token fallback is used.
	got, err = resolveCredential(server.URL, "", filepath.Join(dir, "missing"), "dev-token", "host-1", client)
	if err != nil || got != "dev-token" {
		t.Fatalf("credential fallback = %q, err = %v", got, err)
	}

	// With nothing at all, resolution fails.
	if _, err := resolveCredential(server.URL, "", filepath.Join(dir, "missing"), "", "host-1", client); err == nil {
		t.Fatal("resolveCredential with no credential source should fail")
	}
}

func TestEnrollSendsTheHostname(t *testing.T) {
	want, err := os.Hostname()
	if err != nil || want == "" {
		t.Skip("no hostname on this machine")
	}
	var got map[string]string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewDecoder(r.Body).Decode(&got)
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write([]byte(`{"credential":"c"}`))
	}))
	defer server.Close()
	if _, err := enroll(server.URL, "token", "host-1", &http.Client{Timeout: 2 * time.Second}); err != nil {
		t.Fatalf("enroll: %v", err)
	}
	if got["hostname"] != want || got["hostId"] != "host-1" || got["enrollmentToken"] != "token" || got["agentVersion"] != version {
		t.Fatalf("enroll body = %v, want hostname %q", got, want)
	}
}

func TestEnrollRejectsNonCreated(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
	}))
	defer server.Close()
	client := &http.Client{Timeout: 2 * time.Second}
	if _, err := enroll(server.URL, "bad-token", "host-1", client); err == nil {
		t.Fatal("enroll with a 401 response should fail")
	}
}

func TestSaveCredentialTightensExistingFile(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "agent-credential")
	// A pre-existing, world-readable file must not keep its loose mode.
	if err := os.WriteFile(path, []byte("old\n"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, 0644); err != nil {
		t.Fatal(err)
	}
	if err := saveCredential(path, "new-credential"); err != nil {
		t.Fatalf("saveCredential: %v", err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0600 {
		t.Fatalf("credential file permissions = %o, want 0600", info.Mode().Perm())
	}
	if got, err := loadCredential(path); err != nil || got != "new-credential" {
		t.Fatalf("loadCredential = %q, %v", got, err)
	}
}

func TestSaveCredentialTightensExistingDir(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "data")
	if err := os.Mkdir(dir, 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(dir, 0755); err != nil {
		t.Fatal(err)
	}
	if err := saveCredential(filepath.Join(dir, "cred"), "c"); err != nil {
		t.Fatalf("saveCredential: %v", err)
	}
	info, err := os.Stat(dir)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0700 {
		t.Fatalf("credential dir permissions = %o, want 0700", info.Mode().Perm())
	}
}

func TestLoadCredentialRejectsLoosePermissions(t *testing.T) {
	path := filepath.Join(t.TempDir(), "cred")
	if err := os.WriteFile(path, []byte("secret\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, 0644); err != nil {
		t.Fatal(err)
	}
	if _, err := loadCredential(path); err == nil {
		t.Fatal("loadCredential should refuse a group/world-readable credential file")
	}
}

func TestReadSecretFromFileAndEnv(t *testing.T) {
	path := filepath.Join(t.TempDir(), "token")
	if err := os.WriteFile(path, []byte("  file-secret\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if got, err := readSecret(path, "SERVITOR_TEST_SECRET"); err != nil || got != "file-secret" {
		t.Fatalf("readSecret(file) = %q, %v", got, err)
	}
	t.Setenv("SERVITOR_TEST_SECRET", "env-secret")
	if got, err := readSecret("", "SERVITOR_TEST_SECRET"); err != nil || got != "env-secret" {
		t.Fatalf("readSecret(env) = %q, %v", got, err)
	}
	if _, ok := os.LookupEnv("SERVITOR_TEST_SECRET"); ok {
		t.Fatal("readSecret should clear the environment variable after reading it")
	}
}

func TestEnrollReportsTheAPIErrorCode(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"error":"enrollment_expired"}`))
	}))
	defer server.Close()
	client := &http.Client{Timeout: 2 * time.Second}
	_, err := enroll(server.URL, "old-token", "host-1", client)
	if err == nil || !strings.Contains(err.Error(), "enrollment_expired") {
		t.Fatalf("enroll error = %v, want it to name enrollment_expired", err)
	}
}

func TestErrorCodeIgnoresAnythingButAnAPICode(t *testing.T) {
	for body, want := range map[string]string{
		`{"error":"enrollment_already_used"}`:         "enrollment_already_used",
		`{"error":"Bearer abc.def secret value"}`:     "",
		`{"error":"` + strings.Repeat("a", 65) + `"}`: "",
		`<html>Bad gateway</html>`:                    "",
		``:                                            "",
	} {
		if got := errorCode([]byte(body)); got != want {
			t.Fatalf("errorCode(%q) = %q, want %q", body, got, want)
		}
	}
}

func TestResolveCredentialKeepsStoredCredentialWhenTokenIsSpent(t *testing.T) {
	code := "enrollment_already_used"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"error":"` + code + `"}`))
	}))
	defer server.Close()
	client := &http.Client{Timeout: 2 * time.Second}
	dir := t.TempDir()
	path := filepath.Join(dir, "cred")

	// Nothing stored yet: the refusal is reported.
	if _, err := resolveCredential(server.URL, "used-token", path, "", "host-1", client); err == nil {
		t.Fatal("a spent token with no stored credential should fail")
	}

	// After an earlier enrollment, a restart with the same token keeps going.
	if err := saveCredential(path, "stored-credential"); err != nil {
		t.Fatalf("saveCredential: %v", err)
	}
	got, err := resolveCredential(server.URL, "used-token", path, "", "host-1", client)
	if err != nil || got != "stored-credential" {
		t.Fatalf("credential = %q, err = %v, want the stored one", got, err)
	}

	// A token for another host is still an error, stored credential or not.
	code = "enrollment_host_mismatch"
	if _, err := resolveCredential(server.URL, "other-token", path, "", "host-1", client); err == nil {
		t.Fatal("a host mismatch should fail even with a stored credential")
	}
}
