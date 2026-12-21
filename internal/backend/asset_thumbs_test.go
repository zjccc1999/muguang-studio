package backend

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func thumbsLargestUpload(b *testing.B) []byte {
	b.Helper()
	dir := filepath.Join("..", "..", "runtime", "storage", "uploads")
	entries, err := os.ReadDir(dir)
	if err != nil {
		b.Skipf("runtime uploads not readable: %v", err)
	}
	var best string
	var bestSize int64
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		switch strings.ToLower(filepath.Ext(entry.Name())) {
		case ".png", ".jpg", ".jpeg":
		default:
			continue
		}
		info, err := entry.Info()
		if err == nil && info.Size() > bestSize {
			best, bestSize = filepath.Join(dir, entry.Name()), info.Size()
		}
	}
	if best == "" {
		b.Skip("no large image uploads available")
	}
	data, err := os.ReadFile(best)
	if err != nil {
		b.Fatalf("read upload: %v", err)
	}
	return data
}

// BenchmarkMediaWriteThumbRealUpload measures the asset thumbnail pipeline on
// the largest real upload available (read-only). Skipped when runtime data is absent.
func BenchmarkMediaWriteThumbRealUpload(b *testing.B) {
	data := thumbsLargestUpload(b)
	dst := filepath.Join(b.TempDir(), "thumb.jpg")
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		_ = os.Remove(dst)
		if !mediaWriteThumb(data, dst) {
			b.Fatal("mediaWriteThumb failed on real upload")
		}
	}
}

// BenchmarkProvScaleDownRealUpload measures the generated-image thumbnail
// scaler (provScaleDown) on the largest real upload available (read-only).
func BenchmarkProvScaleDownRealUpload(b *testing.B) {
	data := thumbsLargestUpload(b)
	img, _, err := image.Decode(bytes.NewReader(data))
	if err != nil {
		b.Fatalf("decode upload: %v", err)
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		_ = provScaleDown(img, 512)
	}
}

func thumbsTestPNG(t *testing.T, w, h int) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			img.SetRGBA(x, y, color.RGBA{R: uint8((x * 255) / w), G: uint8((y * 255) / h), B: 128, A: 255})
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatalf("encode png: %v", err)
	}
	return buf.Bytes()
}

func thumbsTestJPEG(t *testing.T, w, h int) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			img.SetRGBA(x, y, color.RGBA{R: 20, G: 140, B: 220, A: 255})
		}
	}
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: 80}); err != nil {
		t.Fatalf("encode jpeg: %v", err)
	}
	return buf.Bytes()
}

func thumbsDecodeJPEG(t *testing.T, data []byte) image.Image {
	t.Helper()
	img, format, err := image.Decode(bytes.NewReader(data))
	if err != nil {
		t.Fatalf("decode thumbnail: %v", err)
	}
	if format != "jpeg" {
		t.Fatalf("thumbnail format = %q, want jpeg", format)
	}
	return img
}

func thumbsInsertAsset(t *testing.T, app *App, name, typ, filePath, thumbPath string) int64 {
	t.Helper()
	now := nowISO()
	res, err := app.execSQL(
		`INSERT INTO assets (name, type, category, file_path, thumb_path, mime, size, created_at, updated_at)
		 VALUES (?, ?, 'other', ?, ?, '', 0, ?, ?)`,
		name, typ, filePath, thumbPath, now, now,
	)
	if err != nil {
		t.Fatalf("insert asset %s: %v", name, err)
	}
	id, err := res.LastInsertId()
	if err != nil {
		t.Fatalf("asset LastInsertId: %v", err)
	}
	return id
}

func thumbsAssetRow(t *testing.T, app *App, id int64) Row {
	t.Helper()
	row, ok, err := app.queryRow("SELECT * FROM assets WHERE id = ?", id)
	if err != nil || !ok || row == nil {
		t.Fatalf("query asset %d: ok=%v err=%v", id, ok, err)
	}
	return row
}

