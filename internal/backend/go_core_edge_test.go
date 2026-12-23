package backend

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"hash/crc32"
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
)

func coreUploadAsset(t *testing.T, baseURL, token, field, filename, contentType string, data []byte, fields map[string]string) (int, map[string]any) {
	t.Helper()
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	h := make(map[string][]string)
	h["Content-Disposition"] = []string{`form-data; name="` + field + `"; filename="` + filename + `"`}
	h["Content-Type"] = []string{contentType}
	part, err := mw.CreatePart(h)
	if err != nil {
		t.Fatalf("create form part: %v", err)
	}
	if _, err := part.Write(data); err != nil {
		t.Fatalf("write form part: %v", err)
	}
	for k, v := range fields {
		if err := mw.WriteField(k, v); err != nil {
			t.Fatalf("write form field: %v", err)
		}
	}
	if err := mw.Close(); err != nil {
		t.Fatalf("close multipart writer: %v", err)
	}
	req, err := http.NewRequest(http.MethodPost, baseURL, &body)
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
	return resp.StatusCode, decoded
}

func coreCountUploads(t *testing.T, app *App) int {
	t.Helper()
	entries, err := os.ReadDir(app.storagePath("uploads"))
	if err != nil {
		if os.IsNotExist(err) {
			return 0
		}
		t.Fatalf("read uploads: %v", err)
	}
	return len(entries)
}

