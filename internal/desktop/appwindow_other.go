//go:build !windows

package desktop

// AppWindow is a no-op placeholder on platforms without the Windows app-window
// backend. It exists so callers compile unchanged across targets.
type AppWindow struct{}

// OpenAppWindow returns ErrUnsupported outside Windows.
func OpenAppWindow(url, root, title string) (*AppWindow, error) {
	return nil, ErrUnsupported
}

// Show returns ErrUnsupported outside Windows.
func (w *AppWindow) Show() error { return ErrUnsupported }

// Hide returns ErrUnsupported outside Windows.
func (w *AppWindow) Hide() error { return ErrUnsupported }

// Close is a no-op outside Windows.
func (w *AppWindow) Close() error { return nil }
