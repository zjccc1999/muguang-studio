package backend

import (
	"bytes"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestHardeningMediaContainedPathRejectsIntermediateSymlink(t *testing.T) {
	app := newAuditTestApp(t)
	outside := t.TempDir()
	if err := os.WriteFile(filepath.Join(outside, "secret.txt"), []byte("secret"), 0o644); err != nil {
		t.Fatal(err)
	}
	uploads := filepath.Join(app.StorageDir, "uploads")
	if err := os.MkdirAll(uploads, 0o755); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(uploads, "linked-dir")
	if err := os.Symlink(outside, link); err != nil {
		t.Skipf("symlink unavailable: %v", err)
	}
	if got := mediaContainedPath(app.StorageDir, filepath.Join("uploads", "linked-dir", "secret.txt")); got != "" {
		t.Fatalf("intermediate symlink must be rejected, got %q", got)
	}
	direct := filepath.Join(uploads, "ok.txt")
	if err := os.WriteFile(direct, []byte("ok"), 0o644); err != nil {
		t.Fatal(err)
	}
	if got := mediaContainedPath(app.StorageDir, filepath.Join("uploads", "ok.txt")); got == "" {
		t.Fatal("regular upload path should be accepted")
	}
}

func TestHardeningMultipartFieldLimitsAndCanonicalMime(t *testing.T) {
	app := newAuditTestApp(t)
	// Too many non-file fields -> 413, no leftover upload files.
	var tooMany bytes.Buffer
	mw := multipart.NewWriter(&tooMany)
	for i := 0; i < 65; i++ {
		if err := mw.WriteField("f"+strings.Repeat("x", i%3), "v"); err != nil {
			t.Fatal(err)
		}
	}
	_ = mw.Close()
	req := httptest.NewRequest(http.MethodPost, "/api/assets/batch", &tooMany)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	if _, _, err := app.mediaParseMultipart(req, "files", 50, false); err == nil {
		t.Fatal("65 form fields must be rejected")
	} else if he, ok := err.(*mediaHTTPError); !ok || he.status != http.StatusRequestEntityTooLarge {
		t.Fatalf("expected 413, got %v", err)
	}

	// Client MIME is not trusted for persisted metadata: a .jpg is stored as image/jpeg.
	var buf bytes.Buffer
	mw = multipart.NewWriter(&buf)
	h := make(map[string][]string)
	h["Content-Disposition"] = []string{`form-data; name="file"; filename="avatar.jpg"`}
	h["Content-Type"] = []string{"text/html"}
	part, err := mw.CreatePart(h)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.WriteString(part, "not really html")
	_ = mw.Close()
	req = httptest.NewRequest(http.MethodPost, "/api/assets", &buf)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	uploads, _, err := app.mediaParseMultipart(req, "file", 1, true)
	if err != nil {
		t.Fatalf("parse upload: %v", err)
	}
	if len(uploads) != 1 || uploads[0].Mime != "image/jpeg" || uploads[0].Ext != ".jpg" {
		t.Fatalf("unexpected canonical upload: %+v", uploads)
	}
	mediaRemoveUploads(uploads)

	// A MIME/extension combination with no allowed extension is rejected.
	var bad bytes.Buffer
	mw = multipart.NewWriter(&bad)
	part, _ = mw.CreateFormFile("file", "payload.exe")
	_, _ = io.WriteString(part, "MZ")
	_ = mw.Close()
	req = httptest.NewRequest(http.MethodPost, "/api/assets", &bad)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	if _, _, err := app.mediaParseMultipart(req, "file", 1, true); err == nil {
		t.Fatal("executable upload must be rejected")
	}
}