func coreBombPNG(w, h uint32) []byte {
	var buf bytes.Buffer
	buf.Write([]byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'})
	var ihdr [13]byte
	binary.BigEndian.PutUint32(ihdr[0:4], w)
	binary.BigEndian.PutUint32(ihdr[4:8], h)
	ihdr[8] = 8 // bit depth
	ihdr[9] = 2 // truecolor RGB
	chunk := append([]byte("IHDR"), ihdr[:]...)
	_ = binary.Write(&buf, binary.BigEndian, uint32(len(ihdr)))
	buf.Write(chunk)
	_ = binary.Write(&buf, binary.BigEndian, crc32.ChecksumIEEE(chunk))
	iend := []byte("IEND")
	_ = binary.Write(&buf, binary.BigEndian, uint32(0))
	buf.Write(iend)
	_ = binary.Write(&buf, binary.BigEndian, crc32.ChecksumIEEE(iend))
	return buf.Bytes()
}

func TestGoCoreAdminOnlyDeletes(t *testing.T) {
	t.Setenv("DISABLE_WORKERS", "1")
	app := newAuditTestApp(t)
	ts := httptest.NewServer(app.Handler())
	t.Cleanup(ts.Close)

	adminID := auditInsertUser(t, app, "9801", "core-admin@example.test", "admin")
	creatorID := auditInsertUser(t, app, "9802", "core-creator@example.test", "creator")
	otherID := auditInsertUser(t, app, "9803", "core-other@example.test", "creator")
	adminToken := boundsToken(t, app, adminID, "core-admin@example.test", "admin")
	creatorToken := boundsToken(t, app, creatorID, "core-creator@example.test", "creator")
	otherToken := boundsToken(t, app, otherID, "core-other@example.test", "creator")

	if mediaIsAdminAuth(&AuthInfo{UserRow: Row{"role": "admin"}, Agent: true}) {
		t.Fatal("agent identity must never count as admin")
	}
	if !mediaIsAdminAuth(&AuthInfo{UserRow: Row{"role": "admin"}}) {
		t.Fatal("plain admin auth must count as admin")
	}

	// ---- asset delete: creator 403, admin 200, file removed ----
	imgData := thumbsTestPNG(t, 64, 48)
	status, decoded := coreUploadAsset(t, ts.URL+"/api/assets", creatorToken, "file", "core-del.png", "image/png", imgData, map[string]string{"category": "prop", "name": "待删素材"})
	if status != http.StatusCreated {
		t.Fatalf("upload asset status=%d body=%v", status, decoded)
	}
	assetMap, _ := decoded["asset"].(map[string]any)
	assetID := int64(assetMap["id"].(float64))
	filePath, _ := assetMap["filePath"].(string)
	thumbPath, _ := assetMap["thumbPath"].(string)
	localFile := app.mediaURLToPath(filePath)
	localThumb := app.mediaURLToPath(thumbPath)
	if !mediaFileExists(localFile) || !mediaFileExists(localThumb) {
		t.Fatalf("uploaded asset files missing: file=%q thumb=%q", localFile, localThumb)
	}
	status, body, _ := boundsRequest(t, http.MethodDelete, ts.URL+"/api/assets/"+itoa64(assetID), creatorToken, nil)
	if status != http.StatusForbidden {
		t.Fatalf("creator asset delete status=%d body=%s, want 403", status, string(body))
	}
	if _, ok, _ := app.queryRow("SELECT id FROM assets WHERE id = ?", assetID); !ok || !mediaFileExists(localFile) || !mediaFileExists(localThumb) {
		t.Fatal("creator delete must not remove asset row or files")
	}
	status, body, _ = boundsRequest(t, http.MethodDelete, ts.URL+"/api/assets/"+itoa64(assetID), adminToken, nil)
	if status != http.StatusOK {
		t.Fatalf("admin asset delete status=%d body=%s, want 200", status, string(body))
	}
	if _, ok, _ := app.queryRow("SELECT id FROM assets WHERE id = ?", assetID); ok {
		t.Fatal("admin delete left asset row behind")
	}
	if mediaFileExists(localFile) || mediaFileExists(localThumb) {
		t.Fatal("admin delete left asset files behind")
	}

	// ---- video generation delete ----
	now := nowISO()
	genID := "gen_core_delete"
	genFile := app.storagePath("outputs", genID+".mp4")
	genThumb := app.storagePath("thumbs", genID+".jpg")
	for _, p := range []string{genFile, genThumb} {
		if err := os.WriteFile(p, []byte("media-bytes"), 0o644); err != nil {
			t.Fatalf("write %s: %v", p, err)
		}
	}
	if _, err := app.execSQL(`INSERT INTO generations (id, user_id, provider, status, prompt, local_video_path, created_at, updated_at) VALUES (?, ?, 'seedance', 'succeeded', 'core', ?, ?, ?)`,
		genID, creatorID, "outputs/"+genID+".mp4", now, now); err != nil {
		t.Fatalf("insert generation: %v", err)
	}
	status, _, _ = boundsRequest(t, http.MethodDelete, ts.URL+"/api/generations/"+genID, creatorToken, nil)
	if status != http.StatusForbidden {
		t.Fatalf("owner creator generation delete status=%d, want 403", status)
	}
	if _, ok, _ := app.queryRow("SELECT id FROM generations WHERE id = ?", genID); !ok || !mediaFileExists(genFile) {
		t.Fatal("creator delete must not remove generation or file")
	}
	status, body, _ = boundsRequest(t, http.MethodDelete, ts.URL+"/api/generations/"+genID, adminToken, nil)
	if status != http.StatusOK {
		t.Fatalf("admin generation delete status=%d body=%s, want 200", status, string(body))
	}
	if _, ok, _ := app.queryRow("SELECT id FROM generations WHERE id = ?", genID); ok || mediaFileExists(genFile) || mediaFileExists(genThumb) {
		t.Fatal("admin generation delete left row or files")
	}

	// Active generation cannot be deleted even by admin.
	activeGen := "gen_core_active"
	if _, err := app.execSQL(`INSERT INTO generations (id, user_id, provider, status, prompt, created_at, updated_at) VALUES (?, ?, 'seedance', 'processing', 'p', ?, ?)`, activeGen, creatorID, now, now); err != nil {
		t.Fatalf("insert active generation: %v", err)
	}
	status, _, _ = boundsRequest(t, http.MethodDelete, ts.URL+"/api/generations/"+activeGen, adminToken, nil)
	if status != http.StatusConflict {
		t.Fatalf("active generation delete status=%d, want 409", status)
	}

	// ---- image generation delete ----
	imgID := "img_core_delete"
	imgFile := app.storagePath("outputs", "images", imgID+".png")
	imgThumb := app.storagePath("thumbs", "img_"+imgID+".jpg")
	if err := os.MkdirAll(filepath.Dir(imgFile), 0o755); err != nil {
		t.Fatalf("mkdir outputs/images: %v", err)
	}
	for _, p := range []string{imgFile, imgThumb} {
		if err := os.WriteFile(p, []byte("image-bytes"), 0o644); err != nil {
			t.Fatalf("write %s: %v", p, err)
		}
	}
	if _, err := app.execSQL(`INSERT INTO image_generations (id, user_id, provider, status, prompt, local_image_path, created_at, updated_at) VALUES (?, ?, 'seedance', 'succeeded', 'p', ?, ?, ?)`,
		imgID, creatorID, "outputs/images/"+imgID+".png", now, now); err != nil {
		t.Fatalf("insert image generation: %v", err)
	}
	status, _, _ = boundsRequest(t, http.MethodDelete, ts.URL+"/api/image-generations/"+imgID, creatorToken, nil)
	if status != http.StatusForbidden {
		t.Fatalf("creator image generation delete status=%d, want 403", status)
	}
	if _, ok, _ := app.queryRow("SELECT id FROM image_generations WHERE id = ?", imgID); !ok || !mediaFileExists(imgFile) {
		t.Fatal("creator delete must not remove image generation or file")
	}
	status, body, _ = boundsRequest(t, http.MethodDelete, ts.URL+"/api/image-generations/"+imgID, adminToken, nil)
	if status != http.StatusOK {
		t.Fatalf("admin image generation delete status=%d body=%s, want 200", status, string(body))
	}
	if _, ok, _ := app.queryRow("SELECT id FROM image_generations WHERE id = ?", imgID); ok || mediaFileExists(imgFile) || mediaFileExists(imgThumb) {
		t.Fatal("admin image generation delete left row or files")
	}

	// ---- skill run delete ----
	res, err := app.execSQL("INSERT INTO projects (title, created_at, updated_at) VALUES ('core project', ?, ?)", now, now)
	if err != nil {
		t.Fatalf("insert project: %v", err)
	}
	projectID, _ := res.LastInsertId()
	runID := "run_core_delete"
	if _, err := app.execSQL(`INSERT INTO script_runs (id, project_id, user_id, skill_key, title, status, created_at, updated_at) VALUES (?, ?, ?, 'asset_designer', '交付', 'succeeded', ?, ?)`,
		runID, projectID, creatorID, now, now); err != nil {
		t.Fatalf("insert script run: %v", err)
	}
	status, _, _ = boundsRequest(t, http.MethodDelete, ts.URL+"/api/skill-runs/"+runID, creatorToken, nil)
	if status != http.StatusForbidden {
		t.Fatalf("creator skill run delete status=%d, want 403", status)
	}
	if _, ok, _ := app.queryRow("SELECT id FROM script_runs WHERE id = ?", runID); !ok {
		t.Fatal("creator delete must not remove skill run")
	}
	status, body, _ = boundsRequest(t, http.MethodDelete, ts.URL+"/api/skill-runs/"+runID, adminToken, nil)
	if status != http.StatusOK {
		t.Fatalf("admin skill run delete status=%d body=%s, want 200", status, string(body))
	}
	if _, ok, _ := app.queryRow("SELECT id FROM script_runs WHERE id = ?", runID); ok {
		t.Fatal("admin skill run delete left row behind")
	}
	activeRun := "run_core_active"
	if _, err := app.execSQL(`INSERT INTO script_runs (id, project_id, user_id, skill_key, title, status, created_at, updated_at) VALUES (?, ?, ?, 'asset_designer', '进行中', 'processing', ?, ?)`,
		activeRun, projectID, creatorID, now, now); err != nil {
		t.Fatalf("insert active run: %v", err)
	}
	status, _, _ = boundsRequest(t, http.MethodDelete, ts.URL+"/api/skill-runs/"+activeRun, adminToken, nil)
	if status != http.StatusConflict {
		t.Fatalf("active skill run delete status=%d, want 409", status)
	}

	// ---- owner cancel stays allowed and non-destructive ----
	queuedGen := "gen_core_cancel"
	if _, err := app.execSQL(`INSERT INTO generations (id, user_id, provider, status, prompt, credits_charged, created_at, updated_at) VALUES (?, ?, 'seedance', 'queued', 'p', 50, ?, ?)`, queuedGen, creatorID, now, now); err != nil {
		t.Fatalf("insert queued generation: %v", err)
	}
	status, _, _ = boundsRequest(t, http.MethodPost, ts.URL+"/api/generations/"+queuedGen+"/cancel", otherToken, nil)
	if status != http.StatusForbidden {
		t.Fatalf("other creator cancel status=%d, want 403", status)
	}
	status, body, _ = boundsRequest(t, http.MethodPost, ts.URL+"/api/generations/"+queuedGen+"/cancel", creatorToken, nil)
	if status != http.StatusOK {
		t.Fatalf("owner cancel status=%d body=%s, want 200", status, string(body))
	}
	row, ok, _ := app.queryRow("SELECT * FROM generations WHERE id = ?", queuedGen)
	if !ok || str(row, "status") != "canceled" || !rowBool(row, "refunded") {
		t.Fatalf("cancel must keep row as canceled+refunded: ok=%v status=%q refunded=%v", ok, str(row, "status"), rowBool(row, "refunded"))
	}
}

func itoa64(v int64) string {
	buf := [20]byte{}
	i := len(buf)
	if v == 0 {
		return "0"
	}
	neg := v < 0
	if neg {
		v = -v
	}
	for v > 0 {
		i--
		buf[i] = byte('0' + v%10)
		v /= 10
	}
	if neg {
		i--
		buf[i] = '-'
	}
	return string(buf[i:])
}

func TestGoCoreUploadGuards(t *testing.T) {
	t.Setenv("DISABLE_WORKERS", "1")
	app := newAuditTestApp(t)
	ts := httptest.NewServer(app.Handler())
	t.Cleanup(ts.Close)
	uid := auditInsertUser(t, app, "9810", "core-upload@example.test", "creator")
	token := boundsToken(t, app, uid, "core-upload@example.test", "creator")

	// Absolute dimension caps.
	for _, tc := range []struct {
		w, h int
		want bool
	}{
		{16384, 3906, true}, {8000, 8000, true}, {16384, 1, true},
		{16385, 1, false}, {8001, 8000, false}, {100000, 100000, false},
		{0, 10, false}, {10, 0, false}, {-5, 10, false},
	} {
		if got := mediaImageConfigValid(tc.w, tc.h); got != tc.want {
			t.Fatalf("mediaImageConfigValid(%d,%d) = %v, want %v", tc.w, tc.h, got, tc.want)
		}
	}

	before := coreCountUploads(t, app)
	// Pixel bomb: tiny PNG header declaring 100000x100000 (40 GB if decoded). Must be rejected without decode.
	bomb := coreBombPNG(100000, 100000)
	if len(bomb) > 100 {
		t.Fatalf("bomb header unexpectedly large: %d", len(bomb))
	}
	if mediaWriteThumb(bomb, filepath.Join(t.TempDir(), "bomb.jpg")) {
		t.Fatal("mediaWriteThumb must reject decompression bomb dims")
	}
	status, decoded := coreUploadAsset(t, ts.URL+"/api/assets", token, "file", "bomb.png", "image/png", bomb, map[string]string{"category": "prop"})
	if status != http.StatusBadRequest {
		t.Fatalf("pixel-bomb upload status=%d body=%v, want 400", status, decoded)
	}
	if coreCountUploads(t, app) != before {
		t.Fatal("pixel-bomb upload left a temp file behind")
	}

	// Zero-byte upload.
	status, decoded = coreUploadAsset(t, ts.URL+"/api/assets", token, "file", "empty.png", "image/png", nil, map[string]string{"category": "prop"})
	if status != http.StatusBadRequest {
		t.Fatalf("zero-byte upload status=%d body=%v, want 400", status, decoded)
	}
	if coreCountUploads(t, app) != before {
		t.Fatal("zero-byte upload left a temp file behind")
	}

	// Corrupt PNG payload.
	status, decoded = coreUploadAsset(t, ts.URL+"/api/assets", token, "file", "broken.png", "image/png", []byte("this is not an image"), map[string]string{"category": "prop"})
	if status != http.StatusBadRequest {
		t.Fatalf("corrupt image upload status=%d body=%v, want 400", status, decoded)
	}
	if coreCountUploads(t, app) != before {
		t.Fatal("corrupt image upload left a temp file behind")
	}
	if row, ok, _ := app.queryRow("SELECT COUNT(*) AS n FROM assets"); ok && rowInt(row, "n") != 0 {
		t.Fatalf("rejected uploads created %d asset rows", rowInt(row, "n"))
	}

	// Valid WebP magic is still accepted (stdlib cannot decode it, so no thumbnail).
	webp := append([]byte("RIFF\x24\x00\x00\x00WEBPVP8 "), make([]byte, 16)...)
	status, decoded = coreUploadAsset(t, ts.URL+"/api/assets", token, "file", "pic.webp", "image/webp", webp, map[string]string{"category": "prop"})
	if status != http.StatusCreated {
		t.Fatalf("valid webp magic upload status=%d body=%v, want 201", status, decoded)
	}
	webpAsset, _ := decoded["asset"].(map[string]any)
	if tp, _ := webpAsset["thumbPath"].(string); tp != "" {
		t.Fatalf("webp asset unexpectedly got thumbnail %q", tp)
	}

	// Corrupt WebP magic rejected.
	status, _ = coreUploadAsset(t, ts.URL+"/api/assets", token, "file", "fake.webp", "image/webp", []byte("not a webp at all"), map[string]string{"category": "prop"})
	if status != http.StatusBadRequest {
		t.Fatalf("corrupt webp upload status=%d, want 400", status)
	}
}

func TestGoCoreScaleEquivalenceAndThumbOutput(t *testing.T) {
	// Reference implementation of the old provScaleDown loop.
	refScale := func(src image.Image, maxSide int) *image.RGBA {
		b := src.Bounds()
		sw, sh := b.Dx(), b.Dy()
		dw, dh := sw, sh
		if sw > maxSide || sh > maxSide {
			if sw >= sh {
				dw = maxSide
				dh = int(float64(sh)*float64(maxSide)/float64(sw) + 0.5)
			} else {
				dh = maxSide
				dw = int(float64(sw)*float64(maxSide)/float64(sh) + 0.5)
			}
		}
		dst := image.NewRGBA(image.Rect(0, 0, dw, dh))
		for y := 0; y < dh; y++ {
			sy0 := y * sh / dh
			sy1 := (y + 1) * sh / dh
			if sy1 <= sy0 {
				sy1 = sy0 + 1
			}
			for x := 0; x < dw; x++ {
				sx0 := x * sw / dw
				sx1 := (x + 1) * sw / dw
				if sx1 <= sx0 {
					sx1 = sx0 + 1
				}
				var rs, gs, bs, n uint32
				for sy := sy0; sy < sy1; sy++ {
					for sx := sx0; sx < sx1; sx++ {
						r, g, bl, _ := src.At(b.Min.X+sx, b.Min.Y+sy).RGBA()
						rs += r >> 8
						gs += g >> 8
						bs += bl >> 8
						n++
					}
				}
				dst.SetRGBA(x, y, color.RGBA{R: uint8(rs / n), G: uint8(gs / n), B: uint8(bs / n), A: 255})
			}
		}
		return dst
	}
	compare := func(name string, src image.Image) {
		t.Helper()
		got := provScaleDown(src, 128)
		want := refScale(src, 128)
		if got.Bounds() != want.Bounds() {
			t.Fatalf("%s bounds = %v, want %v", name, got.Bounds(), want.Bounds())
		}
		for y := 0; y < want.Bounds().Dy(); y++ {
			for x := 0; x < want.Bounds().Dx(); x++ {
				gi := y*got.Stride + x*4
				wi := y*want.Stride + x*4
				for c := 0; c < 4; c++ {
					if got.Pix[gi+c] != want.Pix[wi+c] {
						t.Fatalf("%s pixel (%d,%d) channel %d = %d, want %d", name, x, y, c, got.Pix[gi+c], want.Pix[wi+c])
					}
				}
			}
		}
	}
	// Opaque NRGBA.
	nrgba := image.NewNRGBA(image.Rect(0, 0, 300, 200))
	for y := 0; y < 200; y++ {
		for x := 0; x < 300; x++ {
			nrgba.SetNRGBA(x, y, color.NRGBA{uint8(x), uint8(y), uint8(x ^ y), 255})
		}
	}
	compare("nrgba opaque", nrgba)
	// Translucent NRGBA keeps generic alpha path.
	translucent := image.NewNRGBA(image.Rect(0, 0, 240, 180))
	for y := 0; y < 180; y++ {
		for x := 0; x < 240; x++ {
			translucent.SetNRGBA(x, y, color.NRGBA{uint8(x * 3), uint8(y * 2), 128, uint8((x + y) % 256)})
		}
	}
	compare("nrgba translucent", translucent)
	// Opaque RGBA.
	rgba := image.NewRGBA(image.Rect(0, 0, 260, 170))
	for y := 0; y < 170; y++ {
		for x := 0; x < 260; x++ {
			rgba.SetRGBA(x, y, color.RGBA{uint8(x + 7), uint8(y + 3), uint8(x * y), 255})
		}
	}
	compare("rgba opaque", rgba)
	// Translucent RGBA is premultiplied already; direct RGB bytes must still match.
	rgbaTranslucent := image.NewRGBA(image.Rect(0, 0, 260, 170))
	for y := 0; y < 170; y++ {
		for x := 0; x < 260; x++ {
			a := uint8((x + y) % 256)
			rgbaTranslucent.SetRGBA(x, y, color.RGBA{uint8(uint32(x) * uint32(a) / 255), uint8(uint32(y) * uint32(a) / 255), uint8(uint32(x^y) * uint32(a) / 255), a})
		}
	}
	compare("rgba translucent", rgbaTranslucent)
	// Gray.
	gray := image.NewGray(image.Rect(0, 0, 220, 140))
	for y := 0; y < 140; y++ {
		for x := 0; x < 220; x++ {
			gray.SetGray(x, y, color.Gray{Y: uint8(x*3 + y*5)})
		}
	}
	compare("gray", gray)
	// JPEG yields *image.YCbCr.
	var jb bytes.Buffer
	if err := jpeg.Encode(&jb, rgba, &jpeg.Options{Quality: 85}); err != nil {
		t.Fatalf("encode jpeg: %v", err)
	}
	ycc, _, err := image.Decode(bytes.NewReader(jb.Bytes()))
	if err != nil {
		t.Fatalf("decode jpeg: %v", err)
	}
	compare("ycbcr", ycc)
	// Every YCbCr subsample ratio, including a non-zero Rect origin.
	for _, ratio := range []image.YCbCrSubsampleRatio{
		image.YCbCrSubsampleRatio444, image.YCbCrSubsampleRatio422, image.YCbCrSubsampleRatio420,
		image.YCbCrSubsampleRatio440, image.YCbCrSubsampleRatio411, image.YCbCrSubsampleRatio410,
	} {
		rect := image.Rect(7, 5, 7+203, 5+151)
		sub := image.NewYCbCr(rect, ratio)
		for y := rect.Min.Y; y < rect.Max.Y; y++ {
			for x := rect.Min.X; x < rect.Max.X; x++ {
				sub.Y[sub.YOffset(x, y)] = uint8((x*7 + y*3) & 0xff)
			}
		}
		for i := range sub.Cb {
			sub.Cb[i] = uint8((i*13 + 40) & 0xff)
			sub.Cr[i] = uint8((i*29 + 90) & 0xff)
		}
		compare(fmt.Sprintf("ycbcr %d", ratio), sub)
	}
	// Parallel path (>= 1M pixels) on opaque and tricky translucent NRGBA.
	bigNRGBA := image.NewNRGBA(image.Rect(0, 0, 1200, 900))
	for y := 0; y < 900; y++ {
		for x := 0; x < 1200; x++ {
			bigNRGBA.SetNRGBA(x, y, color.NRGBA{uint8(250 - x%7), uint8(y * 251 % 256), uint8(x ^ y), 255})
		}
	}
	compare("nrgba opaque parallel", bigNRGBA)
	for _, tc := range []struct{ r, g, b, a uint8 }{
		{250, 204, 1, 251}, {128, 128, 128, 3}, {85, 170, 255, 0}, {255, 0, 0, 1}, {1, 2, 3, 254},
	} {
		bigNRGBA.SetNRGBA(600, 450, color.NRGBA{tc.r, tc.g, tc.b, tc.a})
	}
	compare("nrgba translucent parallel", bigNRGBA)

	// Thumbnail output shape and alpha blending over #f3f5fa.
	src := image.NewNRGBA(image.Rect(0, 0, 1024, 512))
	for y := 0; y < 512; y++ {
		for x := 0; x < 1024; x++ {
			src.SetNRGBA(x, y, color.NRGBA{255, 0, 0, 128})
		}
	}
	var pb bytes.Buffer
	if err := png.Encode(&pb, src); err != nil {
		t.Fatalf("encode png: %v", err)
	}
	dstPath := filepath.Join(t.TempDir(), "semi.jpg")
	if !mediaWriteThumb(pb.Bytes(), dstPath) {
		t.Fatal("mediaWriteThumb failed on semi-transparent png")
	}
	written, err := os.ReadFile(dstPath)
	if err != nil {
		t.Fatalf("read thumb: %v", err)
	}
	thumb, err := jpeg.Decode(bytes.NewReader(written))
	if err != nil {
		t.Fatalf("decode thumb: %v", err)
	}
	if b := thumb.Bounds(); b.Dx() != 512 || b.Dy() != 256 {
		t.Fatalf("thumb size = %dx%d, want 512x256", b.Dx(), b.Dy())
	}
	r, g, bl, _ := thumb.At(256, 128).RGBA()
	// 50% red over (0xf3,0xf5,0xfa): r≈249, g≈122, b≈125 (JPEG tolerance ±8).
	if got := int(r >> 8); got < 235 || got > 255 {
		t.Fatalf("blended red channel = %d, want near 249", got)
	}
	if got := int(g >> 8); got < 105 || got > 140 {
		t.Fatalf("blended green channel = %d, want near 122", got)
	}
	if got := int(bl >> 8); got < 105 || got > 142 {
		t.Fatalf("blended blue channel = %d, want near 125", got)
	}
}

func TestGoCoreMuseVideo2PollAndDispatch(t *testing.T) {
	t.Setenv("DISABLE_WORKERS", "1")
	app := newAuditTestApp(t)
	ctx := context.Background()

	var paths []string
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		paths = append(paths, r.URL.Path)
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/v1/video/generations/task_muse2" {
			_, _ = w.Write([]byte(`{"status":"SUCCESS","result_url":"https://cdn.example.com/muse2.mp4","usage":{"amount":1.5}}`))
			return
		}
		w.WriteHeader(http.StatusNotFound)
		_, _ = w.Write([]byte(`{"error":"not found"}`))
	}))
	t.Cleanup(ts.Close)
	channel := Row{"provider": "seedance", "base_url": ts.URL}
	res, err := provPollVideo(ctx, app, channel, "sk-test", "task_muse2", "zhenzhen-video-muse2")
	if err != nil {
		t.Fatalf("poll muse2: %v", err)
	}
	if res.Status != "succeeded" || res.VideoURL != "https://cdn.example.com/muse2.mp4" || !res.HasActual || res.ActualCost == nil || *res.ActualCost != 1.5 {
		t.Fatalf("muse2 poll result = %+v", res)
	}
	if len(paths) != 1 || paths[0] != "/v1/video/generations/task_muse2" {
		t.Fatalf("muse2 poll paths = %v, want legacy route only", paths)
	}
	if provIsMuseVideo("zhenzhen-video-muse2") || provIsMuseVideo2("zhenzhen-video-muse") {
		t.Fatal("muse v1/v2 helpers must match exactly, not by prefix")
	}
	if !provIsMuseVideo("ZHENZHEN-VIDEO-MUSE") || !provIsMuseVideo2(" Zhenzhen-Video-Muse2 ") {
		t.Fatal("muse helpers should be case-insensitive and trim whitespace")
	}
	// A sibling model name must not be captured by the v1 or v2 builder.
	if provIsMuseVideo("zhenzhen-video-muse-preview") || provIsMuseVideo2("zhenzhen-video-muse2-pro") {
		t.Fatal("muse helpers must reject prefixes/suffixes beyond the exact ids")
	}
	if provIsMuseVideo(strings.ToUpper("zhenzhen-video-muse2")) {
		t.Fatal("v1 helper must not match muse2")
	}
}

