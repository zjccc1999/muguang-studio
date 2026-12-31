// language: Go, file: internal/backend/seed.go, package backend
// First-run seeding ported from server/seed.js and server/skills.js.
package backend

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"math/big"
	"os"
	"strings"
	"time"

	webassets "github.com/zjccc1999/muguang-studio"
)

func seedDaysAgo(days float64) string {
	t := time.Now().Add(-time.Duration(days * float64(24*time.Hour)))
	return t.UTC().Format("2006-01-02T15:04:05.000Z")
}

const seedSampleScript = `《长夜将明》第一集 · 雨夜来客

1-1 夜 外 老港口
暴雨砸在潮湿的码头上，探照灯从灯塔顶端缓慢扫过海面。林晚撑着一把黑伞站在积水边，风衣下摆被风掀起。她低头看了一眼手机里那张泛黄的旧照片，又抬头望向不远处仍亮着灯的旧照相馆。她收拢伞，快步穿过雨幕，鞋跟踩碎地上的灯光倒影。
林晚（低声，克制）：雨停之前，我一定要找到那张底片。

1-2 夜 内 旧照相馆
老照相馆里只亮着一盏暖黄台灯，木质柜台上摆满旧相机。门上的铜铃轻响，林晚推门进来，雨水顺着伞尖滴在地板上。柜台后的顾沉抬起头，手里的镜头布停住。两人隔着柜台对视，谁都没有先开口。林晚从口袋里拿出那张旧照片，轻轻推到台灯下。顾沉的目光落在照片上，手指顿了一下，没有立刻去接。
林晚（压着情绪）：十年了，你还是不肯告诉我，那天晚上你拍到了什么。
顾沉（低沉）：有些底片，洗出来，就再也回不去了。

1-3 夜 内 暗房
暗房里只有红灯亮着。顾沉把一张底片夹在放大机下，林晚站在他身侧，屏住呼吸。白光一闪，相纸被放进显影液。水面轻轻晃动，一张模糊的人影慢慢浮现——那人站在老港口的灯塔下，脸朝着镜头。林晚的笑意一点点敛去，手指攥紧托盘边缘。顾沉关掉放大机，暗房重新陷入深红。
林晚（声音发紧）：这个人……那晚不是已经死了吗？
顾沉（很轻）：所以我一直不敢洗。
门外忽然传来三下敲门声，两人同时转头看向暗房门缝里透进来的冷光。`

func seedModels() []map[string]any {
	base := []map[string]any{
		{
			"key": "seedance-2.5-standard", "id": "seedance-2.5-standard-{task}", "name": "Seedance 2.5 Standard",
			"description":   "全模态参考 · 最长 30 秒 · 支持 4K",
			"durations":     []int{4, 5, 6, 8, 10, 12, 15, 20, 25, 30},
			"resolutions":   []string{"480P", "720P", "1080P", "2K", "4K"},
			"ratios":        []string{"9:16", "16:9", "1:1", "4:3", "3:4", "21:9", "自适应"},
			"modes":         []string{"omniref", "first_last", "text"},
			"supportsAudio": true, "pricePerSecond": 0.6,
		},
		{
			"key": "seedance-2.5-flash", "id": "seedance-2.5-flash-{task}", "name": "Seedance 2.5 Flash",
			"description":   "更快出片 · 最长 30 秒 · 480P / 720P",
			"durations":     []int{4, 5, 6, 8, 10, 12, 15, 20, 25, 30},
			"resolutions":   []string{"480P", "720P"},
			"ratios":        []string{"9:16", "16:9", "1:1", "4:3", "3:4", "21:9", "自适应"},
			"modes":         []string{"omniref", "first_last", "text"},
			"supportsAudio": true, "pricePerSecond": 0.3,
		},
		{
			"key": "seedance-2.0-fast", "id": "seedance-2.0-fast-{task}", "name": "Seedance 2.0 Fast",
			"description":   "4–15 秒 · 最高 4K · 高性价比",
			"durations":     []int{4, 5, 6, 8, 10, 12, 15},
			"resolutions":   []string{"480P", "720P", "1080P", "2K", "4K"},
			"ratios":        []string{"9:16", "16:9", "1:1", "4:3", "3:4", "21:9", "自适应"},
			"modes":         []string{"omniref", "first_last", "text"},
			"supportsAudio": true, "pricePerSecond": 0.25,
		},
		{
			"key": "seedance-2.0-mini", "id": "seedance-2.0-mini-{task}", "name": "Seedance 2.0 Mini",
			"description":   "轻量快速 · 4–15 秒 · 低成本试片",
			"durations":     []int{4, 5, 6, 8, 10, 12, 15},
			"resolutions":   []string{"480P", "720P", "1080P", "2K", "4K"},
			"ratios":        []string{"9:16", "16:9", "1:1", "4:3", "3:4", "21:9", "自适应"},
			"modes":         []string{"omniref", "first_last", "text"},
			"supportsAudio": true, "pricePerSecond": 0.12,
		},
	}
	for _, m := range seedZhenzhenCatalogV2VideoModels() {
		base = append(base, m)
	}
	for i := range base {
		applySeedVideoRate(base[i])
	}
	return base
}

// seedVideoRate is one row of the built-in video pricing table.
//   - oldRate: the flat pricePerSecond shipped before per-resolution pricing existed; used by
//     ensureVideoResolutionPricing to tell an untouched default from an admin-edited rate.
//   - base: the new flat fallback rate (used when a requested resolution has no explicit entry).
//   - byRes: CNY per second keyed by upper-case resolution, taken from the upstream channel's
//     observed price table for the multimodal-reference task.
type seedVideoRate struct {
	key     string
	oldRate float64
	base    float64
	byRes   map[string]float64
}

var seedVideoRateTable = []seedVideoRate{
	// Seedance 2.5 Standard — 480P/720P/1080P/2K/4K all priced upstream.
	{"seedance-2.5-standard", 0.6, 1.220424, map[string]float64{"480P": 0.544879, "720P": 1.220424, "1080P": 1.476582, "2K": 1.576213, "4K": 1.690738}},
	// Seedance 2.5 Flash — 480P/720P.
	{"seedance-2.5-flash", 0.3, 0.764141, map[string]float64{"480P": 0.340098, "720P": 0.764141}},
	// Seedance 2.0 Fast — 2K/4K unpriced upstream, so they fall back to the 1080P rate.
	{"seedance-2.0-fast", 0.25, 1.016454, map[string]float64{"480P": 0.316989, "720P": 0.681214, "1080P": 1.016454}},
	// Seedance 2.0 Mini — 2K/4K unpriced upstream, fall back to the 1080P rate.
	{"seedance-2.0-mini", 0.12, 0.754981, map[string]float64{"480P": 0.196928, "720P": 0.423481, "1080P": 0.754981}},
	// Seedance 2.0 满血折扣版.
	{"seedance-2.0-discount-multi", 0.28, 0.596667, map[string]float64{"480P": 0.2775, "720P": 0.596667, "1080P": 0.62625, "2K": 0.646667, "4K": 0.696667}},
	// Seedance 2.5 按秒折扣版 — base tier (no reference material) for 480P–4K; the reference-video
	// tier lives in seedVideoRefTiers. oldRate stays 0.40, the flat default shipped before r2.
	{"seedance-2.5-discount-multi", 0.40, 0.428571, map[string]float64{"480P": 0.314286, "720P": 0.428571, "1080P": 0.458571, "2K": 0.478571, "4K": 0.528571}},
	// Seedance 2.6 Flash.
	{"seedance-2.6-flash-multi", 0.97, 0.483235, map[string]float64{"720P": 0.483235, "1080P": 0.971611}},
	// Seedance 2.6 Standard.
	{"seedance-2.6-standard-multi", 0.45, 1.161821, map[string]float64{"720P": 1.161821, "1080P": 2.868566, "4K": 4.62672}},
	// Muse Video.
	{"zhenzhen-video-muse", 0.10, 0.098182, map[string]float64{"720P": 0.098182}},
	// HappyWan Standard (reference-to-video).
	{"happywan-standard-r2v", 0.5, 0.25, map[string]float64{"480P": 0.15, "720P": 0.25, "1080P": 0.425, "4K": 0.916666}},
}

func seedVideoRateFor(key string) (seedVideoRate, bool) {
	for _, r := range seedVideoRateTable {
		if r.key == key {
			return r, true
		}
	}
	return seedVideoRate{}, false
}

// seedVideoRefTier is the upstream per-second CNY price tier that applies once a generation
// includes a reference video. Models listed here publish two price tables: the base one in
// seedVideoRateTable (no reference material) and this one (video reference attached).
type seedVideoRefTier struct {
	base  float64
	byRes map[string]float64
}

var seedVideoRefTiers = map[string]seedVideoRefTier{
	// Seedance 2.5 按秒折扣版 — upstream supplier quote, video-reference column.
	"seedance-2.5-discount-multi": {
		base:  0.857143,
		byRes: map[string]float64{"480P": 0.628571, "720P": 0.857143, "1080P": 0.887143, "2K": 0.907143, "4K": 0.957143},
	},
}

const (
	seedVideoRefTierKey         = "seedance-2.5-discount-multi"
	seedVideoRefTierLegacyName  = "Seedance 2.5 满血折扣版 · 多模态参考"
	seedVideoRefTierName        = "Seedance 2.5 按秒折扣版 · 多模态参考"
	seedVideoRefTierDescription = "支持图片、视频和音频 · 480P–4K · 4–30 秒（带参考视频 4–20 秒）· 按秒计费，无参考素材与含参考视频分档计价 · 折扣版"
)