func thumbsAssertValid(t *testing.T, app *App, id int64, wantW, wantH int) string {
	t.Helper()
	wantURL := fmt.Sprintf("/media/thumbs/asset_%d.jpg", id)
	row := thumbsAssetRow(t, app, id)
	if got := str(row, "thumb_path"); got != wantURL {
		t.Fatalf("asset %d thumb_path = %q, want %q", id, got, wantURL)
	}
	local := app.mediaURLToPath(wantURL)
	wantLocal := filepath.Join(app.StorageDir, "thumbs", fmt.Sprintf("asset_%d.jpg", id))
	if local == "" || absClean(local) != absClean(wantLocal) {
		t.Fatalf("mediaURLToPath(%q) = %q, want %q", wantURL, local, wantLocal)
	}
	data, err := os.ReadFile(local)
	if err != nil {
		t.Fatalf("read thumbnail %s: %v", local, err)
	}
	if len(data) == 0 {
		t.Fatalf("thumbnail %s is empty", local)
	}
	img := thumbsDecodeJPEG(t, data)
	b := img.Bounds()
	if b.Dx() > 512 || b.Dy() > 512 {
		t.Fatalf("thumbnail %d×%d exceeds 512px", b.Dx(), b.Dy())
	}
	if wantW > 0 && (b.Dx() != wantW || b.Dy() != wantH) {
		t.Fatalf("thumbnail size = %d×%d, want %d×%d", b.Dx(), b.Dy(), wantW, wantH)
	}
	return wantURL
}

func TestAssetThumbUploadGeneratesThumbnail(t *testing.T) {
	t.Setenv("DISABLE_WORKERS", "1")
	app := newAuditTestApp(t)
	uid := auditInsertUser(t, app, "9701", "thumbs-upload@example.test", "creator")
	token := boundsToken(t, app, uid, "thumbs-upload@example.test", "creator")
	ts := httptest.NewServer(app.Handler())
	t.Cleanup(ts.Close)

	upload := func(field, filename, contentType string, data []byte, extraFields map[string]string) (int, map[string]any, []byte) {
		t.Helper()
		var body bytes.Buffer
		mw := multipart.NewWriter(&body)
		h := make(map[string][]string)
		h["Content-Disposition"] = []string{fmt.Sprintf(`form-data; name=%q; filename=%q`, field, filename)}
		h["Content-Type"] = []string{contentType}
		part, err := mw.CreatePart(h)
		if err != nil {
			t.Fatalf("create form part: %v", err)
		}
		if _, err := part.Write(data); err != nil {
			t.Fatalf("write form part: %v", err)
		}
		for k, v := range extraFields {
			if err := mw.WriteField(k, v); err != nil {
				t.Fatalf("write form field %s: %v", k, err)
			}
		}
		if err := mw.Close(); err != nil {
			t.Fatalf("close multipart writer: %v", err)
		}
		req, err := http.NewRequest(http.MethodPost, ts.URL+"/api/assets", &body)
		if err != nil {
			t.Fatalf("new upload request: %v", err)
		}
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("Content-Type", mw.FormDataContentType())
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("upload request: %v", err)
		}
		defer resp.Body.Close()
		raw, _ := io.ReadAll(resp.Body)
		var decoded map[string]any
		if len(raw) > 0 && raw[0] == '{' {
			_ = json.Unmarshal(raw, &decoded)
		}
		return resp.StatusCode, decoded, raw
	}

	// Large 1024×600 PNG is downscaled to 512×300 JPEG.
	status, decoded, raw := upload("file", "big-scene.png", "image/png", thumbsTestPNG(t, 1024, 600), map[string]string{"category": "scene", "name": "大幅场景图"})
	if status != http.StatusCreated {
		t.Fatalf("upload png status=%d body=%s, want 201", status, string(raw))
	}
	asset, _ := decoded["asset"].(map[string]any)
	if asset == nil {
		t.Fatalf("upload response missing asset: %s", string(raw))
	}
	id := int64(asset["id"].(float64))
	thumbPath, _ := asset["thumbPath"].(string)
	wantPrefix := fmt.Sprintf("/media/thumbs/asset_%d", id)
	if !strings.HasPrefix(thumbPath, wantPrefix) || !strings.HasSuffix(thumbPath, ".jpg") {
		t.Fatalf("uploaded asset thumbPath = %q, want prefix %q and .jpg suffix", thumbPath, wantPrefix)
	}
	thumbsAssertValid(t, app, id, 512, 300)

	// The original upload stays in place and the new thumbnail is served over HTTP as JPEG.
	filePath, _ := asset["filePath"].(string)
	if !strings.HasPrefix(filePath, "/media/uploads/") || !mediaFileExists(app.mediaURLToPath(filePath)) {
		t.Fatalf("original upload missing at %q", filePath)
	}
	resp, err := http.Get(ts.URL + thumbPath)
	if err != nil {
		t.Fatalf("GET thumbnail: %v", err)
	}
	served, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET %s status=%d body=%s", thumbPath, resp.StatusCode, string(served))
	}
	if ct := strings.ToLower(resp.Header.Get("Content-Type")); !strings.Contains(ct, "image/jpeg") {
		t.Fatalf("thumbnail content-type = %q, want image/jpeg", ct)
	}
	servedImg := thumbsDecodeJPEG(t, served)
	if b := servedImg.Bounds(); b.Dx() != 512 || b.Dy() != 300 {
		t.Fatalf("served thumbnail size = %d×%d, want 512×300", b.Dx(), b.Dy())
	}

	// Small image keeps its dimensions; audio uploads never get an image thumbnail.
	status, decoded, raw = upload("file", "small-icon.png", "image/png", thumbsTestPNG(t, 96, 64), map[string]string{"category": "prop"})
	if status != http.StatusCreated {
		t.Fatalf("upload small png status=%d body=%s, want 201", status, string(raw))
	}
	smallAsset, _ := decoded["asset"].(map[string]any)
	smallID := int64(smallAsset["id"].(float64))
	thumbsAssertValid(t, app, smallID, 96, 64)

	status, decoded, raw = upload("file", "voice-line.mp3", "audio/mpeg", []byte("ID3 fake audio payload"), map[string]string{"category": "voice"})
	if status != http.StatusCreated {
		t.Fatalf("upload audio status=%d body=%s, want 201", status, string(raw))
	}
	audioAsset, _ := decoded["asset"].(map[string]any)
	if tp, _ := audioAsset["thumbPath"].(string); tp != "" {
		t.Fatalf("audio asset thumbPath = %q, want empty", tp)
	}
	audioThumb := filepath.Join(app.StorageDir, "thumbs", fmt.Sprintf("asset_%d.jpg", int64(audioAsset["id"].(float64))))
	if mediaFileExists(audioThumb) {
		t.Fatalf("audio asset unexpectedly generated thumbnail %s", audioThumb)
	}
}