func TestGoCoreUpdateProxyResolutionAndSetting(t *testing.T) {
	t.Setenv("DISABLE_WORKERS", "1")
	t.Setenv("MUGUANG_UPDATE_PROXY", "")
	app := newAuditTestApp(t)

	if got := updateProxyURL(map[string]string{}); got != "" {
		t.Fatalf("empty settings proxy = %q, want empty", got)
	}
	t.Setenv("MUGUANG_UPDATE_PROXY", " http://env-proxy:7890 ")
	if got := updateProxyURL(map[string]string{"outbound_proxy": " http://outbound:1080 ", "update_proxy": " http://update:9090 "}); got != "http://update:9090" {
		t.Fatalf("update_proxy precedence = %q", got)
	}
	if got := updateProxyURL(map[string]string{"outbound_proxy": " http://outbound:1080 "}); got != "http://outbound:1080" {
		t.Fatalf("outbound_proxy fallback = %q", got)
	}
	if got := updateProxyURL(map[string]string{}); got != "http://env-proxy:7890" {
		t.Fatalf("env fallback = %q", got)
	}
	if got := app.updateSettings(map[string]string{"update_proxy": "http://update:9090"})["updateProxy"]; got != "http://update:9090" {
		t.Fatalf("updateSettings updateProxy = %v", got)
	}

	// adminCheckUpdates sends the release API request through the configured proxy.
	if err := app.setSetting("update_proxy", ""); err != nil {
		t.Fatalf("clear update_proxy: %v", err)
	}
	var proxyHits int
	var proxiedHost string
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		proxyHits++
		proxiedHost = r.URL.Host
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`[{"tag_name":"v1.0.1","name":"v1.0.1","draft":false,"prerelease":false,"assets":[]}]`))
	}))
	t.Cleanup(proxy.Close)
	t.Setenv("MUGUANG_GITHUB_API", "http://releases.example.invalid")
	if err := app.setSetting("update_proxy", proxy.URL); err != nil {
		t.Fatalf("set update_proxy: %v", err)
	}
	adminID := auditInsertUser(t, app, "9820", "core-upd-admin@example.test", "admin")
	adminToken := boundsToken(t, app, adminID, "core-upd-admin@example.test", "admin")
	handler := app.Handler()
	req := httptest.NewRequest(http.MethodPost, "/api/admin/updates/check", bytes.NewReader([]byte(`{}`)))
	req.Header.Set("Authorization", "Bearer "+adminToken)
	req.RemoteAddr = "127.0.0.1:12345"
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("updates/check status=%d body=%s, want 200", rec.Code, rec.Body.String())
	}
	if proxyHits != 1 || proxiedHost != "releases.example.invalid" {
		t.Fatalf("proxy hits=%d host=%q, want 1 via releases.example.invalid", proxyHits, proxiedHost)
	}

	// Invalid proxy is rejected with a clear 400 before network access.
	if err := app.setSetting("update_proxy", "ftp://bad-proxy:21"); err != nil {
		t.Fatalf("set invalid update_proxy: %v", err)
	}
	req = httptest.NewRequest(http.MethodPost, "/api/admin/updates/download", bytes.NewReader([]byte(`{}`)))
	req.Header.Set("Authorization", "Bearer "+adminToken)
	req.RemoteAddr = "127.0.0.1:12345"
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "更新代理地址无效") {
		t.Fatalf("invalid update proxy download status=%d body=%s, want 400 with 更新代理地址无效", rec.Code, rec.Body.String())
	}
}

