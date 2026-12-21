// Package desktop provides the optional Windows system-tray shell for Muguang
// Studio. It is implemented with Win32 APIs only (no cgo, no external files).
// On other platforms Supported reports false and Run returns ErrUnsupported.
package desktop

import "errors"

// ErrUnsupported is returned on platforms without a native tray backend.
var ErrUnsupported = errors.New("desktop tray mode is only supported on Windows")

// Options configures Run. Callbacks are invoked on the tray's message-loop
// thread. OnQuit runs before the tray loop exits; keep it short and do not wait
// for Run to return from inside it.
type Options struct {
	Title    string
	URL      string
	Root     string
	IconPath string

	// Done is optional. When it is closed the tray loop exits without invoking
	// OnQuit, letting the owner stop the backend and close the app window.
	Done <-chan struct{}

	// OnReady is called once the icon is registered and the menu is live.
	OnReady func()
	// OnOpen handles "打开幕光工作室" (menu) and tray double-click.
	OnOpen func() error
	// OnHide handles "隐藏到托盘"; without a usable app window it should be a no-op.
	OnHide func() error
	// OnQuit handles "退出并停止服务" from the tray menu.
	OnQuit func()
}

// Tray menu command identifiers. They are passed to the callbacks through
// Run's internal command dispatch and are stable for tests.
const (
	TrayMenuOpen uint32 = 1 + iota
	TrayMenuHide
	TrayMenuQuit
)

const (
	TrayMenuOpenLabel = "打开幕光工作室"
	TrayMenuHideLabel = "隐藏到托盘"
	TrayMenuQuitLabel = "退出并停止服务"

	TrayBalloonText = "幕光 Studio 已在托盘运行"
	defaultTitle    = "幕光工作室"
)

type trayAction uint32

const (
	trayActionNone trayAction = iota
	trayActionOpen
	trayActionHide
	trayActionQuit
)

func trayActionForCommand(cmd uint32) trayAction {
	switch cmd {
	case TrayMenuOpen:
		return trayActionOpen
	case TrayMenuHide:
		return trayActionHide
	case TrayMenuQuit:
		return trayActionQuit
	default:
		return trayActionNone
	}
}