// applySeedVideoRate stamps the built-in per-resolution price table onto a seeded video model.
func applySeedVideoRate(m map[string]any) {
	key, _ := m["key"].(string)
	r, ok := seedVideoRateFor(key)
	if !ok {
		return
	}
	m["pricePerSecond"] = r.base
	byRes := make(map[string]float64, len(r.byRes))
	for k, v := range r.byRes {
		byRes[k] = v
	}
	m["pricePerSecondByResolution"] = byRes
	if tier, hasRef := seedVideoRefTiers[key]; hasRef {
		refByRes := make(map[string]float64, len(tier.byRes))
		for k, v := range tier.byRes {
			refByRes[k] = v
		}
		m["pricePerSecondWithVideoRef"] = tier.base
		m["pricePerSecondByResolutionWithVideoRef"] = refByRes
	}
}

// seedZhenzhenCatalogV2VideoModels is the v2 catalog additions for zhenzhen AI:
// Seedance discount / 2.6 multi-modal models and Muse Video.
func seedZhenzhenCatalogV2VideoModels() []map[string]any {
	standardRatios := func() []string {
		return []string{"9:16", "16:9", "1:1", "4:3", "3:4", "21:9", "自适应"}
	}
	list := []map[string]any{
		{
			"kind": "video", "key": "seedance-2.0-discount-multi", "id": "seedance-2.0-discount-multi",
			"name": "Seedance 2.0 满血折扣版 · 多模态参考", "description": "多模态参考 · 4–15 秒 · 最高 4K · 折扣版",
			"durations": []int{4, 5, 6, 8, 10, 12, 15}, "resolutions": []string{"480P", "720P", "1080P", "2K", "4K"},
			"ratios": standardRatios(), "modes": []string{"omniref"},
			"supportsAudio": true, "pricePerSecond": 0.28,
		},
		{
			"kind": "video", "key": seedVideoRefTierKey, "id": seedVideoRefTierKey,
			"name": seedVideoRefTierName, "description": seedVideoRefTierDescription,
			"durations": []int{4, 5, 6, 8, 10, 12, 15, 20, 25, 30}, "resolutions": []string{"480P", "720P", "1080P", "2K", "4K"},
			"ratios": standardRatios(), "modes": []string{"omniref"},
			"supportsAudio": true, "pricePerSecond": 0.40,
		},
		{
			"kind": "video", "key": "seedance-2.6-flash-multi", "id": "seedance-2.6-flash-multi",
			"name": "Seedance 2.6 Flash · 多模态参考", "description": "多模态参考 · 4–30 秒 · 720P / 1080P · 最多 10 图 5 视频 5 音频",
			"durations": []int{4, 5, 6, 8, 10, 12, 15, 20, 25, 30}, "resolutions": []string{"720P", "1080P"},
			"ratios": standardRatios(), "modes": []string{"omniref"},
			"supportsAudio": true, "pricePerSecond": 0.97,
		},
		{
			"kind": "video", "key": "seedance-2.6-standard-multi", "id": "seedance-2.6-standard-multi",
			"name": "Seedance 2.6 Standard · 多模态参考", "description": "多模态参考 · 4–30 秒 · 最高 4K · 最多 30 图 10 视频 10 音频",
			"durations": []int{4, 5, 6, 8, 10, 12, 15, 20, 25, 30}, "resolutions": []string{"720P", "1080P", "4K"},
			"ratios": standardRatios(), "modes": []string{"omniref"},
			"supportsAudio": true, "pricePerSecond": 0.45,
		},
		{
			"kind": "video", "key": "zhenzhen-video-muse", "id": "zhenzhen-video-muse",
			"name": "Muse Video", "description": "文生视频 / 最多 9 张参考图 · 2–10 秒 · 720P · 带声音",
			"durations": []int{4, 5, 6, 8, 10}, "resolutions": []string{"720P"},
			"ratios": []string{"9:16", "16:9", "1:1", "4:3", "3:4", "3:2", "2:3", "自适应"}, "modes": []string{"omniref", "text"},
			"supportsAudio": true, "pricePerSecond": 0.10,
		},
	}
	for _, m := range list {
		applySeedVideoRate(m)
	}
	return list
}

// seedZhenzhenCatalogV2ImageModels is the v2 image catalog additions for zhenzhen AI.
func seedZhenzhenCatalogV2ImageModels() []map[string]any {
	return []map[string]any{
		{
			"kind": "image", "key": "kling-v4-image", "id": "kling-v4-image", "name": "Kling 4.0 图片",
			"description":  "可灵 Kling 4.0 · 文生图 / 最多 10 张参考图（@Image1 引用）· 2K / 4K · PNG",
			"resolutions":  []string{"2K", "4K"},
			"ratios":       []string{"auto", "16:9", "9:16", "1:1", "4:3", "3:4", "3:2", "2:3", "21:9"},
			"supportsEdit": true, "maxRefs": 10, "outputFormats": []string{"png"}, "supportsTransparent": false, "supportsQuality": false,
			"price": 0.45, "priceByResolution": map[string]float64{"2K": 0.45, "4K": 0.72},
		},
		{
			"kind": "image", "key": "seedream-5.5-i2i", "id": "seedream-v5.5-i2i", "name": "Seedream 5.5 图生图",
			"description":  "seedream-v5.5-i2i · 参考图编辑 / 重绘（1–10 张），支持 1K–2K 与透明背景",
			"resolutions":  []string{"1K", "1.5K", "2K"},
			"ratios":       []string{"1:1", "4:3", "3:4", "16:9", "9:16", "3:2", "2:3", "21:9"},
			"supportsEdit": true, "maxRefs": 10, "outputFormats": []string{"png", "jpeg"}, "supportsTransparent": true, "supportsQuality": false,
			"price": 0.18, "priceByResolution": map[string]float64{"1K": 0.18, "1.5K": 0.18, "2K": 0.30},
		},
	}
}

func seedDemoModel() map[string]any {
	return map[string]any{
		"key": "demo-cinematic", "id": "demo-cinematic", "name": "Demo Cinematic · 本地演示",
		"description":   "本地 FFmpeg 动态样片合成，不调用 AI 模型",
		"durations":     []int{4, 5, 6, 8, 10, 12, 15, 30},
		"resolutions":   []string{"480P", "720P", "1080P"},
		"ratios":        []string{"9:16", "16:9", "1:1", "4:3", "3:4", "21:9", "自适应"},
		"modes":         []string{"omniref", "first_last", "text"},
		"supportsAudio": true, "pricePerSecond": 0,
	}
}

func seedHappyWanModel() map[string]any {
	m := map[string]any{
		"kind": "video", "key": "happywan-standard-r2v", "id": "happywan-standard-r2v", "name": "HappyWan Standard · 参考生视频",
		"description":   "默认视频模型 · 参考图 / 视频 / 音频生视频 · 9:16 · 最高 1080P（支持 4K 超分）· 4–45 秒",
		"durations":     []int{4, 5, 6, 8, 10, 12, 15, 20, 25, 30, 45},
		"resolutions":   []string{"480P", "720P", "1080P", "4K"},
		"ratios":        []string{"9:16", "16:9", "1:1", "4:3", "3:4", "21:9", "自适应"},
		"modes":         []string{"omniref"},
		"supportsAudio": true, "pricePerSecond": 0.5,
	}
	applySeedVideoRate(m)
	return m
}

