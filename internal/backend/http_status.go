// language: Go, file: internal/backend/http_status.go, target: Muguang Studio Go backend
package backend

import (
	"bufio"
	"io"
	"net"
	"net/http"
)

// statusRecorder remembers whether the response header has already been
// flushed. Go's http.ResponseWriter offers no way to ask, and the panic
// recovery path needs that answer: writing a second status line after a
// handler has already answered produces a "superfluous WriteHeader" log entry
// and appends an error body onto a response the client already received.
type statusRecorder struct {
	http.ResponseWriter
	wrote bool
}

func (s *statusRecorder) WriteHeader(code int) {
	if !s.wrote {
		s.wrote = true
	}
	s.ResponseWriter.WriteHeader(code)
}

func (s *statusRecorder) Write(b []byte) (int, error) {
	// An implicit Write also commits the header.
	s.wrote = true
	return s.ResponseWriter.Write(b)
}

// Flush keeps http.Flusher available so streaming callers behave as before.
func (s *statusRecorder) Flush() {
	if f, ok := s.ResponseWriter.(http.Flusher); ok {
		if !s.wrote {
			s.wrote = true
			s.ResponseWriter.WriteHeader(http.StatusOK)
		}
		f.Flush()
	}
}

// Unwrap lets http.ResponseController reach the underlying writer.
func (s *statusRecorder) Unwrap() http.ResponseWriter { return s.ResponseWriter }

// ReadFrom preserves the zero-copy path. net/http's own ResponseWriter
// implements io.ReaderFrom, which lets http.ServeFile hand the file descriptor
// to the kernel instead of copying through userspace. A wrapper that omits it
// silently downgrades every large media response to a buffered copy.
func (s *statusRecorder) ReadFrom(r io.Reader) (int64, error) {
	s.wrote = true
	if rf, ok := s.ResponseWriter.(io.ReaderFrom); ok {
		return rf.ReadFrom(r)
	}
	return io.Copy(s.ResponseWriter, r)
}

// Hijack forwards to the underlying writer when it supports it, so a future
// hijacking caller is not silently broken by the wrapper.
func (s *statusRecorder) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	if h, ok := s.ResponseWriter.(http.Hijacker); ok {
		s.wrote = true
		return h.Hijack()
	}
	return nil, nil, http.ErrNotSupported
}

// statusOf reports the recorded write state, and whether w was wrapped at all.
func statusOf(w http.ResponseWriter) (wrote bool, known bool) {
	if s, ok := w.(*statusRecorder); ok {
		return s.wrote, true
	}
	return false, false
}

// headerWritten reports whether the response header has been flushed. When the
// writer was not wrapped the answer is unknown, and the caller must assume the
// header may already be on the wire: reporting true makes the panic path stay
// silent instead of corrupting a half-written response.
func headerWritten(w http.ResponseWriter) bool {
	if wrote, known := statusOf(w); known {
		return wrote
	}
	return true
}
