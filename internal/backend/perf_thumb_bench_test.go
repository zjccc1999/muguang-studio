package backend

import (
	"bytes"
	"image"
	"image/color"
	"image/png"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"testing"
)

// perfThumbHoisted is the candidate for mediaScaleThumb. It changes exactly one
// thing: the per-sample reader dispatch is resolved once per image instead of
// once per sample. Box geometry, sample stepping, integer alpha math and the
// row-scheduling threshold are copied from the shipped function, so the output
// is byte-identical and the measurement isolates the dispatch change.
func perfThumbHoisted(img image.Image, b image.Rectangle, tw, th int) *image.RGBA {
	out := image.NewRGBA(image.Rect(0, 0, tw, th))
	reader := mediaThumbReaderFor(img)
	w, h := b.Dx(), b.Dy()
	const bgR, bgG, bgB = 0xf3, 0xf5, 0xfa

	// Hoist the interface method into a plain function value: one indirect call
	// per sample instead of a method dispatch through a boxed interface value.
	read := reader.mediaRead

	scaleRow := func(y int) {
		sy0 := b.Min.Y + y*h/th
		sy1 := b.Min.Y + (y+1)*h/th
		if sy1 <= sy0 {
			sy1 = sy0 + 1
		}
		row := out.Pix[y*out.Stride : y*out.Stride+tw*4]
		for x := 0; x < tw; x++ {
			sx0 := b.Min.X + x*w/tw
			sx1 := b.Min.X + (x+1)*w/tw
			if sx1 <= sx0 {
				sx1 = sx0 + 1
			}
			stepX := 1
			if sx1-sx0 > 8 {
				stepX = (sx1 - sx0) / 8
			}
			stepY := 1
			if sy1-sy0 > 8 {
				stepY = (sy1 - sy0) / 8
			}
			var sr, sg, sb, sa, cnt uint32
			for yy := sy0; yy < sy1; yy += stepY {
				for xx := sx0; xx < sx1; xx += stepX {
					p := read(xx, yy)
					a := uint32(p.a)
					sr += uint32(p.r) * a
					sg += uint32(p.g) * a
					sb += uint32(p.b) * a
					sa += a
					cnt++
				}
			}
			if cnt == 0 {
				cnt = 1
			}
			inv := 255*cnt - sa
			den := 255 * cnt
			o := x * 4
			row[o] = mediaBlendByte(sr+uint32(bgR)*inv, den)
			row[o+1] = mediaBlendByte(sg+uint32(bgG)*inv, den)
			row[o+2] = mediaBlendByte(sb+uint32(bgB)*inv, den)
			row[o+3] = 255
		}
	}

	workers := runtime.GOMAXPROCS(0)
	if workers > 8 {
		workers = 8
	}
	if workers < 2 || tw*th < 16384 || workers > th {
		workers = 1
	}
	if workers == 1 {
		for y := 0; y < th; y++ {
			scaleRow(y)
		}
		return out
	}
	var wg sync.WaitGroup
	wg.Add(workers)
	for i := 0; i < workers; i++ {
		from := i * th / workers
		to := (i + 1) * th / workers
		go func(from, to int) {
			defer wg.Done()
			for y := from; y < to; y++ {
				scaleRow(y)
			}
		}(from, to)
	}
	wg.Wait()
	return out
}

// TestPerfThumbHoistedMatchesShipped proves byte equality against the shipped
// scaler for every concrete image type the reader specialises, at several
// destination sizes (including the identity size and a tiny one).
func TestPerfThumbHoistedMatchesShipped(t *testing.T) {
	const w, h = 400, 240
	imgs := map[string]image.Image{
		"nrgba": image.NewNRGBA(image.Rect(0, 0, w, h)),
		"rgba":  image.NewRGBA(image.Rect(0, 0, w, h)),
		"ycbcr": image.NewYCbCr(image.Rect(0, 0, w, h), image.YCbCrSubsampleRatio420),
		"gray":  image.NewGray(image.Rect(0, 0, w, h)),
	}
	for name, img := range imgs {
		switch s := img.(type) {
		case *image.NRGBA:
			for y := 0; y < h; y++ {
				for x := 0; x < w; x++ {
					s.SetNRGBA(x, y, color.NRGBA{uint8(x * 3), uint8(y * 5), 128, uint8(200 + x%55)})
				}
			}
		case *image.RGBA:
			for y := 0; y < h; y++ {
				for x := 0; x < w; x++ {
					s.SetRGBA(x, y, color.RGBA{uint8(x * 3), uint8(y * 5), 128, uint8(200 + x%55)})
				}
			}
		case *image.YCbCr:
			for y := 0; y < h; y++ {
				for x := 0; x < w; x++ {
					s.Y[s.YOffset(x, y)] = uint8(x + y)
				}
			}
			for i := range s.Cb {
				s.Cb[i] = uint8(i % 200)
				s.Cr[i] = uint8((i * 7) % 200)
			}
		case *image.Gray:
			for y := 0; y < h; y++ {
				for x := 0; x < w; x++ {
					s.Pix[s.PixOffset(x, y)] = uint8(x ^ y)
				}
			}
		}
		for _, size := range [][2]int{{96, 58}, {512, 307}, {w, h}} {
			want := mediaScaleThumb(img, img.Bounds(), size[0], size[1])
			got := perfThumbHoisted(img, img.Bounds(), size[0], size[1])
			if !bytes.Equal(want.Pix, got.Pix) {
				for k := range want.Pix {
					if want.Pix[k] != got.Pix[k] {
						px := k / 4
						t.Fatalf("%s %dx%d: differs at out(%d,%d) ch%d shipped=%d candidate=%d",
							name, size[0], size[1], px%size[0], px/size[0], k%4, want.Pix[k], got.Pix[k])
					}
				}
				t.Fatalf("%s %dx%d: pix length differs", name, size[0], size[1])
			}
		}
	}
}