func seedImageModels() []map[string]any {
	base := []map[string]any{
		{
			"kind": "image", "key": "nb-3-lowprice", "id": "zhenzhen-image-nb-3-lowprice", "name": "Banana 3 低价版",
			"description":  "文生图 / 参考图编辑（最多 14 张），按张计费，高性价比",
			"resolutions":  []string{"1K", "2K", "4K", "8K"},
			"ratios":       []string{"auto", "1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9", "1:4", "4:1", "1:8", "8:1"},
			"supportsEdit": true, "maxRefs": 14, "outputFormats": []string{"png", "jpeg"}, "supportsTransparent": false, "supportsQuality": false,
			"price": 0.1, "priceByResolution": map[string]float64{"1K": 0.1, "2K": 0.18, "4K": 0.32, "8K": 0.65},
		},
		{
			"kind": "image", "key": "nb-3", "id": "zhenzhen-image-nb-3", "name": "Banana 3",
			"description":  "文生图 / 参考图编辑（最多 14 张），最高 8K 输出",
			"resolutions":  []string{"1K", "2K", "4K", "8K"},
			"ratios":       []string{"1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9", "1:4", "4:1", "1:8", "8:1"},
			"supportsEdit": true, "maxRefs": 14, "outputFormats": []string{"png", "jpeg"}, "supportsTransparent": false, "supportsQuality": false,
			"price": 0.18, "priceByResolution": map[string]float64{"1K": 0.18, "2K": 0.3, "4K": 0.5, "8K": 0.95},
		},
		{
			"kind": "image", "key": "dola-seedream-5.5", "id": "dola-seedream-5.5-t2i", "name": "Seedream 5.5 海外版",
			"description":  "dola-seedream-5.5-t2i · 高真实感文生图，支持 1K–2K 与透明背景",
			"resolutions":  []string{"1K", "1.5K", "2K"},
			"ratios":       []string{"1:1", "4:3", "3:4", "16:9", "9:16", "3:2", "2:3", "21:9"},
			"supportsEdit": false, "maxRefs": 0, "outputFormats": []string{"png", "jpeg"}, "supportsTransparent": true, "supportsQuality": false,
			"price": 0.14, "priceByResolution": map[string]float64{"1K": 0.14, "1.5K": 0.14, "2K": 0.25},
		},
		{
			"kind": "image", "key": "seedream-5.5", "id": "seedream-v5.5-t2i", "name": "Seedream 5.5",
			"description":  "seedream-v5.5-t2i · 更高真实感，支持 1K–2K 与原生透明背景",
			"resolutions":  []string{"1K", "1.5K", "2K"},
			"ratios":       []string{"1:1", "4:3", "3:4", "16:9", "9:16", "3:2", "2:3", "21:9"},
			"supportsEdit": false, "maxRefs": 0, "outputFormats": []string{"png", "jpeg"}, "supportsTransparent": true, "supportsQuality": false,
			"price": 0.13, "priceByResolution": map[string]float64{"1K": 0.13, "1.5K": 0.13, "2K": 0.23},
		},
		{
			"kind": "image", "key": "qwen-image-2.1", "id": "qwen-image-2.1-turbo", "name": "Qwen Image 2.1 Turbo",
			"description":  "文生图与参考图编辑，最多 4 张参考图，最高 2K",
			"resolutions":  []string{"1K", "2K"},
			"ratios":       []string{"1:1", "2:3", "3:2", "3:4", "4:3", "9:16", "16:9", "21:9"},
			"supportsEdit": true, "maxRefs": 4, "outputFormats": []string{"png", "jpeg"}, "supportsTransparent": false, "supportsQuality": false,
			"price": 0.1, "priceByResolution": map[string]float64{"1K": 0.1, "2K": 0.18},
		},
		{
			"kind": "image", "key": "image-2.6-lowprice", "id": "zhenzhen-image-g-v2.6-lowprice", "name": "Image 2.6 低价版",
			"description":  "PNG 支持 1K / 2K / 4K，GIF 动图 1K；最多 16 张参考图",
			"resolutions":  []string{"1K", "2K", "4K"},
			"ratios":       []string{"auto", "1:1", "3:2", "2:3", "4:3", "3:4", "16:9", "9:16", "21:9"},
			"supportsEdit": true, "maxRefs": 16, "outputFormats": []string{"png", "jpeg", "webp", "gif"}, "supportsTransparent": false, "supportsQuality": true,
			"qualityOptions": []string{"auto", "low", "medium", "high", "xhigh", "max"},
			"price":          0.044, "priceByResolution": map[string]float64{"1K": 0.044, "2K": 0.12, "4K": 0.24},
		},
		{
			"kind": "image", "key": "nb-pro-lowprice", "id": "zhenzhen-image-nb-pro-lowprice", "name": "Banana Pro 低价版",
			"description":  "文生图 / 多图编辑（最多 14 张），1K / 2K / 4K，每次一张",
			"resolutions":  []string{"1K", "2K", "4K"},
			"ratios":       []string{"auto", "1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9"},
			"supportsEdit": true, "maxRefs": 14, "outputFormats": []string{"png"}, "supportsTransparent": false, "supportsQuality": false,
			"price": 0.09, "priceByResolution": map[string]float64{"1K": 0.09, "2K": 0.12, "4K": 0.15},
		},
	}
	for _, m := range seedZhenzhenCatalogV2ImageModels() {
		base = append(base, m)
	}
	return base
}

func seedDemoImageModel() map[string]any {
	return map[string]any{
		"kind": "image", "key": "demo-image", "id": "demo-image", "name": "Demo Poster · 本地演示",
		"description":  "本地合成海报样片，不调用 AI 模型；可作为零配置体验",
		"resolutions":  []string{"1K", "2K"},
		"ratios":       []string{"1:1", "3:4", "4:3", "9:16", "16:9"},
		"supportsEdit": true, "maxRefs": 3, "outputFormats": []string{"png", "jpeg", "webp"}, "supportsTransparent": false, "supportsQuality": false,
		"price": 0, "priceByResolution": map[string]float64{"1K": 0, "2K": 0},
	}
}

func seedArkModel() map[string]any {
	return map[string]any{
		"key": "ark-seedance-2.5", "id": "doubao-seedance-2-5-261111", "name": "Seedance 2.5 · Ark",
		"durations":     []int{4, 5, 6, 8, 10, 12, 15, 20, 25, 30},
		"resolutions":   []string{"480P", "720P", "1080P", "4K"},
		"ratios":        []string{"9:16", "16:9", "1:1", "4:3", "3:4", "21:9", "自适应"},
		"modes":         []string{"omniref", "first_last", "text"},
		"supportsAudio": true, "pricePerSecond": 0.6,
	}
}

func seedOpenAIVideoModel() map[string]any {
	return map[string]any{
		"key": "sora-2", "id": "sora-2", "name": "Sora 2（OpenAI Videos）",
		"durations":     []int{4, 8, 12},
		"resolutions":   []string{"480P", "720P", "1080P"},
		"ratios":        []string{"9:16", "16:9", "1:1"},
		"modes":         []string{"first_last", "text"},
		"supportsAudio": false, "pricePerSecond": 0.5,
	}
}