func TestGoCoreLanDefaultAndSeedSettings(t *testing.T) {
	if got := initialListenHost(""); got != "0.0.0.0" {
		t.Fatalf("unset lan_enabled binds %q, want 0.0.0.0 (LAN default on)", got)
	}
	if got := initialListenHost("true"); got != "0.0.0.0" {
		t.Fatalf("lan_enabled=true binds %q, want 0.0.0.0", got)
	}
	if got := initialListenHost(" FALSE "); got != "127.0.0.1" {
		t.Fatalf("lan_enabled=false binds %q, want 127.0.0.1", got)
	}
	if got := initialListenHost("garbage"); got != "0.0.0.0" {
		t.Fatalf("unknown lan_enabled value binds %q, want default 0.0.0.0", got)
	}

	t.Setenv("DISABLE_WORKERS", "1")
	app := newAuditTestApp(t)
	if err := app.seedDatabase(); err != nil {
		t.Fatalf("seedDatabase: %v", err)
	}
	if got := app.getSetting("lan_enabled", ""); got != "true" {
		t.Fatalf("fresh seed lan_enabled = %q, want true", got)
	}
	if row, ok, err := app.queryRow("SELECT value FROM settings WHERE key = 'update_proxy'"); err != nil || !ok || str(row, "value") != "" {
		t.Fatalf("fresh seed update_proxy row: ok=%v err=%v row=%v", ok, err, row)
	}
}