func TestAssetThumbBackfillLegacyAndMissing(t *testing.T) {
	t.Setenv("DISABLE_WORKERS", "1")
	app := newAuditTestApp(t)
	uploads := app.storagePath("uploads")
	thumbs := app.storagePath("thumbs")
	for _, dir := range []string{uploads, thumbs} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", dir, err)
		}
	}

	bigData := thumbsTestPNG(t, 900, 400)
	smallData := thumbsTestPNG(t, 80, 60)
	bigName, smallName := "legacy-big.png", "legacy-small.png"
	if err := os.WriteFile(filepath.Join(uploads, bigName), bigData, 0o644); err != nil {
		t.Fatalf("write big legacy png: %v", err)
	}
	if err := os.WriteFile(filepath.Join(uploads, smallName), smallData, 0o644); err != nil {
		t.Fatalf("write small legacy png: %v", err)
	}
	if err := os.WriteFile(filepath.Join(uploads, "stale-source.png"), bigData, 0o644); err != nil {
		t.Fatalf("write stale-thumb source: %v", err)
	}
	if err := os.WriteFile(filepath.Join(uploads, "broken.png"), []byte("this is not an image"), 0o644); err != nil {
		t.Fatalf("write broken source: %v", err)
	}
	validThumb := thumbsTestJPEG(t, 64, 64)
	if err := os.WriteFile(filepath.Join(thumbs, "custom-valid.jpg"), validThumb, 0o644); err != nil {
		t.Fatalf("write valid existing thumb: %v", err)
	}

	bigID := thumbsInsertAsset(t, app, "legacy big", "image", "/media/uploads/"+bigName, "")
	smallID := thumbsInsertAsset(t, app, "legacy small", "image", "/media/uploads/"+smallName, "")
	staleID := thumbsInsertAsset(t, app, "stale thumb", "image", "/media/uploads/stale-source.png", fmt.Sprintf("/media/thumbs/asset_%d.jpg", 999999))
	missingID := thumbsInsertAsset(t, app, "missing source", "image", "/media/uploads/does-not-exist.png", "")
	brokenID := thumbsInsertAsset(t, app, "broken source", "image", "/media/uploads/broken.png", "")
	remoteID := thumbsInsertAsset(t, app, "remote source", "image", "https://example.invalid/remote.png", "")
	validID := thumbsInsertAsset(t, app, "already has valid thumb", "image", "/media/uploads/missing-original.png", "/media/thumbs/custom-valid.jpg")
	videoID := thumbsInsertAsset(t, app, "video untouched", "video", "/media/uploads/clip.mp4", "")

	generated, skipped := app.mediaBackfillAssetThumbs(context.Background(), 0)
	if generated != 3 || skipped != 3 {
		t.Fatalf("backfill generated=%d skipped=%d, want generated=3 skipped=3", generated, skipped)
	}

	// Legacy rows get id-based thumbs, including a row whose old thumb file disappeared.
	thumbsAssertValid(t, app, bigID, 512, 228)
	thumbsAssertValid(t, app, smallID, 80, 60)
	thumbsAssertValid(t, app, staleID, 512, 228)

	// Unusable sources are skipped without error and keep their legacy state.
	for _, tc := range []struct {
		name string
		id   int64
	}{{"missing", missingID}, {"broken", brokenID}, {"remote", remoteID}} {
		if got := str(thumbsAssetRow(t, app, tc.id), "thumb_path"); got != "" {
			t.Fatalf("%s source asset thumb_path = %q, want empty", tc.name, got)
		}
		if mediaFileExists(filepath.Join(thumbs, fmt.Sprintf("asset_%d.jpg", tc.id))) {
			t.Fatalf("%s source asset unexpectedly produced a thumbnail file", tc.name)
		}
	}

	// Rows with a valid existing thumbnail and non-image rows are left alone.
	if got := str(thumbsAssetRow(t, app, validID), "thumb_path"); got != "/media/thumbs/custom-valid.jpg" {
		t.Fatalf("valid thumb asset thumb_path changed to %q", got)
	}
	if _, err := os.Stat(filepath.Join(thumbs, "custom-valid.jpg")); err != nil {
		t.Fatalf("valid thumb file was touched: %v", err)
	}
	if got := str(thumbsAssetRow(t, app, videoID), "thumb_path"); got != "" {
		t.Fatalf("video asset thumb_path = %q, want empty", got)
	}
	if mediaFileExists(filepath.Join(thumbs, fmt.Sprintf("asset_%d.jpg", videoID))) {
		t.Fatalf("video asset unexpectedly produced a thumbnail file")
	}
}

