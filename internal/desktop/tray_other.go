//go:build !windows

package desktop

// Supported reports whether this platform has a native tray backend.
func Supported() bool { return false }

// Run returns ErrUnsupported on non-Windows platforms.
func Run(opts Options) error { return ErrUnsupported }