func TestGoCoreHTTPCompression(t *testing.T) {
	t.Setenv("DISABLE_WORKERS", "1")
	app := newAuditTestApp(t)
	ts := httptest.NewServer(app.Handler())
	t.Cleanup(ts.Close)
	client := &http.Client{Transport: &http.Transport{DisableCompression: true}}

	// Large JSON API response is gzipped when accepted.
	req, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/openapi.json", nil)
	req.Header.Set("Accept-Encoding", "gzip")
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("GET openapi gzip: %v", err)
	}
	gzBody, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || resp.Header.Get("Content-Encoding") != "gzip" {
		t.Fatalf("openapi gzip status=%d encoding=%q, want 200 gzip", resp.StatusCode, resp.Header.Get("Content-Encoding"))
	}
	if !strings.Contains(resp.Header.Get("Vary"), "Accept-Encoding") {
		t.Fatalf("openapi Vary = %q, want Accept-Encoding", resp.Header.Get("Vary"))
	}
	zr, err := gzip.NewReader(bytes.NewReader(gzBody))
	if err != nil {
		t.Fatalf("gzip reader: %v", err)
	}
	plain, _ := io.ReadAll(zr)
	zr.Close()
	if !bytes.Equal(plain, openAPIBytes) {
		t.Fatalf("decompressed openapi mismatch: %d vs %d bytes", len(plain), len(openAPIBytes))
	}

	// q=0 disables compression.
	req, _ = http.NewRequest(http.MethodGet, ts.URL+"/api/openapi.json", nil)
	req.Header.Set("Accept-Encoding", "gzip;q=0, identity")
	resp, err = client.Do(req)
	if err != nil {
		t.Fatalf("GET openapi q=0: %v", err)
	}
	_, _ = io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.Header.Get("Content-Encoding") == "gzip" {
		t.Fatal("Accept-Encoding gzip;q=0 must not return gzip")
	}

	// Small API responses stay identity-encoded.
	req, _ = http.NewRequest(http.MethodGet, ts.URL+"/api/health", nil)
	req.Header.Set("Accept-Encoding", "gzip")
	resp, err = client.Do(req)
	if err != nil {
		t.Fatalf("GET health gzip: %v", err)
	}
	smallBody, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.Header.Get("Content-Encoding") == "gzip" {
		t.Fatalf("small health response was compressed")
	}
	if len(smallBody) == 0 {
		t.Fatal("health response empty")
	}

	// writeStatic compresses large text assets and leaves small ones alone.
	big := bytes.Repeat([]byte("body{color:#123456}"), 300)
	req = httptest.NewRequest(http.MethodGet, "/assets/app.css", nil)
	req.Header.Set("Accept-Encoding", "gzip")
	rec := httptest.NewRecorder()
	app.writeStatic(rec, req, "assets/app.css", big, "text/css; charset=utf-8", "public, max-age=31536000, immutable")
	if rec.Header().Get("Content-Encoding") != "gzip" || rec.Header().Get("Cache-Control") != "public, max-age=31536000, immutable" {
		t.Fatalf("writeStatic headers encoding=%q cache=%q", rec.Header().Get("Content-Encoding"), rec.Header().Get("Cache-Control"))
	}
	zr, err = gzip.NewReader(bytes.NewReader(rec.Body.Bytes()))
	if err != nil {
		t.Fatalf("writeStatic gzip decode: %v", err)
	}
	unzipped, _ := io.ReadAll(zr)
	zr.Close()
	if !bytes.Equal(unzipped, big) {
		t.Fatal("writeStatic gzip body mismatch")
	}
	smallReq := httptest.NewRequest(http.MethodGet, "/index.html", nil)
	smallReq.Header.Set("Accept-Encoding", "gzip")
	smallRec := httptest.NewRecorder()
	app.writeStatic(smallRec, smallReq, "index.html", []byte("<html>ok</html>"), "text/html; charset=utf-8", "no-cache")
	if smallRec.Header().Get("Content-Encoding") != "" || smallRec.Body.String() != "<html>ok</html>" {
		t.Fatalf("small static response should be plain: encoding=%q body=%q", smallRec.Header().Get("Content-Encoding"), smallRec.Body.String())
	}
}