func TestAssetThumbBackfillSecondRunIsNoop(t *testing.T) {
	t.Setenv("DISABLE_WORKERS", "1")
	app := newAuditTestApp(t)
	uploads := app.storagePath("uploads")
	if err := os.MkdirAll(uploads, 0o755); err != nil {
		t.Fatalf("mkdir uploads: %v", err)
	}
	if err := os.WriteFile(filepath.Join(uploads, "once.png"), thumbsTestPNG(t, 640, 360), 0o644); err != nil {
		t.Fatalf("write once.png: %v", err)
	}
	id := thumbsInsertAsset(t, app, "once", "image", "/media/uploads/once.png", "")

	generated, skipped := app.mediaBackfillAssetThumbs(context.Background(), 2*time.Millisecond)
	if generated != 1 || skipped != 0 {
		t.Fatalf("first backfill generated=%d skipped=%d, want generated=1 skipped=0", generated, skipped)
	}
	thumbPath := thumbsAssertValid(t, app, id, 512, 288)
	before := thumbsAssetRow(t, app, id)
	local := app.mediaURLToPath(thumbPath)
	pinned := time.Date(2020, 1, 2, 3, 4, 5, 0, time.UTC)
	if err := os.Chtimes(local, pinned, pinned); err != nil {
		t.Fatalf("pin thumb mtime: %v", err)
	}
	info, err := os.Stat(local)
	if err != nil {
		t.Fatalf("stat thumb: %v", err)
	}
	pinnedInfoMod := info.ModTime()

	generated, skipped = app.mediaBackfillAssetThumbs(context.Background(), 2*time.Millisecond)
	if generated != 0 || skipped != 0 {
		t.Fatalf("second backfill generated=%d skipped=%d, want 0/0", generated, skipped)
	}
	after := thumbsAssetRow(t, app, id)
	if str(after, "thumb_path") != str(before, "thumb_path") || str(after, "updated_at") != str(before, "updated_at") {
		t.Fatalf("second backfill modified row: before=%v after=%v", before, after)
	}
	info, err = os.Stat(local)
	if err != nil {
		t.Fatalf("stat thumb after second run: %v", err)
	}
	if !info.ModTime().Equal(pinnedInfoMod) {
		t.Fatalf("second backfill rewrote thumbnail: mtime %v -> %v", pinnedInfoMod, info.ModTime())
	}
}

