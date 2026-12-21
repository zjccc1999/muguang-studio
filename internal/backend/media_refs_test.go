package backend

import (
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"reflect"
	"strconv"
	"testing"
)

type mediaRefsAssetFixture struct {
	id        int64
	name      string
	mediaType string
	category  string
	filePath  string
	mime      string
	size      int64
}

func mediaRefsNewApp(tb testing.TB) *App {
	tb.Helper()
	root := tb.TempDir()
	for _, key := range []string{
		"APP_ROOT", "APP_ENV_FILE", "APP_DATA_HOME", "DATA_DIR", "STORAGE_DIR", "DB_FILE",
		"APP_SECRET", "APP_HOST", "HOST", "APP_PORT", "PORT", "TRUST_PROXY", "PUBLIC_BASE_URL",
		"COOKIE_SECURE", "MUGUANG_GITHUB_API", "MUGUANG_UPDATE_REPO",
		"MUGUANG_GITHUB_TOKEN", "GITHUB_TOKEN", "GH_TOKEN",
		"HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy",
	} {
		tb.Setenv(key, "")
	}
	tb.Setenv("APP_ENV_FILE", filepath.Join(root, "missing.env"))
	dataDir := filepath.Join(root, "data")
	storageDir := filepath.Join(root, "storage")
	app, err := New(Options{
		Root:       root,
		DataDir:    dataDir,
		StorageDir: storageDir,
		DBFile:     filepath.Join(dataDir, "media-refs.db"),
		Host:       "127.0.0.1",
		Port:       0,
		Version:    "test",
		NoBrowser:  true,
	})
	if err != nil {
		tb.Fatalf("New with isolated temp dirs: %v", err)
	}
	tb.Cleanup(func() {
		_ = app.Close()
	})
	return app
}