func TestGoCoreIndexesAndWorkerStateCleanup(t *testing.T) {
	t.Setenv("DISABLE_WORKERS", "1")
	app := newAuditTestApp(t)
	for _, name := range []string{
		"idx_generations_shot_created", "idx_generations_status_created",
		"idx_image_generations_status_created", "idx_assets_project_order",
		"idx_assets_order", "idx_assets_category", "idx_script_runs_status_created",
	} {
		if row, ok, _ := app.queryRow("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?", name); !ok || row == nil {
			t.Fatalf("migration missing index %s", name)
		}
	}
	// Idempotent: re-running migrate on the existing DB succeeds.
	if err := app.migrate(); err != nil {
		t.Fatalf("second migrate: %v", err)
	}

	// Stats aggregate matches individual counts.
	now := nowISO()
	for i, status := range []string{"queued", "processing", "succeeded", "succeeded", "failed", "canceled"} {
		if _, err := app.execSQL(`INSERT INTO generations (id, provider, status, prompt, created_at, updated_at) VALUES (?, 'seedance', ?, 'p', ?, ?)`,
			"gen_stats_"+itoa64(int64(i)), status, now, now); err != nil {
			t.Fatalf("insert stats generation %d: %v", i, err)
		}
	}
	stats, err := app.mediaGenerationStats()
	if err != nil {
		t.Fatalf("mediaGenerationStats: %v", err)
	}
	if stats["total"] != int64(6) || stats["active"] != int64(2) || stats["succeeded"] != int64(2) || stats["failed"] != int64(1) || stats["canceled"] != int64(1) {
		t.Fatalf("stats = %#v", stats)
	}

	// Worker state is dropped when the App closes.
	_ = wkStateFor(app)
	if err := app.Close(); err != nil {
		t.Fatalf("close app: %v", err)
	}
	wkStatesMu.Lock()
	_, leaked := wkStates[app]
	wkStatesMu.Unlock()
	if leaked {
		t.Fatal("worker state leaked after App.Close")
	}
}