func TestAssetThumbBackfillCanceledContext(t *testing.T) {
	t.Setenv("DISABLE_WORKERS", "1")
	app := newAuditTestApp(t)
	uploads := app.storagePath("uploads")
	if err := os.MkdirAll(uploads, 0o755); err != nil {
		t.Fatalf("mkdir uploads: %v", err)
	}
	if err := os.WriteFile(filepath.Join(uploads, "canceled.png"), thumbsTestPNG(t, 128, 128), 0o644); err != nil {
		t.Fatalf("write canceled.png: %v", err)
	}
	id := thumbsInsertAsset(t, app, "canceled", "image", "/media/uploads/canceled.png", "")

	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	generated, skipped := app.mediaBackfillAssetThumbs(ctx, 0)
	if generated != 0 || skipped != 0 {
		t.Fatalf("canceled backfill generated=%d skipped=%d, want 0/0", generated, skipped)
	}
	if got := str(thumbsAssetRow(t, app, id), "thumb_path"); got != "" {
		t.Fatalf("canceled backfill updated thumb_path to %q", got)
	}
	if mediaFileExists(filepath.Join(app.StorageDir, "thumbs", fmt.Sprintf("asset_%d.jpg", id))) {
		t.Fatalf("canceled backfill wrote a thumbnail file")
	}
}

func TestAssetThumbBackfillStartOnceAndWorkerGuard(t *testing.T) {
	t.Setenv("DISABLE_WORKERS", "1")
	app := newAuditTestApp(t)
	uploads := app.storagePath("uploads")
	if err := os.MkdirAll(uploads, 0o755); err != nil {
		t.Fatalf("mkdir uploads: %v", err)
	}
	for _, name := range []string{"first.png", "second.png"} {
		if err := os.WriteFile(filepath.Join(uploads, name), thumbsTestPNG(t, 200, 100), 0o644); err != nil {
			t.Fatalf("write %s: %v", name, err)
		}
	}
	firstID := thumbsInsertAsset(t, app, "first", "image", "/media/uploads/first.png", "")

	// DISABLE_WORKERS=1 must prevent the background backfill from starting.
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	app.startAssetThumbBackfill(ctx)
	time.Sleep(80 * time.Millisecond)
	if got := str(thumbsAssetRow(t, app, firstID), "thumb_path"); got != "" {
		t.Fatalf("backfill ran while DISABLE_WORKERS=1: thumb_path=%q", got)
	}

	// With workers enabled the goroutine runs once; a second call is a no-op.
	t.Setenv("DISABLE_WORKERS", "")
	app.startAssetThumbBackfill(ctx)
	app.startAssetThumbBackfill(ctx)
	deadline := time.Now().Add(5 * time.Second)
	for {
		if got := str(thumbsAssetRow(t, app, firstID), "thumb_path"); got != "" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("background backfill did not populate first asset thumbnail in time")
		}
		time.Sleep(20 * time.Millisecond)
	}
	thumbsAssertValid(t, app, firstID, 200, 100)

	secondID := thumbsInsertAsset(t, app, "second", "image", "/media/uploads/second.png", "")
	time.Sleep(150 * time.Millisecond)
	if got := str(thumbsAssetRow(t, app, secondID), "thumb_path"); got != "" {
		t.Fatalf("per-app once guard failed: second row got thumb_path=%q after backfill already ran", got)
	}
	cancel()
}
