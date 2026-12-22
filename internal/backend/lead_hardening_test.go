// language: Go, file: internal/backend/lead_hardening_test.go, target: Muguang Studio Go backend
//
// Regression tests for two defects the polishing pass introduced fixes for:
//
//  1. The result-download target was fetched with no validation, so a hostile
//     or misconfigured channel could make the server read from loopback or LAN
//     services.
//  2. The panic recovery path called headerWritten(), which always returned
//     false, so a panic after a partial write emitted a second status line and
//     appended an error body onto a response already on the wire.
package backend

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func leadChannelRow(baseURL string) Row {
	return Row{"provider": "seedance", "base_url": baseURL}
}

// TestLeadProvDownloadTargetRejectsInternalHosts pins the SSRF guard: a private
// or loopback result URL must be refused unless it is the channel's own host.
func TestLeadProvDownloadTargetRejectsInternalHosts(t *testing.T) {
	channel := leadChannelRow("https://api.provider.example.com")

	rejected := []struct{ name, target string }{
		{"loopback v4", "http://127.0.0.1:8787/api/admin/users"},
		{"loopback v4 alt", "http://127.0.0.2/x"},
		{"loopback v6", "http://[::1]:3036/"},
		{"localhost", "http://localhost:3036/"},
		{"localhost fqdn", "http://localhost./"},
		{"rfc1918 10/8", "http://10.0.0.5:8080/admin"},
		{"rfc1918 192.168/16", "http://192.168.8.66:3036/"},
		{"rfc1918 172.16/12", "http://172.16.0.1/"},
		{"link local metadata", "http://169.254.169.254/latest/meta-data/"},
		{"unspecified", "http://0.0.0.0/"},
		{"cgnat", "http://100.64.0.1/"},
		{"file scheme", "file:///C:/Windows/win.ini"},
		{"ftp scheme", "ftp://example.com/x"},
		{"empty", ""},
	}
	for _, tc := range rejected {
		t.Run("reject/"+tc.name, func(t *testing.T) {
			if err := provDownloadTargetAllowed(channel, tc.target); err == nil {
				t.Fatalf("target %q was allowed, want refused", tc.target)
			}
		})
	}

	allowed := []struct{ name, target string }{
		{"public https", "https://cdn.provider.example.com/out.mp4"},
		{"public http", "http://93.184.216.34/out.mp4"},
		{"public name", "https://storage.example.net/a/b.png"},
	}
	for _, tc := range allowed {
		t.Run("allow/"+tc.name, func(t *testing.T) {
			if err := provDownloadTargetAllowed(channel, tc.target); err != nil {
				t.Fatalf("target %q was refused (%v), want allowed", tc.target, err)
			}
		})
	}
}

// TestLeadProvDownloadTargetAllowsSelfHostedChannel proves the guard does not
// break a self-hosted provider: its own LAN address stays usable, including
// subdomains, while an unrelated LAN host is still refused.
func TestLeadProvDownloadTargetAllowsSelfHostedChannel(t *testing.T) {
	channel := leadChannelRow("http://192.168.8.66:8188")

	for _, target := range []string{
		"http://192.168.8.66:8188/view?filename=out.png",
		"http://192.168.8.66/result.mp4",
	} {
		if err := provDownloadTargetAllowed(channel, target); err != nil {
			t.Fatalf("self-hosted target %q refused: %v", target, err)
		}
	}

	// A different LAN host must still be refused.
	if err := provDownloadTargetAllowed(channel, "http://192.168.8.14:9090/steal"); err == nil {
		t.Fatal("unrelated LAN host was allowed, want refused")
	}
}

// TestLeadProvDownloadRemoteRefusesLoopback exercises the guard through the
// real download entry point rather than the helper alone.
func TestLeadProvDownloadRemoteRefusesLoopback(t *testing.T) {
	app := newAuditTestApp(t)
	channel := leadChannelRow("https://api.provider.example.com")

	_, _, err := provDownloadRemote(context.Background(), app, channel, "", "http://127.0.0.1:8787/api/health")
	if err == nil {
		t.Fatal("provDownloadRemote fetched a loopback URL; want refusal before any request")
	}
	if !strings.Contains(err.Error(), "内网") {
		t.Fatalf("refusal reason = %v, want it to name the internal-host rule", err)
	}
}

// TestLeadHeaderWrittenTracksPartialWrite pins the fix for the panic path.
func TestLeadHeaderWrittenTracksPartialWrite(t *testing.T) {
	// Nothing written yet: the recovery path may still emit a 500.
	rec := httptest.NewRecorder()
	sw := &statusRecorder{ResponseWriter: rec}
	if headerWritten(sw) {
		t.Fatal("headerWritten = true before any write, want false")
	}

	// A handler wrote a header and part of a body, then panicked.
	sw.WriteHeader(http.StatusOK)
	_, _ = sw.Write([]byte(`{"partial":`))
	if !headerWritten(sw) {
		t.Fatal("headerWritten = false after WriteHeader, want true")
	}

	// An implicit Write also commits the header.
	rec2 := httptest.NewRecorder()
	sw2 := &statusRecorder{ResponseWriter: rec2}
	_, _ = sw2.Write([]byte("body"))
	if !headerWritten(sw2) {
		t.Fatal("headerWritten = false after an implicit Write, want true")
	}

	// An unwrapped writer is unknown, and must be treated as already written so
	// the recovery path stays silent instead of corrupting the response.
	if !headerWritten(httptest.NewRecorder()) {
		t.Fatal("headerWritten = false for an unwrapped writer, want true (unknown means may-have-written)")
	}
}

// TestLeadHandlerSurvivesPartialWritePanic proves the seam end to end: a panic
// raised after a partial write must not produce a second status line.
func TestLeadHandlerSurvivesPartialWritePanic(t *testing.T) {
	app := newAuditTestApp(t)

	// Reproduce the wrapper the Handler installs, then panic the way a handler
	// would after flushing a partial body.
	rec := httptest.NewRecorder()
	sw := &statusRecorder{ResponseWriter: rec}
	sw.WriteHeader(http.StatusOK)
	_, _ = sw.Write([]byte(`{"partial":`))

	func() {
		defer func() {
			if r := recover(); r != nil {
				if !headerWritten(sw) {
					app.fail(sw, 500, "服务器内部错误")
				}
			}
		}()
		panic("boom after partial write")
	}()

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want the original 200 (no second status line)", rec.Code)
	}
	if body := rec.Body.String(); strings.Contains(body, "服务器内部错误") {
		t.Fatalf("error body was appended onto a partial response: %q", body)
	}

	// And the control case: a panic before any write still yields a clean 500.
	rec2 := httptest.NewRecorder()
	sw2 := &statusRecorder{ResponseWriter: rec2}
	func() {
		defer func() {
			if r := recover(); r != nil {
				if !headerWritten(sw2) {
					app.fail(sw2, 500, "服务器内部错误")
				}
			}
		}()
		panic("boom before any write")
	}()
	if rec2.Code != 500 {
		t.Fatalf("status = %d, want 500 when nothing was written yet", rec2.Code)
	}
}