func mediaRefsSeedAsset(tb testing.TB, app *App, name, mediaType, category, filePath, mime string, size int64) mediaRefsAssetFixture {
	tb.Helper()
	now := nowISO()
	res, err := app.execSQL(
		`INSERT INTO assets (name, type, category, file_path, mime, size, created_at, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		name, mediaType, category, filePath, mime, size, now, now,
	)
	if err != nil {
		tb.Fatalf("insert asset %q: %v", name, err)
	}
	id, err := res.LastInsertId()
	if err != nil {
		tb.Fatalf("asset %q LastInsertId: %v", name, err)
	}
	return mediaRefsAssetFixture{
		id: id, name: name, mediaType: mediaType, category: category,
		filePath: filePath, mime: mime, size: size,
	}
}

func mediaRefsAssetRef(f mediaRefsAssetFixture, slot string) map[string]any {
	ref := map[string]any{
		"assetId": f.id, "name": f.name, "mediaType": f.mediaType,
		"category": f.category, "filePath": f.filePath, "url": f.filePath,
		"mime": f.mime, "size": f.size,
	}
	if slot == "first" || slot == "last" {
		ref["slot"] = slot
	}
	return ref
}

func mediaRefsRemoteRef(name, mediaType, rawURL, mime string, slot any, hasSlot bool) map[string]any {
	ref := map[string]any{"name": name, "mediaType": mediaType, "url": rawURL, "mime": mime}
	if hasSlot {
		ref["slot"] = slot
	}
	return ref
}

func mediaRefsAssertEqual(t *testing.T, got, want []map[string]any) {
	t.Helper()
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("refs mismatch\ngot:  %s\nwant: %s", jsonText(got), jsonText(want))
	}
}

func TestMediaCleanRefsPreservesOrderFieldsSlotsAndFallback(t *testing.T) {
	app := mediaRefsNewApp(t)
	a1 := mediaRefsSeedAsset(t, app, "角色·林夏", "image", "character", "/media/uploads/linxia.png", "image/png", 2048)
	a2 := mediaRefsSeedAsset(t, app, "场景·雨夜天台", "video", "scene", "/media/outputs/rooftop.mp4", "video/mp4", 987654321)
	a3 := mediaRefsSeedAsset(t, app, "旁白·阿澈", "audio", "voice", "/media/audio/narrator.mp3", "audio/mpeg", 54321)
	missingID := int64(9999)

	raw := []any{
		map[string]any{"assetId": float64(a1.id), "slot": "first", "name": "输入名称不应覆盖库内名称"},
		map[string]any{"assetId": float64(a1.id)},
		map[string]any{"assetId": strconv.FormatInt(a2.id, 10), "slot": "last"},
		map[string]any{"assetId": json.Number(strconv.FormatInt(a3.id, 10)), "slot": "first"},
		map[string]any{"assetId": float64(a2.id), "slot": "middle"},
		map[string]any{"assetId": float64(a1.id), "slot": "last"},
		nil,
		"not-an-object",
		float64(42),
		map[string]any{"assetId": float64(missingID), "url": "https://cdn.example.test/refs/ghost.webm", "name": "幽灵视频", "mediaType": "video", "mime": "video/webm", "slot": "custom"},
		map[string]any{"assetId": "abc", "url": "http://cdn.example.test/refs/bad-id.ogg", "name": "", "mediaType": "audio", "mime": "audio/ogg", "slot": "custom"},
		map[string]any{"assetId": 0, "url": "https://cdn.example.test/refs/zero.png"},
		map[string]any{"url": "https://cdn.example.test/refs/no-asset.webp", "name": "纯远程参考", "mediaType": "image", "mime": "image/webp"},
		map[string]any{"assetId": float64(a3.id), "slot": "last", "url": "https://ignored.example.test/should-not-leak.png", "name": "输入名称不应覆盖库内名称"},
		map[string]any{"assetId": float64(a2.id), "slot": "last"},
		map[string]any{"assetId": float64(a1.id), "slot": ""},
		map[string]any{"url": "ftp://example.test/not-http.png"},
		map[string]any{"assetId": float64(missingID + 1), "url": "not-a-url"},
		map[string]any{"assetId": nil, "url": "https://cdn.example.test/refs/nil-id.mp4", "mediaType": "text", "name": "非法类型回退图片", "mime": "video/mp4"},
		map[string]any{"assetId": float64(a3.id), "slot": "FIRST", "url": "https://ignored.example.test/should-not-leak-2.png"},
	}
	if len(raw) != 20 {
		t.Fatalf("fixture has %d refs, want 20", len(raw))
	}

	expectedAll := []map[string]any{
		mediaRefsAssetRef(a1, "first"),
		mediaRefsAssetRef(a1, ""),
		mediaRefsAssetRef(a2, "last"),
		mediaRefsAssetRef(a3, "first"),
		mediaRefsAssetRef(a2, ""),
		mediaRefsAssetRef(a1, "last"),
		mediaRefsRemoteRef("幽灵视频", "video", "https://cdn.example.test/refs/ghost.webm", "video/webm", "custom", true),
		mediaRefsRemoteRef("远程参考素材", "audio", "http://cdn.example.test/refs/bad-id.ogg", "audio/ogg", "custom", true),
		mediaRefsRemoteRef("远程参考素材", "image", "https://cdn.example.test/refs/zero.png", "", nil, false),
		mediaRefsRemoteRef("纯远程参考", "image", "https://cdn.example.test/refs/no-asset.webp", "image/webp", nil, false),
		mediaRefsAssetRef(a3, "last"),
		mediaRefsAssetRef(a2, "last"),
		mediaRefsAssetRef(a1, ""),
		mediaRefsRemoteRef("非法类型回退图片", "image", "https://cdn.example.test/refs/nil-id.mp4", "video/mp4", nil, false),
		mediaRefsAssetRef(a3, ""),
	}

	got, err := app.mediaCleanRefs(raw, false)
	if err != nil {
		t.Fatalf("mediaCleanRefs(requireAssets=false): %v", err)
	}
	mediaRefsAssertEqual(t, got, expectedAll)

	// slot must be absent, not empty, when the input slot is missing or unsupported.
	if _, exists := got[1]["slot"]; exists {
		t.Fatalf("asset ref without slot leaked slot key: %v", got[1]["slot"])
	}
	if _, exists := got[4]["slot"]; exists {
		t.Fatalf("unsupported asset slot leaked into output: %v", got[4]["slot"])
	}

	t.Run("requireAssets_drops_remote_fallbacks", func(t *testing.T) {
		want := append([]map[string]any{}, expectedAll[:6]...)
		want = append(want, expectedAll[10:13]...)
		want = append(want, expectedAll[14])
		got, err := app.mediaCleanRefs(raw, true)
		if err != nil {
			t.Fatalf("mediaCleanRefs(requireAssets=true): %v", err)
		}
		mediaRefsAssertEqual(t, got, want)
	})

	t.Run("empty_list_stays_json_array", func(t *testing.T) {
		got, err := app.mediaCleanRefs([]any{}, false)
		if err != nil {
			t.Fatalf("mediaCleanRefs([]): %v", err)
		}
		if got == nil || len(got) != 0 {
			t.Fatalf("empty input returned %#v, want non-nil empty slice", got)
		}
		if text := jsonText(got); text != "[]" {
			t.Fatalf("empty input marshals to %q, want []", text)
		}
	})

	t.Run("no_queryable_ids_returns_empty", func(t *testing.T) {
		input := []any{nil, map[string]any{"assetId": "abc"}, map[string]any{"assetId": -3}}
		got, err := app.mediaCleanRefs(input, true)
		if err != nil {
			t.Fatalf("mediaCleanRefs(no valid ids): %v", err)
		}
		if got == nil || len(got) != 0 {
			t.Fatalf("no valid ids returned %#v, want non-nil empty slice", got)
		}
	})

	t.Run("caps_at_60_refs", func(t *testing.T) {
		input := make([]any, 0, 61)
		for i := 0; i < 60; i++ {
			input = append(input, map[string]any{"assetId": float64(a1.id), "slot": "first"})
		}
		input = append(input, map[string]any{"url": "https://cdn.example.test/refs/beyond-cap.png"})
		want := make([]map[string]any, 60)
		for i := range want {
			want[i] = mediaRefsAssetRef(a1, "first")
		}
		got, err := app.mediaCleanRefs(input, false)
		if err != nil {
			t.Fatalf("mediaCleanRefs(61 refs): %v", err)
		}
		mediaRefsAssertEqual(t, got, want)
	})
}

func TestMediaCleanRefsRejectsNonArray(t *testing.T) {
	app := mediaRefsNewApp(t)
	cases := map[string]any{
		"nil":         nil,
		"string":      "references",
		"object":      map[string]any{"assetId": 1},
		"typed_slice": []map[string]any{{"assetId": 1}},
	}
	for name, input := range cases {
		t.Run(name, func(t *testing.T) {
			got, err := app.mediaCleanRefs(input, false)
			if got != nil {
				t.Fatalf("got refs %#v, want nil", got)
			}
			var he *mediaHTTPError
			if !errors.As(err, &he) {
				t.Fatalf("error = %v (%T), want *mediaHTTPError", err, err)
			}
			if he.status != 400 || he.message != "references 必须是数组" {
				t.Fatalf("error = %d %q, want 400 %q", he.status, he.message, "references 必须是数组")
			}
		})
	}
}

var mediaRefsBenchSink []map[string]any

func BenchmarkMediaCleanRefs40(b *testing.B) {
	app := mediaRefsNewApp(b)
	const refCount = 40
	ids := make([]int64, refCount)
	for i := range ids {
		mediaType := "image"
		if i%3 == 1 {
			mediaType = "video"
		} else if i%3 == 2 {
			mediaType = "audio"
		}
		fixture := mediaRefsSeedAsset(
			b, app,
			fmt.Sprintf("基准素材-%02d", i), mediaType, "other",
			fmt.Sprintf("/media/uploads/bench-%02d.bin", i), "application/octet-stream",
			int64(1024*(i+1)),
		)
		ids[i] = fixture.id
	}
	refs := make([]any, 0, refCount)
	for i, id := range ids {
		obj := map[string]any{"assetId": float64(id), "name": fmt.Sprintf("ref-%02d", i)}
		switch i % 3 {
		case 0:
			obj["slot"] = "first"
		case 1:
			obj["slot"] = "last"
		}
		refs = append(refs, obj)
	}
	raw := any(refs)

	b.ReportAllocs()
	b.ResetTimer()
	var out []map[string]any
	for i := 0; i < b.N; i++ {
		var err error
		out, err = app.mediaCleanRefs(raw, false)
		if err != nil {
			b.Fatalf("mediaCleanRefs: %v", err)
		}
		if len(out) != refCount {
			b.Fatalf("got %d refs, want %d", len(out), refCount)
		}
	}
	b.StopTimer()
	mediaRefsBenchSink = out
}