func TestGoCoreThumbConcurrentEnsureAndBombBackfill(t *testing.T) {
	t.Setenv("DISABLE_WORKERS", "1")
	app := newAuditTestApp(t)
	uploads := app.storagePath("uploads")
	if err := os.MkdirAll(uploads, 0o755); err != nil {
		t.Fatalf("mkdir uploads: %v", err)
	}
	src := filepath.Join(uploads, "conc.png")
	if err := os.WriteFile(src, thumbsTestPNG(t, 700, 500), 0o644); err != nil {
		t.Fatalf("write source png: %v", err)
	}

	type result struct {
		url string
		ok  bool
	}
	// The number of writers must equal the number of results drained below.
	// Draining fewer leaves goroutines still writing while the test reads the
	// thumbnails, which reads a half-written JPEG and reports "unexpected EOF"
	// on slower runners.
	const sameIDWriters = 6
	distinctIDs := []int64{100, 101, 102, 103}
	totalWriters := sameIDWriters + len(distinctIDs)
	results := make(chan result, totalWriters)
	for i := 0; i < sameIDWriters; i++ {
		go func() {
			u, ok := app.mediaEnsureAssetThumb(42, src)
			results <- result{u, ok}
		}()
	}
	for _, id := range distinctIDs {
		go func() {
			u, ok := app.mediaEnsureAssetThumb(id, src)
			results <- result{u, ok}
		}()
	}
	for i := 0; i < totalWriters; i++ {
		res := <-results
		if !res.ok || res.url == "" {
			t.Fatalf("concurrent mediaEnsureAssetThumb failed: %+v", res)
		}
	}
	for _, id := range append([]int64{42}, distinctIDs...) {
		thumb := app.mediaURLToPath("/media/thumbs/" + assetThumbName(id))
		data, err := os.ReadFile(thumb)
		if err != nil {
			t.Fatalf("read concurrent thumb %d: %v", id, err)
		}
		img, err := jpeg.Decode(bytes.NewReader(data))
		if err != nil {
			t.Fatalf("decode concurrent thumb %d: %v", id, err)
		}
		if b := img.Bounds(); b.Dx() != 512 || b.Dy() != 366 {
			t.Fatalf("concurrent thumb %d size = %dx%d, want 512x366", id, b.Dx(), b.Dy())
		}
	}

	// Backfill must skip a pixel bomb quickly and never write its thumbnail.
	bombName := "bomb-backfill.png"
	if err := os.WriteFile(filepath.Join(uploads, bombName), coreBombPNG(200000, 200000), 0o644); err != nil {
		t.Fatalf("write bomb png: %v", err)
	}
	bombID := thumbsInsertAsset(t, app, "bomb", "image", "/media/uploads/"+bombName, "")
	generated, skipped := app.mediaBackfillAssetThumbs(context.Background(), 0)
	if generated != 0 || skipped != 1 {
		t.Fatalf("bomb backfill generated=%d skipped=%d, want 0/1", generated, skipped)
	}
	if mediaFileExists(app.storagePath("thumbs", assetThumbName(bombID))) {
		t.Fatal("bomb backfill wrote a thumbnail")
	}
	if got := str(thumbsAssetRow(t, app, bombID), "thumb_path"); got != "" {
		t.Fatalf("bomb asset thumb_path = %q, want empty", got)
	}
}