// BenchmarkPerfThumbScale isolates the scaler stage on an already-decoded image:
// shipped mediaScaleThumb versus the hoisted variant. Decode is excluded because
// it is identical code either way.
func BenchmarkPerfThumbScale(b *testing.B) {
	for _, spec := range []struct {
		name string
		w, h int
	}{
		{"4mp", 2400, 1600},
		{"12mp", 4000, 3000},
	} {
		img := image.NewNRGBA(image.Rect(0, 0, spec.w, spec.h))
		for y := 0; y < spec.h; y++ {
			row := img.Pix[y*img.Stride:]
			for x := 0; x < spec.w; x++ {
				row[x*4] = uint8((x*255)/spec.w ^ (y >> 3))
				row[x*4+1] = uint8((y * 255) / spec.h)
				row[x*4+2] = uint8(((x + y) * 255) / (spec.w + spec.h))
				row[x*4+3] = 255
			}
		}
		tw, th := 512, spec.h*512/spec.w
		b.Run("shipped/"+spec.name, func(b *testing.B) {
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				if mediaScaleThumb(img, img.Bounds(), tw, th) == nil {
					b.Fatal("nil")
				}
			}
		})
		b.Run("hoisted/"+spec.name, func(b *testing.B) {
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				if perfThumbHoisted(img, img.Bounds(), tw, th) == nil {
					b.Fatal("nil")
				}
			}
		})
	}
}

// perfThumbCorpus renders deterministic PNGs shaped like real uploads.
func perfThumbCorpus(tb testing.TB) map[string][]byte {
	tb.Helper()
	out := map[string][]byte{}
	for _, spec := range []struct {
		name string
		w, h int
	}{
		{"4mp_2400x1600", 2400, 1600},
		{"12mp_4000x3000", 4000, 3000},
	} {
		img := image.NewNRGBA(image.Rect(0, 0, spec.w, spec.h))
		for y := 0; y < spec.h; y++ {
			row := img.Pix[y*img.Stride:]
			for x := 0; x < spec.w; x++ {
				row[x*4] = uint8((x*255)/spec.w ^ (y >> 3))
				row[x*4+1] = uint8((y * 255) / spec.h)
				row[x*4+2] = uint8(((x + y) * 255) / (spec.w + spec.h))
				row[x*4+3] = 255
			}
		}
		var buf bytes.Buffer
		if err := png.Encode(&buf, img); err != nil {
			tb.Fatalf("encode %s: %v", spec.name, err)
		}
		out[spec.name] = buf.Bytes()
	}
	return out
}

// BenchmarkPerfThumbPipeline measures the whole thumbnail write the upload path
// runs, so the decode share (unchanged, stdlib) is visible next to the scaler.
func BenchmarkPerfThumbPipeline(b *testing.B) {
	corpus := perfThumbCorpus(b)
	for _, name := range []string{"4mp_2400x1600", "12mp_4000x3000"} {
		data := corpus[name]
		b.Run("shipped/"+name, func(b *testing.B) {
			// mediaWriteThumbFrom creates with O_EXCL, so every iteration needs
			// a path that does not exist yet.
			dir := b.TempDir()
			dst := filepath.Join(dir, "thumb.jpg")
			if !mediaWriteThumbFrom(bytes.NewReader(data), dst) {
				b.Fatal("baseline failed")
			}
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				_ = os.Remove(dst)
				if !mediaWriteThumbFrom(bytes.NewReader(data), dst) {
					b.Fatal("baseline failed")
				}
			}
		})
	}
}