func (a *App) seedUsers() error {
	row, ok, err := a.queryRow("SELECT COUNT(*) AS n FROM users")
	if err != nil {
		return err
	}
	if ok && rowInt(row, "n") > 0 {
		return nil
	}
	now := nowISO()
	email := strings.ToLower(strings.TrimSpace(os.Getenv("APP_ADMIN_EMAIL")))
	if email == "" {
		email = "admin@zjccc"
	}
	password := os.Getenv("APP_ADMIN_PASSWORD")
	if password == "" {
		password = "zjccc"
	}
	if len([]rune(password)) < 5 {
		return errors.New("APP_ADMIN_PASSWORD 至少需要 5 个字符")
	}
	name := os.Getenv("APP_ADMIN_NAME")
	if name == "" {
		name = "管理员"
	}
	uuid, err := a.generateUserUUID()
	if err != nil {
		return err
	}
	hash, err := hashPassword(password)
	if err != nil {
		return err
	}
	if _, err := a.execSQL(
		`INSERT INTO users (uuid, name, email, password_hash, role, status, credits, avatar_color, created_at, updated_at)
		 VALUES (?, ?, ?, ?, 'admin', 'active', 50000, '#1d3fbf', ?, ?)`,
		uuid, name, email, hash, now, now,
	); err != nil {
		return fmt.Errorf("seed admin user: %w", err)
	}
	if os.Getenv("APP_ADMIN_PASSWORD") == "" {
		file := a.dataPath("initial-admin.txt")
		content := fmt.Sprintf("幕光 AI 首次启动管理员\n邮箱 %s\n密码 %s\n登录后请修改密码并删除本文件。\n", email, password)
		f, openErr := os.OpenFile(file, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
		if openErr == nil {
			_, writeErr := f.WriteString(content)
			closeErr := f.Close()
			if writeErr != nil {
				return writeErr
			}
			if closeErr != nil {
				return closeErr
			}
			logf("[setup] 首次登录信息已保存至 %s", file)
		} else if !errors.Is(openErr, os.ErrExist) {
			return fmt.Errorf("write initial-admin.txt: %w", openErr)
		}
	}
	if os.Getenv("SEED_DEMO") == "1" {
		demoName := os.Getenv("APP_DEMO_NAME")
		if demoName == "" {
			demoName = "演示创作者"
		}
		demoEmail := strings.TrimSpace(os.Getenv("APP_DEMO_EMAIL"))
		if demoEmail == "" {
			demoEmail = "demo@example.local"
		}
		demoPassword := os.Getenv("APP_DEMO_PASSWORD")
		if demoPassword == "" {
			buf := make([]byte, 18)
			if _, err := rand.Read(buf); err != nil {
				return err
			}
			demoPassword = base64.RawURLEncoding.EncodeToString(buf)
		}
		demoUUID, err := a.generateUserUUID()
		if err != nil {
			return err
		}
		demoHash, err := hashPassword(demoPassword)
		if err != nil {
			return err
		}
		if _, err := a.execSQL(
			`INSERT INTO users (uuid, name, email, password_hash, role, status, credits, avatar_color, created_at, updated_at)
			 VALUES (?, ?, ?, ?, 'creator', 'active', 20000, '#e06645', ?, ?)`,
			demoUUID, demoName, demoEmail, demoHash, now, now,
		); err != nil {
			return fmt.Errorf("seed demo user: %w", err)
		}
	}
	return nil
}

func (a *App) seedSettings() error {
	defaults := [][2]string{
		{"site_name", "幕光 AI"},
		{"site_tagline", "短剧视频工坊"},
		{"default_resolution", "1080P"},
		{"default_ratio", "9:16"},
		{"default_duration", "5"},
		{"default_video_model", "happywan-standard-r2v"},
		{"default_channel_id", ""},
		{"allow_registration", "false"},
		{"default_credits", "20000"},
		{"public_base_url", ""},
		{"outbound_proxy", os.Getenv("OUTBOUND_PROXY")},
		{"update_proxy", ""},
		{"lan_enabled", "true"},
		{"storage_note", "成片与参考素材默认保存在本机 storage 目录，请定期备份 data 与 storage。"},
	}
	for _, kv := range defaults {
		if _, err := a.execSQL("INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)", kv[0], kv[1]); err != nil {
			return err
		}
	}
	return nil
}

func (a *App) seedChannels() error {
	row, ok, err := a.queryRow("SELECT COUNT(*) AS n FROM channels")
	if err != nil {
		return err
	}
	if ok && rowInt(row, "n") > 0 {
		return nil
	}
	now := nowISO()
	apiKey := strings.TrimSpace(os.Getenv("SEEDANCE_API_KEY"))
	baseURL := strings.TrimSpace(os.Getenv("SEEDANCE_BASE_URL"))
	if baseURL == "" {
		baseURL = "https://api.seedance.nz"
	}
	realReady := apiKey != ""
	keyEnc, hint := "", ""
	// 真真 AI 是内置默认渠道；未填写 API Key 时仍保持启用，管理员在后台补齐即可。
	enabled, isDefault := 1, 1
	if realReady {
		keyEnc = a.encryptSecret(apiKey)
		hint = keyHint(apiKey)
	}
	seedanceModels := append([]map[string]any{}, seedModels()...)
	seedanceModels = append(seedanceModels, seedHappyWanModel())
	seedanceModels = append(seedanceModels, seedImageModels()...)
	seedanceRes, err := a.execSQL(
		`INSERT INTO channels (name, provider, base_url, api_key_enc, api_key_hint, models_json, enabled, is_default, priority, concurrency_limit, timeout_seconds, notes, created_at, updated_at)
		 VALUES (?, 'seedance', ?, ?, ?, ?, ?, ?, 1, 3, 1800, ?, ?, ?)`,
		"真真 AI · Seedance", baseURL, keyEnc, hint, jsonText(seedanceModels), enabled, isDefault,
		"Seedance 异步 /v1/videos 接口；支持文生、首尾帧与多模态参考。模型 ID 中 {task} 会按模式自动替换为 t2v / i2v / multi。",
		now, now,
	)
	if err != nil {
		return fmt.Errorf("seed seedance channel: %w", err)
	}
	seedanceID, _ := seedanceRes.LastInsertId()
	if _, err := a.execSQL(
		`INSERT INTO channels (name, provider, base_url, api_key_enc, api_key_hint, models_json, enabled, is_default, priority, concurrency_limit, timeout_seconds, notes, created_at, updated_at)
		 VALUES (?, 'ark', ?, '', '', ?, 0, 0, 20, 2, 1800, ?, ?, ?)`,
		"火山方舟 · Ark 兼容", "https://ark.cn-beijing.volces.com/api/v3", jsonText([]map[string]any{seedArkModel()}),
		"适用于火山方舟及所有兼容 /api/v3/contents/generations/tasks 协议的中转渠道（如 XRouter）。请按渠道文档核对模型 ID。",
		now, now,
	); err != nil {
		return fmt.Errorf("seed ark channel: %w", err)
	}
	if _, err := a.execSQL(
		`INSERT INTO channels (name, provider, base_url, api_key_enc, api_key_hint, models_json, enabled, is_default, priority, concurrency_limit, timeout_seconds, notes, created_at, updated_at)
		 VALUES (?, 'openai_video', ?, '', '', ?, 0, 0, 30, 2, 1800, ?, ?, ?)`,
		"OpenAI 兼容视频", "https://api.openai.com/v1", jsonText([]map[string]any{seedOpenAIVideoModel()}),
		"适用于 OpenAI /v1/videos 风格接口。JSON 提交，首帧参考图以 multipart input_reference 上传。",
		now, now,
	); err != nil {
		return fmt.Errorf("seed openai_video channel: %w", err)
	}
	res, err := a.execSQL(
		`INSERT INTO channels (name, provider, base_url, api_key_enc, api_key_hint, models_json, enabled, is_default, priority, concurrency_limit, timeout_seconds, notes, created_at, updated_at)
		 VALUES (?, 'demo', '', '', '', ?, 1, ?, 50, 1, 600, ?, ?, ?)`,
		"本地演示通道", jsonText([]any{seedDemoModel(), seedDemoImageModel()}), 0,
		"本地 FFmpeg 合成动态样片，用于零配置体验完整任务流程，不调用外部 AI 模型。",
		now, now,
	)
	if err != nil {
		return fmt.Errorf("seed demo channel: %w", err)
	}
	_ = res
	_ = a.setSetting("default_channel_id", fmt.Sprintf("%d", seedanceID))
	return nil
}

func (a *App) ensureVideoDefaults() error {
	if a.getSetting("default_video_defaults_v2", "") == "1" {
		return nil
	}
	for _, kv := range [][2]string{
		{"default_video_model", "happywan-standard-r2v"},
		{"default_resolution", "1080P"},
		{"default_ratio", "9:16"},
		{"default_duration", "5"},
		{"default_video_defaults_v2", "1"},
	} {
		if err := a.setSetting(kv[0], kv[1]); err != nil {
			return err
		}
	}
	return nil
}

func (a *App) seedLlmChannels() error {
	row, ok, err := a.queryRow("SELECT COUNT(*) AS n FROM llm_channels")
	if err != nil {
		return err
	}
	if ok && rowInt(row, "n") > 0 {
		return nil
	}
	now := nowISO()
	envKey := strings.TrimSpace(os.Getenv("LLM_API_KEY"))
	baseURL := strings.TrimSpace(os.Getenv("LLM_BASE_URL"))
	if baseURL == "" {
		baseURL = "https://api.openai.com/v1"
	}
	model := strings.TrimSpace(os.Getenv("LLM_MODEL"))
	protocol := strings.TrimSpace(os.Getenv("LLM_PROTOCOL"))
	if protocol == "" {
		protocol = "openai"
	}
	name := os.Getenv("LLM_CHANNEL_NAME")
	if name == "" {
		name = "大语言模型"
	}
	ready := envKey != ""
	keyEnc, hint := "", ""
	enabled, isDefault := 0, 0
	if ready {
		keyEnc = a.encryptSecret(envKey)
		hint = keyHint(envKey)
		enabled, isDefault = 1, 1
	}
	models := []map[string]any{}
	if model != "" {
		models = append(models, map[string]any{"id": model, "name": model})
	}
	_, err = a.execSQL(
		`INSERT INTO llm_channels (name, protocol, base_url, api_key_enc, api_key_hint, models_json, default_model, enabled, is_default, temperature, max_tokens, reasoning_effort, timeout_seconds, notes, created_at, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0.7, 32000, 'low', 600, ?, ?, ?)`,
		name, protocol, baseURL, keyEnc, hint, jsonText(models), model, enabled, isDefault,
		"在后台配置 Base URL、API Key 和模型。仅从显式 LLM_* 环境变量导入配置，不读取其他应用凭据。",
		now, now,
	)
	return err
}

type seedTemplateDef struct {
	Title, Category, Description, Content string
	Featured                              int
}

func seedTemplatesList() []seedTemplateDef {
	return []seedTemplateDef{
		{"雨夜电影感入场", "氛围", "适合悬疑、都市情感的冷调电影镜头", "暴雨夜的老街，湿润路面倒映霓虹招牌。镜头贴地缓慢向前推进，穿深色风衣的人物撑黑伞从景深处走入，风掀起衣角。冷青与琥珀对比色，35mm 胶片颗粒，浅景深，低机位，电影级体积光，环境声只有雨声和远处的船笛。", 1},
		{"双人对视 · 情绪拉扯", "人物", "用空间与眼神制造克制的戏剧张力", "室内近景，两个人隔着一张旧木桌对视，谁都没有先开口。暖黄台灯在侧脸勾出轮廓，窗外冷蓝雨幕虚化。镜头从其中一人握紧的手指特写，缓慢上摇到克制的眼神，呼吸声与雨滴声清晰，电影感暗调，真实皮肤质感。", 1},
		{"悬疑证物特写", "镜头", "用微距推近与光影变化放大秘密", "极近特写，一双戴白手套的手拿起一张旧底片，对着暗房的红灯端详。底片上的影像在光线下逐渐清晰，镜头以极慢速度推近，背景虚化成深红色光斑。微距摄影，胶片质感，颗粒细腻，氛围压抑而神秘。", 1},
		{"治愈系日常光影", "氛围", "温暖自然光，适合家庭与治愈题材", "夏日傍晚的小镇杂货铺门口，暖色夕阳穿过树叶落在旧木柜台上，风铃轻轻晃动，玻璃瓶里的橘子汽水冒着细密气泡。镜头缓慢横移，生活气息的细碎声音，柔和自然光，低饱和暖色胶片，真实而松弛。", 1},
		{"人物出场 · 慢动作回眸", "人物", "万能角色高光镜头，可用角色参考图锁定长相", "参考图中的人物在逆光中缓慢回头，发丝被风轻轻吹动，眼神从平静转为笃定。镜头以半速慢动作环绕四分之一圈，背景霓虹被拉成柔和光斑。人物特征稳定，服装一致，电影级轮廓光，真实肤质，浅景深。", 0},
		{"城市空镜 · 时间流逝", "空镜", "适合做转场或旁白铺底", "固定机位拍摄黄昏到入夜的城市天台，云层快速流动，远处楼宇的灯光一盏接一盏亮起，车流在街道上拖出细长光轨。延时摄影感，稳定构图，冷暖过渡自然，轻微胶片颗粒，无人物。", 0},
		{"动作场面 · 手持跟拍", "动作", "紧凑节奏与物理动感的动作镜头", "中景手持跟拍，人物在狭窄走廊里急促转身，外套下摆扫过画面，脚步落地有力。镜头随动作轻微晃动但主体始终清晰，环境光忽明忽暗，快速推近至手部关键动作特写，真实运动模糊，电影级动作设计，无多余人物。", 0},
		{"首尾帧 · 时空过渡", "首尾帧", "配合首帧与尾帧图片使用，让画面自然演变", "从首帧画面开始，镜头平稳向前推进，环境中的风、光线与细微尘埃自然流动；主体动作连贯，情绪逐步递进，最终自然落到尾帧的构图与姿态。过渡顺滑，不跳切，人物外观保持一致，电影级光影连续性。", 0},
	}
}

func (a *App) seedTemplates() error {
	row, ok, err := a.queryRow("SELECT COUNT(*) AS n FROM prompt_templates")
	if err != nil {
		return err
	}
	if ok && rowInt(row, "n") > 0 {
		return nil
	}
	now := nowISO()
	for _, t := range seedTemplatesList() {
		usage := 12 + seedRandInt(48)
		if _, err := a.execSQL(
			"INSERT INTO prompt_templates (title, category, description, content, is_featured, usage_count, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
			t.Title, t.Category, t.Description, t.Content, t.Featured, usage, now, now,
		); err != nil {
			return err
		}
	}
	return nil
}

func seedRandInt(max int) int {
	if max <= 0 {
		return 0
	}
	n, err := rand.Int(rand.Reader, big.NewInt(int64(max)))
	if err != nil {
		return 0
	}
	return int(n.Int64())
}

func seedReadAsset(name string) (string, error) {
	skillsFS := webassets.SkillsFS()
	if skillsFS == nil {
		return "", errors.New("skills fs unavailable")
	}
	data, err := fs.ReadFile(skillsFS, name)
	if err != nil {
		return "", err
	}
	return string(data), nil
}

func seedLoadAssetContent() (string, error) {
	main, err := seedReadAsset("ai-short-drama-asset-designer/SKILL.md")
	if err != nil {
		return "", err
	}
	charRef, err := seedReadAsset("ai-short-drama-asset-designer/references/character-five-view.md")
	if err != nil {
		return "", err
	}
	propRef, err := seedReadAsset("ai-short-drama-asset-designer/references/prop-three-view.md")
	if err != nil {
		return "", err
	}
	return strings.Join([]string{
		main,
		"\n\n===== 固定参考文件：references/character-five-view.md =====\n", charRef,
		"\n\n===== 固定参考文件：references/prop-three-view.md =====\n", propRef,
	}, "\n"), nil
}

func seedLoadCostumeContent() (string, error) {
	return seedReadAsset("character-costume-designer/SKILL.md")
}

func seedLoadFlovaContent() (string, error) {
	base := "flova-emotion-director-45s-shotlist"
	main, err := seedReadAsset(base + "/SKILL.md")
	if err != nil {
		return "", err
	}
	parts := []string{main}
	refs := [][2]string{
		{"情绪与表演参考（完整 50 条人物表演库）", "emotion-performance-library.md"},
		{"景别与镜头语言", "camera-language.md"},
		{"多语言对白时长参考", "dialogue-timing.md"},
		{"物理真实感约束（资产 / 安全转向 / 肤质 / 光源 / negative 动态裁剪）", "physical-realism.md"},
		{"输出模板与字段约束", "output-template.md"},
		{"交付前自检闸门", "self-check.md"},
		{"边界情况处理", "edge-cases.md"},
	}
	for _, ref := range refs {
		text, err := seedReadAsset(base + "/references/" + ref[1])
		if err != nil {
			return "", err
		}
		parts = append(parts, "\n\n===== 必读参考："+ref[0]+" · references/"+ref[1]+" =====\n", text)
	}
	return strings.Join(parts, "\n"), nil
}

const (
	seedFlovaOldDescription = "最新 45 秒版：内置完整 50 条人物表演库、景别镜头语言与多语言对白时长参考，输出逐场共享提示词与 1–18 个有效编号镜头的导演级表演分镜。"
	seedFlovaNewDescription = "最新 45 秒版：内置完整 50 条人物表演库、景别镜头语言、多语言对白时长参考、物理真实感约束、输出模板与自检闸门，输出逐场共享提示词与 1–18 个有效编号镜头的导演级表演分镜。"
)

func seedSkillFingerprint(content string) string {
	normalized := strings.ReplaceAll(content, "\r\n", "\n")
	sum := sha256.Sum256([]byte(normalized))
	return hex.EncodeToString(sum[:])
}

const seedAssetDesignerFields = `[{"key":"targetType","label":"对象类型","type":"select","defaultValue":"auto","options":[{"value":"auto","label":"自动判断"},{"value":"character","label":"角色"},{"value":"prop","label":"道具"},{"value":"scene","label":"场景"}]},{"key":"designMode","label":"版式 / 模式","type":"select","defaultValue":"auto","options":[{"value":"auto","label":"按技能自动判断"},{"value":"text","label":"文生图通用设定板"},{"value":"ref-five-view","label":"人物参考图 · 五格设定板"},{"value":"prop-three-view","label":"道具三视图固定模板"}]}]`

const seedCostumeDesignerFields = `[{"key":"promptOnly","label":"输出内容","type":"select","defaultValue":"full","options":[{"value":"full","label":"完整设计方案 + 参考提示词"},{"value":"prompt","label":"只要参考提示词"}]},{"key":"wardrobeScene","label":"适用场次 / 场景","type":"text","defaultValue":"","placeholder":"可选，例如：第 1 集雨夜港口 / 日常 / 正式场合"}]`

const seedFlovaFields = `[{"key":"scope","label":"场次范围","type":"select","defaultValue":"all","options":[{"value":"all","label":"剧本全部场次"},{"value":"first_episode","label":"仅第一集 / 第一场"},{"value":"custom","label":"由上方补充要求指定"}]},{"key":"resolutionNote","label":"画幅与画质","type":"select","defaultValue":"project","options":[{"value":"project","label":"跟随项目主画幅"},{"value":"9:16","label":"9:16 竖屏"},{"value":"16:9","label":"16:9 横屏"}]}]`

type seedSkillDef struct {
	Key, Name, ShortName, Badge, OutputType, Tone, Description, TaskLabel, TaskPlaceholder, DefaultInstruction, FieldsJSON string
	Load                                                                                                                   func() (string, error)
}

func seedSkillDefs() []seedSkillDef {
	return []seedSkillDef{
		{
			Key: "asset_designer", Name: "AI 短剧资产设计师", ShortName: "资产设计师", Badge: "图像提示词", OutputType: "image", Tone: "cobalt",
			Description: "角色、道具、场景设定板提示词。支持文生图、人物参考图五格设定板与道具三视图固定模板。",
			TaskLabel:   "要设计的资产", TaskPlaceholder: "例如：为林晚设计角色设定板；设计关键道具「旧底片」三视图；设计「雨夜老港口」无人物场景设定板……",
			DefaultInstruction: "请根据剧本，为其中最重要的一个角色设计角色设定板。", FieldsJSON: seedAssetDesignerFields, Load: seedLoadAssetContent,
		},
		{
			Key: "costume_designer", Name: "角色服装设计师", ShortName: "服装设计师", Badge: "服装方案 + 绘图提示词", OutputType: "costume", Tone: "rose",
			Description: "从身份、时代、场景与动作出发，输出完整服装设计方案与可直接用于 AI 绘图的提示词。",
			TaskLabel:   "角色与造型需求", TaskPlaceholder: "例如：为林晚设计第一集雨夜造型——28 岁调查记者，清冷利落，需要在暴雨港口长时间行走……",
			DefaultInstruction: "请根据剧本，为主角设计一套符合其身份、时代与主要场景的服装造型，并给出可直接绘图的参考提示词。", FieldsJSON: seedCostumeDesignerFields, Load: seedLoadCostumeContent,
		},
		{
			Key: "flova_emotion_director", Name: "Flova 情绪分镜导演", ShortName: "情绪分镜导演", Badge: "5–45 秒导演级分镜", OutputType: "storyboard", Tone: "violet",
			Description: seedFlovaNewDescription,
			TaskLabel:   "场次范围与补充要求", TaskPlaceholder: "例如：处理第一集全部场次；或：只处理场次 1-1 与 1-2，强化林晚与顾沉重逢时的克制情绪，保留原台词……",
			DefaultInstruction: "请处理剧本中的全部场次，按最新 45 秒版技能规范逐场输出完整的导演级表演分镜提示词，不省略任何场次。", FieldsJSON: seedFlovaFields, Load: seedLoadFlovaContent,
		},
	}
}

func (a *App) seedBuiltinSkills() error {
	now := nowISO()
	order := 1
	for _, def := range seedSkillDefs() {
		if row, found, err := a.queryRow("SELECT id FROM skills WHERE key = ?", def.Key); err != nil {
			return err
		} else if !found || row == nil {
			content := ""
			if loaded, loadErr := def.Load(); loadErr == nil {
				content = loaded
			} else {
				logf("[skills] load builtin failed: %s: %v", def.Key, loadErr)
			}
			if _, err := a.execSQL(
				`INSERT INTO skills (key, name, short_name, badge, output_type, tone, description, task_label, task_placeholder, default_instruction, fields_json, content, builtin, enabled, sort_order, created_at, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?, ?)`,
				def.Key, def.Name, def.ShortName, def.Badge, def.OutputType, def.Tone, def.Description, def.TaskLabel, def.TaskPlaceholder, def.DefaultInstruction,
				def.FieldsJSON, content, order, now, now,
			); err != nil {
				return fmt.Errorf("seed skill %s: %w", def.Key, err)
			}
		}
		order++
	}
	// Simplified Flova content sync: refresh only when the admin has not customized it.
	if flova, err := seedLoadFlovaContent(); err == nil {
		newFp := seedSkillFingerprint(flova)
		applied := a.getSetting("flova_builtin_fingerprint", "")
		if applied != newFp {
			if row, found, qerr := a.queryRow("SELECT id, content FROM skills WHERE key = 'flova_emotion_director'"); qerr == nil && found {
				currentFp := seedSkillFingerprint(str(row, "content"))
				if applied == "" || currentFp == applied {
					_, _ = a.execSQL(
						"UPDATE skills SET content = ?, description = CASE WHEN description = ? THEN ? ELSE description END, updated_at = ? WHERE id = ?",
						flova, seedFlovaOldDescription, seedFlovaNewDescription, nowISO(), rowInt(row, "id"),
					)
				}
			}
			_ = a.setSetting("flova_builtin_fingerprint", newFp)
		}
	}
	_ = a.setSetting("skills_seeded_v1", "1")
	_ = a.setSetting("flova_45s_seeded_v1", "1")
	return nil
}

// ---------- demo projects (only with SEED_DEMO=1) ----------

func (a *App) seedDemoOwnerID() any {
	if row, found, err := a.queryRow("SELECT id FROM users WHERE role = 'creator' ORDER BY id LIMIT 1"); err == nil && found {
		return rowInt(row, "id")
	}
	if row, found, err := a.queryRow("SELECT id FROM users WHERE role = 'admin' ORDER BY id LIMIT 1"); err == nil && found {
		return rowInt(row, "id")
	}
	return nil
}

func (a *App) seedAddEpisode(projectID int64, number int, title string) (int64, error) {
	res, err := a.execSQL("INSERT INTO episodes (project_id, number, title, created_at) VALUES (?, ?, ?, ?)", projectID, number, title, nowISO())
	if err != nil {
		return 0, err
	}
	return res.LastInsertId()
}

func (a *App) seedAddShot(episodeID int64, code, title, prompt string, opts map[string]any) error {
	now := nowISO()
	mode := defaultStr(provText(opts["mode"]), "omniref")
	ratio := defaultStr(provText(opts["ratio"]), "9:16")
	duration := provInt(opts["duration"], 5)
	resolution := defaultStr(provText(opts["resolution"]), "720P")
	sortOrder := provInt(opts["sortOrder"], 0)
	_, err := a.execSQL(
		`INSERT INTO shots (episode_id, code, title, prompt, negative_prompt, mode, ratio, duration, resolution, channel_id, model_id, voice, references_json, first_ref_json, last_ref_json, sort_order, status, created_at, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, '', '', '[]', '', '', ?, 'draft', ?, ?)`,
		episodeID, code, title, prompt, "模糊、变形、多余手指、低分辨率、水印、字幕、过度曝光", mode, ratio, duration, resolution, sortOrder, now, now,
	)
	return err
}

func (a *App) seedDemoProjects() error {
	if os.Getenv("SEED_DEMO") != "1" {
		return nil
	}
	row, ok, err := a.queryRow("SELECT COUNT(*) AS n FROM projects")
	if err != nil {
		return err
	}
	if ok && rowInt(row, "n") > 0 {
		return nil
	}
	owner := a.seedDemoOwnerID()
	addProject := func(title, synopsis, genre, style, aspectRatio, coverTheme, status string, days float64) (int64, error) {
		ts := seedDaysAgo(days)
		res, err := a.execSQL(
			`INSERT INTO projects (title, synopsis, genre, style, aspect_ratio, cover_theme, cover_asset, status, owner_id, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?)`,
			title, synopsis, genre, style, aspectRatio, coverTheme, status, owner, ts, ts,
		)
		if err != nil {
			return 0, err
		}
		return res.LastInsertId()
	}
	p1, err := addProject("长夜将明",
		"一场暴雨把旧港口的老照相馆重新照亮。调查记者林晚在冲洗一张十年前底片时，发现照片里站着一个本不该出现的人。",
		"悬疑 · 情感", "电影感 · 冷调霓虹 · 35mm 颗粒", "9:16", "midnight", "in_progress", 5.2)
	if err != nil {
		return err
	}
	e11, err := a.seedAddEpisode(p1, 1, "第一集 · 雨夜来客")
	if err != nil {
		return err
	}
	shots1 := []struct {
		code, title, prompt string
		opts                map[string]any
	}{
		{"E01-F001", "雨夜入港", "暴雨夜的老港口，灯塔光束缓慢扫过潮湿的集装箱。镜头从贴近积水路面的低机位向前推进，一个穿深色风衣的年轻女人撑黑伞走入画面，风掀起衣角。冷青色调，35mm 胶片颗粒，电影级浅景深，环境声只有雨声与远处的船笛。", map[string]any{"mode": "omniref", "duration": 6, "resolution": "720P", "sortOrder": 1}},
		{"E01-F002", "照相馆重逢", "老照相馆内，暖黄台灯与窗外的冷蓝雨幕形成对比。林晚抬头，看见门口站着多年未见的顾沉，两人隔着摆满旧相机的木桌对视。镜头先给握紧的手部特写，再缓慢上摇至克制的眼神，真实呼吸与雨声，暗调电影质感。", map[string]any{"mode": "first_last", "duration": 5, "resolution": "720P", "ratio": "自适应", "sortOrder": 2}},
		{"E01-F003", "底片里的秘密", "暗房红灯下，顾沉把旧底片举到灯前。镜头极慢推近，底片上模糊的人影逐渐清晰，他的手停顿了一瞬。微距摄影，红色安全灯与深蓝阴影交错，细小尘埃在光里浮动，悬疑氛围，胶片颗粒细腻。", map[string]any{"mode": "omniref", "duration": 8, "resolution": "1080P", "sortOrder": 3}},
		{"E01-F004", "灯塔之下", "黎明前的老港口，灯塔的光束最后一次扫过海面。女人独自站在防波堤尽头，手里攥着那张旧底片，风吹起她的风衣下摆。广角远景转中景，低饱和冷色调，海雾弥漫，缓慢推近，克制而辽阔。", map[string]any{"mode": "text", "duration": 5, "resolution": "720P", "ratio": "9:16", "sortOrder": 4}},
	}
	for _, s := range shots1 {
		if err := a.seedAddShot(e11, s.code, s.title, s.prompt, s.opts); err != nil {
			return err
		}
	}
	e12, err := a.seedAddEpisode(p1, 2, "第二集 · 暗房回声")
	if err != nil {
		return err
	}
	shots2 := []struct {
		code, title, prompt string
		opts                map[string]any
	}{
		{"E02-F001", "冲洗", "暗房里，显影液中的相纸慢慢浮现出一张脸。林晚俯身看着托盘，眼神从专注变成难以置信。俯拍特写，红色灯光，水面轻微晃动，镜头从相纸反光缓慢上移到她的眼睛。", map[string]any{"mode": "omniref", "duration": 5, "resolution": "720P", "sortOrder": 1}},
		{"E02-F002", "门外的脚步", "照相馆即将打烊，门外忽然传来三下克制的敲门声。林晚停在门后，手握住黄铜门把，没有立刻打开。镜头从门缝透进的冷光推近到她的侧脸，暖光与冷光在脸上交界，悬疑张力。", map[string]any{"mode": "first_last", "duration": 5, "resolution": "720P", "ratio": "自适应", "sortOrder": 2}},
		{"E02-F003", "潮汐之前", "台风登陆前的港口，乌云压得很低，海浪反复拍打石阶。照相馆二楼的窗户亮着一盏暖灯，窗帘后有人影走过。航拍缓慢拉升，冷蓝海面与一点暖光对照，情绪克制而紧张。", map[string]any{"mode": "omniref", "duration": 5, "resolution": "720P", "sortOrder": 3}},
	}
	for _, s := range shots2 {
		if err := a.seedAddShot(e12, s.code, s.title, s.prompt, s.opts); err != nil {
			return err
		}
	}

	p2, err := addProject("外婆的杂货铺",
		"在大城市疲惫不堪的苏禾回到小镇，接过外婆留下的杂货铺。一瓶汽水、一只风铃和一本赊账本，让她重新认识了这个夏天。",
		"治愈 · 家庭", "暖色胶片 · 自然光 · 生活流", "9:16", "jade", "in_progress", 2.4)
	if err != nil {
		return err
	}
	e21, err := a.seedAddEpisode(p2, 1, "第一集 · 回到小镇")
	if err != nil {
		return err
	}
	shots3 := []struct {
		code, title, prompt string
		opts                map[string]any
	}{
		{"E01-F001", "风铃响了", "夏日午后的小镇杂货铺，暖色阳光穿过树叶落在旧木柜台上，门上的玻璃风铃轻轻响起。苏禾推门走进来，手里拎着行李，抬头看见熟悉的一切，轻轻呼出一口气。镜头从风铃特写缓慢下摇到她微笑的眼睛，暖色胶片，自然光。", map[string]any{"mode": "omniref", "duration": 5, "resolution": "480P", "sortOrder": 1}},
		{"E01-F002", "一罐橘子糖", "杂货铺的老木柜台上，一只透明玻璃罐里装满橘子色水果糖。苏禾的指尖拂过罐盖，阳光在玻璃上折射出细碎光斑。微距特写，慢推，怀旧暖色调，画面安静温柔。", map[string]any{"mode": "text", "duration": 4, "resolution": "480P", "sortOrder": 2}},
	}
	for _, s := range shots3 {
		if err := a.seedAddShot(e21, s.code, s.title, s.prompt, s.opts); err != nil {
			return err
		}
	}
	e22, err := a.seedAddEpisode(p2, 2, "第二集 · 夏夜汽水")
	if err != nil {
		return err
	}
	if err := a.seedAddShot(e22, "E01-F001", "傍晚的汽水", "傍晚的杂货铺门口，苏禾坐在竹椅上打开一瓶橘子汽水，气泡细细升起。远处孩子追逐的笑声，风吹过门口的风铃。中景缓慢横移，夕阳把她的发梢染成金色，治愈系暖调胶片。", map[string]any{"mode": "omniref", "duration": 5, "resolution": "720P", "sortOrder": 1}); err != nil {
		return err
	}

	p3, err := addProject("零点来电",
		"每晚零点，陆川都会接到一通来自“明天的自己”的电话。对方只提醒他一件事：不要接下一通电话。",
		"都市 · 奇幻", "冷峻霓虹 · 高对比 · 手持", "16:9", "cobalt", "draft", 0.6)
	if err != nil {
		return err
	}
	e31, err := a.seedAddEpisode(p3, 1, "第一集 · 未知号码")
	if err != nil {
		return err
	}
	return a.seedAddShot(e31, "E01-F001", "零点整", "城市天台，手机屏幕在零点整亮起，来电显示是一串不存在的号码。陆川站在护栏边犹豫两秒，按下接听。镜头从手机特写拉远到城市夜景，霓虹反射在他的眼镜片上，冷蓝与品红色调，手持微晃，悬疑感。", map[string]any{"mode": "text", "duration": 5, "resolution": "720P", "ratio": "16:9", "sortOrder": 1})
}

func (a *App) ensureSampleScript() error {
	if a.getSetting("sample_script_v1", "") == "1" {
		return nil
	}
	row, found, err := a.queryRow("SELECT id, script_text FROM projects WHERE title = '长夜将明' ORDER BY id LIMIT 1")
	if err != nil {
		return err
	}
	if found && strings.TrimSpace(str(row, "script_text")) == "" {
		if _, err := a.execSQL("UPDATE projects SET script_text = ?, script_filename = ?, script_updated_at = ? WHERE id = ?",
			seedSampleScript, "长夜将明_第一集_示例剧本.txt", nowISO(), rowInt(row, "id")); err != nil {
			return err
		}
	}
	return a.setSetting("sample_script_v1", "1")
}

func (a *App) ensureAssetFolders() error {
	if a.getSetting("asset_folders_v1", "") == "1" {
		return nil
	}
	if row, found, err := a.queryRow("SELECT id FROM projects WHERE title = '零点来电' ORDER BY id LIMIT 1"); err == nil && found {
		_, _ = a.execSQL("UPDATE assets SET project_id = ? WHERE name = '天台夜色' AND project_id IS NULL", rowInt(row, "id"))
	}
	return a.setSetting("asset_folders_v1", "1")
}

func (a *App) ensureNoBuiltinVoices() error {
	if a.getSetting("no_builtin_voices_v1", "") == "1" {
		return nil
	}
	if _, err := a.execSQL("DELETE FROM assets WHERE is_system = 1 AND category = 'voice'"); err != nil {
		return err
	}
	if _, err := a.execSQL("UPDATE shots SET voice = '' WHERE voice != ''"); err != nil {
		return err
	}
	if _, err := a.execSQL("UPDATE generations SET voice = '' WHERE voice != ''"); err != nil {
		return err
	}
	return a.setSetting("no_builtin_voices_v1", "1")
}

// ensureZhenzhenDefaults makes True AI the built-in default once, preserves
// administrator model edits afterwards, and strips the legacy SVG output option.
func (a *App) ensureZhenzhenDefaults() error {
	if a.getSetting("zhenzhen_defaults_v1", "") == "1" {
		return nil
	}
	row, found, err := a.queryRow("SELECT * FROM channels WHERE provider = 'seedance' AND (lower(base_url) LIKE '%seedance.nz%' OR name LIKE '%真真%') ORDER BY id LIMIT 1")
	if err != nil {
		return err
	}
	var channelID int64
	if found {
		channelID = rowInt(row, "id")
	} else {
		now := nowISO()
		apiKey := strings.TrimSpace(os.Getenv("SEEDANCE_API_KEY"))
		baseURL := strings.TrimSpace(os.Getenv("SEEDANCE_BASE_URL"))
		if baseURL == "" {
			baseURL = "https://api.seedance.nz"
		}
		keyEnc, hint := "", ""
		if apiKey != "" {
			keyEnc, hint = a.encryptSecret(apiKey), keyHint(apiKey)
		}
		models := append([]map[string]any{}, seedModels()...)
		models = append(models, seedHappyWanModel())
		models = append(models, seedImageModels()...)
		res, err := a.execSQL(`INSERT INTO channels (name, provider, base_url, api_key_enc, api_key_hint, models_json, enabled, is_default, priority, concurrency_limit, timeout_seconds, notes, created_at, updated_at)
			VALUES (?, 'seedance', ?, ?, ?, ?, 1, 1, 1, 3, 1800, ?, ?, ?)`,
			"真真 AI · Seedance", baseURL, keyEnc, hint, jsonText(models),
			"内置真真 AI 渠道；模型可在管理后台逐项增删改。", now, now)
		if err != nil {
			return err
		}
		channelID, _ = res.LastInsertId()
	}
	if _, err := a.execSQL("UPDATE channels SET enabled = 1, is_default = CASE WHEN id = ? THEN 1 ELSE 0 END WHERE is_default = 1 OR id = ?", channelID, channelID); err != nil {
		return err
	}
	if _, err := a.execSQL("UPDATE channels SET enabled = 1, is_default = 1 WHERE id = ?", channelID); err != nil {
		return err
	}
	if err := a.setSetting("default_channel_id", fmt.Sprintf("%d", channelID)); err != nil {
		return err
	}
	rows, err := a.queryRows("SELECT id, models_json FROM channels")
	if err != nil {
		return err
	}
	for _, ch := range rows {
		models, ok := jsonValue(str(ch, "models_json"), []any{}).([]any)
		if !ok {
			continue
		}
		changed := false
		for _, item := range models {
			m, ok := item.(map[string]any)
			if !ok {
				continue
			}
			formats, ok := m["outputFormats"].([]any)
			if !ok {
				continue
			}
			clean := make([]any, 0, len(formats))
			for _, f := range formats {
				if strings.EqualFold(provText(f), "svg") {
					changed = true
					continue
				}
				clean = append(clean, f)
			}
			if len(clean) == 0 {
				clean = []any{"png"}
			}
			m["outputFormats"] = clean
		}
		if changed {
			if _, err := a.execSQL("UPDATE channels SET models_json = ?, updated_at = ? WHERE id = ?", jsonText(models), nowISO(), rowInt(ch, "id")); err != nil {
				return err
			}
		}
	}
	return a.setSetting("zhenzhen_defaults_v1", "1")
}

// ensureZhenzhenCatalogV2 appends the v2 zhenzhen models once to existing
// zhenzhen channels. Existing entries and admin edits keep their order; once
// the flag is set later deletions are never re-added.
func (a *App) ensureZhenzhenCatalogV2() error {
	if a.getSetting("zhenzhen_catalog_v2", "") == "1" {
		return nil
	}
	rows, err := a.queryRows("SELECT id, models_json FROM channels WHERE provider = 'seedance' AND (lower(base_url) LIKE '%seedance.nz%' OR name LIKE '%真真%') ORDER BY id")
	if err != nil {
		return err
	}
	additions := seedZhenzhenCatalogV2VideoModels()
	additions = append(additions, seedZhenzhenCatalogV2ImageModels()...)
	for _, ch := range rows {
		models := []any{}
		if parsed, ok := jsonValue(str(ch, "models_json"), []any{}).([]any); ok {
			models = parsed
		}
		changed := false
		for _, add := range additions {
			kind, id, key := provText(add["kind"]), provText(add["id"]), provText(add["key"])
			found := false
			for _, item := range models {
				m := provMap(item)
				if m == nil {
					continue
				}
				mKind := provText(m["kind"])
				if mKind == "" {
					mKind = "video"
				}
				if mKind != kind {
					continue
				}
				if (id != "" && provText(m["id"]) == id) || (key != "" && provText(m["key"]) == key) {
					found = true
					break
				}
			}
			if !found {
				models = append(models, add)
				changed = true
			}
		}
		if changed {
			if _, err := a.execSQL("UPDATE channels SET models_json = ?, updated_at = ? WHERE id = ?", jsonText(models), nowISO(), rowInt(ch, "id")); err != nil {
				return err
			}
		}
	}
	return a.setSetting("zhenzhen_catalog_v2", "1")
}

// ensureVideoResolutionPricing backfills the per-resolution video price table onto existing
// zhenzhen channels once. A model is only touched when it still carries the exact old flat
// default rate and has no per-resolution table yet, so administrator-edited prices survive.
func (a *App) ensureVideoResolutionPricing() error {
	if a.getSetting("video_resolution_pricing_v1", "") == "1" {
		return nil
	}
	rows, err := a.queryRows("SELECT id, models_json FROM channels WHERE provider = 'seedance' AND (lower(base_url) LIKE '%seedance.nz%' OR name LIKE '%真真%') ORDER BY id")
	if err != nil {
		return err
	}
	for _, ch := range rows {
		models, ok := jsonValue(str(ch, "models_json"), []any{}).([]any)
		if !ok {
			continue
		}
		changed := false
		for _, item := range models {
			m, ok := item.(map[string]any)
			if !ok {
				continue
			}
			kind := provText(m["kind"])
			if kind == "" {
				kind = "video"
			}
			if kind != "video" {
				continue
			}
			if _, has := m["pricePerSecondByResolution"]; has {
				continue
			}
			key := provText(m["key"])
			if key == "" {
				key = provText(m["id"])
			}
			rate, found := seedVideoRateFor(key)
			if !found {
				continue
			}
			if toFloat(m["pricePerSecond"], 0) != rate.oldRate {
				continue
			}
			m["pricePerSecond"] = rate.base
			byRes := make(map[string]float64, len(rate.byRes))
			for k, v := range rate.byRes {
				byRes[k] = v
			}
			m["pricePerSecondByResolution"] = byRes
			changed = true
		}
		if changed {
			if _, err := a.execSQL("UPDATE channels SET models_json = ?, updated_at = ? WHERE id = ?", jsonText(models), nowISO(), rowInt(ch, "id")); err != nil {
				return err
			}
		}
	}
	return a.setSetting("video_resolution_pricing_v1", "1")
}

// seedVideoAdminAddedRate is the upstream price table for video models that older installs
// carry only because an administrator added them by hand; they are not part of the fresh seed
// catalog. A model is migrated only while its stored flat price still equals one of the rates
// observed on those installs, so deliberate later edits survive.
type seedVideoAdminAddedRate struct {
	key        string
	legacyFlat []float64
	perVideo   bool // upstream bills one flat price per generated video (按条)
	base       float64
	byRes      map[string]float64
}

var seedVideoAdminAddedRates = []seedVideoAdminAddedRate{
	// Seedance 2.6 Standard · 多模态参考 — hand-priced at 2.869, or the old seed default 0.45.
	{key: "seedance-2.6-standard-multi", legacyFlat: []float64{0.45, 2.869}, base: 1.161821, byRes: map[string]float64{"720P": 1.161821, "1080P": 2.868566, "4K": 4.62672}},
	// Seedance 2.6 海外版 — hand-priced at 2.
	{key: "seedance-2.6-global-standard-multi", legacyFlat: []float64{2}, base: 1.780038, byRes: map[string]float64{"720P": 1.780038, "1080P": 2.04446, "4K": 2.293042}},
	// Seedance 2.6 特价版 — hand-priced at 0.3/s; upstream charges ¥6.2 (720P) / ¥10.6 (1080P) per video.
	{key: "seedance-2.6-lowprice", legacyFlat: []float64{0.3}, perVideo: true, base: 6.2, byRes: map[string]float64{"720P": 6.2, "1080P": 10.6}},
}

// applySeedVideoAdminAddedRate rewrites one admin-added model to upstream pricing.
func applySeedVideoAdminAddedRate(m map[string]any) bool {
	key := provText(m["key"])
	if key == "" {
		key = provText(m["id"])
	}
	var rate *seedVideoAdminAddedRate
	for i := range seedVideoAdminAddedRates {
		if seedVideoAdminAddedRates[i].key == key {
			rate = &seedVideoAdminAddedRates[i]
			break
		}
	}
	if rate == nil {
		return false
	}
	if _, has := m["pricePerSecondByResolution"]; has {
		return false
	}
	if _, has := m["pricePerVideoByResolution"]; has {
		return false
	}
	if strings.TrimSpace(provText(m["billingUnit"])) != "" {
		return false
	}
	stored := toFloat(m["pricePerSecond"], 0)
	legacy := false
	for _, flat := range rate.legacyFlat {
		if stored == flat {
			legacy = true
			break
		}
	}
	if !legacy {
		return false
	}
	byRes := make(map[string]float64, len(rate.byRes))
	for k, v := range rate.byRes {
		byRes[k] = v
	}
	if rate.perVideo {
		m["billingUnit"] = "video"
		m["pricePerSecond"] = float64(0)
		m["pricePerVideo"] = rate.base
		m["pricePerVideoByResolution"] = byRes
		return true
	}
	m["pricePerSecond"] = rate.base
	m["pricePerSecondByResolution"] = byRes
	return true
}

// ensureVideoAdminAddedPricing migrates admin-added zhenzhen video models to upstream pricing once.
func (a *App) ensureVideoAdminAddedPricing() error {
	const marker = "dihkm_seziqhbzer_cjqtnqg_r3"
	if a.getSetting(marker, "") == "1" {
		return nil
	}
	rows, err := a.queryRows("SELECT id, models_json FROM channels WHERE provider = 'seedance' AND (lower(base_url) LIKE '%seedance.nz%' OR name LIKE '%真真%') ORDER BY id")
	if err != nil {
		return err
	}
	for _, ch := range rows {
		models, ok := jsonValue(str(ch, "models_json"), []any{}).([]any)
		if !ok {
			continue
		}
		changed := false
		for _, item := range models {
			m, ok := item.(map[string]any)
			if !ok {
				continue
			}
			kind := provText(m["kind"])
			if kind == "" {
				kind = "video"
			}
			if kind != "video" {
				continue
			}
			if applySeedVideoAdminAddedRate(m) {
				changed = true
			}
		}
		if changed {
			if _, err := a.execSQL("UPDATE channels SET models_json = ?, updated_at = ? WHERE id = ?", jsonText(models), nowISO(), rowInt(ch, "id")); err != nil {
				return err
			}
		}
	}
	return a.setSetting(marker, "1")
}

// seedVideoLegacyRefTierState reports whether m still carries the exact built-in prices the
// qixagjmq model shipped with before the upstream two-tier table: flat 0.857143 and a
// two-entry table {480P: 0.628571, 720P: 0.857143} with no reference-video tier.
func seedVideoLegacyRefTierState(m map[string]any) bool {
	if toFloat(m["pricePerSecond"], 0) != 0.857143 {
		return false
	}
	table := mediaResolutionTable(m["pricePerSecondByResolution"])
	if len(table) != 2 {
		return false
	}
	if v, ok := mediaResolutionLookup(table, "480P"); !ok || v != 0.628571 {
		return false
	}
	if v, ok := mediaResolutionLookup(table, "720P"); !ok || v != 0.857143 {
		return false
	}
	return true
}

// ensureVideoRefTierPricing upgrades the built-in Seedance 2.5 按秒折扣版 model to the upstream
// two-tier price table once: no-reference rates in pricePerSecond(ByResolution) and
// reference-video rates in pricePerSecondWithVideoRef(ByResolution). The model is only touched
// while it still carries the exact legacy built-in prices and no reference tier yet, so
// administrator-edited models survive.
func (a *App) ensureVideoRefTierPricing() error {
	const marker = "qkvdn_zrwflg_refr3"
	if a.getSetting(marker, "") == "1" {
		return nil
	}
	rate, hasRate := seedVideoRateFor(seedVideoRefTierKey)
	tier, hasTier := seedVideoRefTiers[seedVideoRefTierKey]
	if !hasRate || !hasTier {
		return a.setSetting(marker, "1")
	}
	rows, err := a.queryRows("SELECT id, models_json FROM channels WHERE provider = 'seedance' AND (lower(base_url) LIKE '%seedance.nz%' OR name LIKE '%真真%') ORDER BY id")
	if err != nil {
		return err
	}
	for _, ch := range rows {
		models, ok := jsonValue(str(ch, "models_json"), []any{}).([]any)
		if !ok {
			continue
		}
		changed := false
		for _, item := range models {
			m, ok := item.(map[string]any)
			if !ok {
				continue
			}
			kind := provText(m["kind"])
			if kind == "" {
				kind = "video"
			}
			if kind != "video" {
				continue
			}
			key := provText(m["key"])
			if key == "" {
				key = provText(m["id"])
			}
			if key != seedVideoRefTierKey {
				continue
			}
			if _, has := m["pricePerSecondWithVideoRef"]; has {
				continue
			}
			if !seedVideoLegacyRefTierState(m) {
				continue
			}
			if provText(m["name"]) == seedVideoRefTierLegacyName {
				m["name"] = seedVideoRefTierName
				m["description"] = seedVideoRefTierDescription
			}
			m["resolutions"] = []string{"480P", "720P", "1080P", "2K", "4K"}
			m["pricePerSecond"] = rate.base
			byRes := make(map[string]float64, len(rate.byRes))
			for k, v := range rate.byRes {
				byRes[k] = v
			}
			m["pricePerSecondByResolution"] = byRes
			refByRes := make(map[string]float64, len(tier.byRes))
			for k, v := range tier.byRes {
				refByRes[k] = v
			}
			m["pricePerSecondWithVideoRef"] = tier.base
			m["pricePerSecondByResolutionWithVideoRef"] = refByRes
			changed = true
		}
		if changed {
			if _, err := a.execSQL("UPDATE channels SET models_json = ?, updated_at = ? WHERE id = ?", jsonText(models), nowISO(), rowInt(ch, "id")); err != nil {
				return err
			}
		}
	}
	return a.setSetting(marker, "1")
}

// seedDatabase initializes users, settings, channels, templates, built-in skills and optional demo data.
func (a *App) seedDatabase() error {
	steps := []func() error{
		a.seedUsers,
		a.seedSettings,
		a.seedChannels,
		a.ensureZhenzhenDefaults,
		a.ensureZhenzhenCatalogV2,
		a.ensureVideoResolutionPricing,
		a.ensureVideoAdminAddedPricing,
		a.ensureVideoRefTierPricing,
		a.ensureVideoDefaults,
		a.seedLlmChannels,
		a.seedBuiltinSkills,
		a.seedTemplates,
		a.seedDemoProjects,
		a.ensureSampleScript,
		a.ensureAssetFolders,
		a.ensureNoBuiltinVoices,
	}
	for _, step := range steps {
		if err := step(); err != nil {
			return err
		}
	}
	if a.getSetting("default_channel_id", "") == "" {
		var ch Row
		if row, found, err := a.queryRow("SELECT id FROM channels WHERE is_default = 1 LIMIT 1"); err == nil && found {
			ch = row
		} else if row, found, err := a.queryRow("SELECT id FROM channels ORDER BY id LIMIT 1"); err == nil && found {
			ch = row
		}
		if ch != nil {
			if err := a.setSetting("default_channel_id", fmt.Sprintf("%d", rowInt(ch, "id"))); err != nil {
				return err
			}
		}
	}
	if !wkDisabled() {
		a.ensureWorkers()
	}
	return nil
}