func TestGoCoreDownloadToFileStreamsAndCleansTemp(t *testing.T) {
	t.Setenv("DISABLE_WORKERS", "1")
	app := newAuditTestApp(t)
	payload := bytes.Repeat([]byte("video-frame-"), 300)
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/ok.mp4":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(payload)
		default:
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte("upstream boom"))
		}
	}))
	t.Cleanup(ts.Close)
	// The download guard only accepts a private target when it belongs to the
	// channel's own endpoint. httptest serves from 127.0.0.1, so the channel is
	// declared the way a self-hosted provider would be: its base_url is the
	// server handing back the result. The streaming and cleanup assertions below
	// are unchanged.
	channel := Row{"provider": "seedance", "base_url": ts.URL}
	dir := t.TempDir()
	dest := filepath.Join(dir, "out.mp4")
	n, err := provDownloadToFile(context.Background(), app, channel, "", ts.URL+"/ok.mp4", dest)
	if err != nil {
		t.Fatalf("provDownloadToFile ok: %v", err)
	}
	if n != int64(len(payload)) {
		t.Fatalf("written bytes = %d, want %d", n, len(payload))
	}
	got, err := os.ReadFile(dest)
	if err != nil || !bytes.Equal(got, payload) {
		t.Fatalf("downloaded file mismatch: err=%v len=%d", err, len(got))
	}
	entries, _ := os.ReadDir(dir)
	if len(entries) != 1 || entries[0].Name() != "out.mp4" {
		t.Fatalf("temp download files left behind: %v", entries)
	}

	badDest := filepath.Join(dir, "bad.mp4")
	_, err = provDownloadToFile(context.Background(), app, channel, "", ts.URL+"/fail.mp4", badDest)
	var pe *ProviderError
	if !errors.As(err, &pe) || pe.Status != http.StatusInternalServerError {
		t.Fatalf("upstream 500 error = %v, want *ProviderError 500", err)
	}
	if mediaFileExists(badDest) {
		t.Fatal("failed download must not leave destination file")
	}
	entries, _ = os.ReadDir(dir)
	if len(entries) != 1 {
		t.Fatalf("failed download left temp files: %v", entries)
	}
}
