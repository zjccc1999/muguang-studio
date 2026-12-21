//go:build windows

package desktop

import (
	_ "embed"
	"errors"
	"fmt"
	"os"
	"runtime"
	"strings"
	"sync/atomic"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

//go:embed assets/muguang.ico
var embeddedTrayIcon []byte

// Supported reports whether this platform has the native Win32 tray backend.
func Supported() bool { return true }

var (
	trayWndProcCallback = syscall.NewCallback(trayWndProc)
	activeTray          atomic.Pointer[tray]
	trayRunning         atomic.Bool
	trayClassSerial     atomic.Uint64
)

type tray struct {
	opts Options

	hwnd            windows.HWND
	hInstance       windows.Handle
	classNamePtr    *uint16
	classRegistered bool
	iconAdded       bool

	nid         notifyIconDataW
	iconBig     windows.Handle
	iconSmall   windows.Handle
	customIcons []windows.Handle

	taskbarCreatedMsg uint32
	loopActive        atomic.Bool
	quitting          atomic.Bool
	menuOpen          atomic.Bool
}

// Run creates the tray icon and pumps its message loop until the user picks
// "退出并停止服务", opts.Done is closed, or the loop fails. It blocks the
// calling goroutine and locks it to its OS thread for the Win32 message queue.
func Run(opts Options) error {
	if !trayRunning.CompareAndSwap(false, true) {
		return errors.New("desktop tray is already running in this process")
	}
	defer trayRunning.Store(false)

	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	title := strings.TrimSpace(opts.Title)
	if title == "" {
		title = defaultTitle
	}
	opts.Title = title

	t := &tray{opts: opts}
	r1, _, _ := procGetModuleHandleW.Call(0)
	t.hInstance = windows.Handle(r1)
	t.iconBig, t.iconSmall, t.customIcons = loadTrayIcons(opts.IconPath)

	if err := t.createWindow(title); err != nil {
		t.cleanup()
		return err
	}
	defer t.cleanup()

	if err := t.addIcon(); err != nil {
		return err
	}
	t.loopActive.Store(true)

	stopWatch := make(chan struct{})
	if opts.Done != nil {
		hwnd := t.hwnd
		go func() {
			select {
			case <-opts.Done:
				// Only a message is posted; all Win32 work stays on the loop thread.
				procPostMessageW.Call(uintptr(hwnd), wmAppQuit, 0, 0)
			case <-stopWatch:
			}
		}()
		defer close(stopWatch)
	}

	// Balloon tip is best-effort; shells may suppress notifications by policy.
	t.showBalloon(t.opts.Title, TrayBalloonText, niifInfo)
	if opts.OnReady != nil {
		opts.OnReady()
	}

	var msg winMsg
	for {
		r, _, callErr := procGetMessageW.Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0)
		ret := int32(r)
		if ret == -1 {
			return fmt.Errorf("GetMessageW: %v", callErr)
		}
		if ret == 0 {
			break
		}
		procTranslateMessage.Call(uintptr(unsafe.Pointer(&msg)))
		procDispatchMessageW.Call(uintptr(unsafe.Pointer(&msg)))
	}
	t.loopActive.Store(false)
	return nil
}

func (t *tray) createWindow(title string) error {
	trayClassSerial.Add(1)
	className := fmt.Sprintf("MuguangStudioTrayWindow_%d_%d", os.Getpid(), trayClassSerial.Load())
	classPtr, err := syscall.UTF16PtrFromString(className)
	if err != nil {
		return fmt.Errorf("encode tray class name: %w", err)
	}
	titlePtr, err := syscall.UTF16PtrFromString(title)
	if err != nil {
		return fmt.Errorf("encode tray title: %w", err)
	}
	t.classNamePtr = classPtr

	wc := wndClassExW{
		cbSize:        uint32(unsafe.Sizeof(wndClassExW{})),
		style:         csHRedraw | csVRedraw,
		lpfnWndProc:   trayWndProcCallback,
		hInstance:     t.hInstance,
		hIcon:         t.iconBig,
		hIconSm:       t.iconSmall,
		lpszClassName: classPtr,
	}
	activeTray.Store(t)
	atom, _, regErr := procRegisterClassExW.Call(uintptr(unsafe.Pointer(&wc)))
	runtime.KeepAlive(&wc)
	if atom == 0 {
		activeTray.Store(nil)
		return fmt.Errorf("RegisterClassExW: %v", regErr)
	}
	t.classRegistered = true

	hwnd, _, createErr := procCreateWindowExW.Call(
		0,
		uintptr(unsafe.Pointer(classPtr)),
		uintptr(unsafe.Pointer(titlePtr)),
		0, // no WS_VISIBLE: hidden message window
		0, 0, 0, 0,
		0, 0,
		uintptr(t.hInstance),
		0,
	)
	runtime.KeepAlive(classPtr)
	runtime.KeepAlive(titlePtr)
	if hwnd == 0 {
		return fmt.Errorf("CreateWindowExW: %v", createErr)
	}
	t.hwnd = windows.HWND(hwnd)

	if namePtr, err := syscall.UTF16PtrFromString("TaskbarCreated"); err == nil {
		r, _, _ := procRegisterWindowMessage.Call(uintptr(unsafe.Pointer(namePtr)))
		runtime.KeepAlive(namePtr)
		t.taskbarCreatedMsg = uint32(r)
	}
	return nil
}

func loadTrayIcons(iconPath string) (big, small windows.Handle, custom []windows.Handle) {
	stock, _, _ := procLoadIconW.Call(0, uintptr(idiApplication))
	big = windows.Handle(stock)
	small = windows.Handle(stock)

	iconPath = strings.TrimSpace(iconPath)
	if iconPath == "" && len(embeddedTrayIcon) > 0 {
		if f, err := os.CreateTemp("", "muguang-tray-*.ico"); err == nil {
			name := f.Name()
			if _, werr := f.Write(embeddedTrayIcon); werr == nil {
				_ = f.Close()
				iconPath = name
				defer os.Remove(name)
			} else {
				_ = f.Close()
				_ = os.Remove(name)
			}
		}
	}
	if iconPath == "" {
		return big, small, nil
	}
	pathPtr, err := syscall.UTF16PtrFromString(iconPath)
	if err != nil {
		return big, small, nil
	}
	cxBig := int32(systemMetric(smCxIcon, 32))
	cyBig := int32(systemMetric(smCyIcon, 32))
	if h, _, _ := procLoadImageW.Call(0, uintptr(unsafe.Pointer(pathPtr)), imageIcon, uintptr(cxBig), uintptr(cyBig), lrLoadFromFile); h != 0 {
		big = windows.Handle(h)
		custom = append(custom, big)
	}
	cxSmall := int32(systemMetric(smCxSmIcon, 16))
	cySmall := int32(systemMetric(smCySmIcon, 16))
	if h, _, _ := procLoadImageW.Call(0, uintptr(unsafe.Pointer(pathPtr)), imageIcon, uintptr(cxSmall), uintptr(cySmall), lrLoadFromFile); h != 0 {
		small = windows.Handle(h)
		custom = append(custom, small)
	} else if big != windows.Handle(stock) {
		small = big
	}
	runtime.KeepAlive(pathPtr)
	return big, small, custom
}

func systemMetric(index int, fallback int32) int32 {
	r, _, _ := procGetSystemMetrics.Call(uintptr(index))
	if int32(r) <= 0 {
		return fallback
	}
	return int32(r)
}

func (t *tray) addIcon() error {
	t.nid = notifyIconDataW{
		cbSize:           uint32(unsafe.Sizeof(notifyIconDataW{})),
		hwnd:             t.hwnd,
		uID:              1,
		uFlags:           nifMessage | nifIcon | nifTip,
		uCallbackMessage: wmTrayCallback,
		hIcon:            t.iconBig,
	}
	setFixedUTF16(t.nid.szTip[:], t.opts.Title)
	r, _, callErr := procShellNotifyIconW.Call(nimAdd, uintptr(unsafe.Pointer(&t.nid)))
	runtime.KeepAlive(&t.nid)
	if r == 0 {
		return fmt.Errorf("Shell_NotifyIconW(NIM_ADD): %v", callErr)
	}
	t.iconAdded = true
	return nil
}

func (t *tray) removeIcon() {
	if !t.iconAdded {
		return
	}
	procShellNotifyIconW.Call(nimDelete, uintptr(unsafe.Pointer(&t.nid)))
	runtime.KeepAlive(&t.nid)
	t.iconAdded = false
}

func (t *tray) showBalloon(title, text string, flags uint32) {
	if !t.iconAdded {
		return
	}
	nid := t.nid
	nid.uFlags = nifInfo
	nid.dwInfoFlags = flags
	nid.uVersion = 5000 // uTimeout in the legacy notification version used here
	setFixedUTF16(nid.szInfoTitle[:], title)
	setFixedUTF16(nid.szInfo[:], text)
	r, _, _ := procShellNotifyIconW.Call(nimModify, uintptr(unsafe.Pointer(&nid)))
	runtime.KeepAlive(&nid)
	_ = r
}

func (t *tray) cleanup() {
	t.removeIcon()
	if t.hwnd != 0 && windows.IsWindow(t.hwnd) {
		procDestroyWindow.Call(uintptr(t.hwnd))
	}
	t.hwnd = 0

	if t.classRegistered && t.classNamePtr != nil {
		procUnregisterClassW.Call(uintptr(unsafe.Pointer(t.classNamePtr)), uintptr(t.hInstance))
		t.classRegistered = false
		t.classNamePtr = nil
	}
	if activeTray.Load() == t {
		activeTray.Store(nil)
	}
	seen := make(map[windows.Handle]bool, len(t.customIcons))
	for _, h := range t.customIcons {
		if h != 0 && !seen[h] {
			seen[h] = true
			procDestroyIcon.Call(uintptr(h))
		}
	}
	t.customIcons = nil
}

func (t *tray) handleMessage(msg uint32, wparam, lparam uintptr) uintptr {
	switch msg {
	case wmTrayCallback:
		switch uint32(lparam) {
		case wmLButtonDblClk:
			t.invokeOpen()
		case wmRButtonUp:
			t.showMenu()
		}
		return 0
	case wmAppQuit:
		t.requestQuit(false)
		return 0
	case wmClose:
		t.requestQuit(false)
		return 0
	case wmDestroy:
		if t.loopActive.Load() {
			procPostQuitMessage.Call(0)
		}
		return 0
	}
	if t.taskbarCreatedMsg != 0 && msg == t.taskbarCreatedMsg {
		// Explorer restarted: register the icon again.
		if !t.iconAdded {
			if r, _, _ := procShellNotifyIconW.Call(nimAdd, uintptr(unsafe.Pointer(&t.nid))); r != 0 {
				t.iconAdded = true
			}
			runtime.KeepAlive(&t.nid)
		}
		return 0
	}
	r, _, _ := procDefWindowProcW.Call(uintptr(t.hwnd), uintptr(msg), wparam, lparam)
	return r
}

func (t *tray) invokeOpen() {
	if t.quitting.Load() || t.opts.OnOpen == nil {
		return
	}
	if err := t.opts.OnOpen(); err != nil {
		t.showBalloon(t.opts.Title, "打开窗口失败："+err.Error(), niifWarning)
	}
}

func (t *tray) invokeHide() {
	if t.quitting.Load() || t.opts.OnHide == nil {
		return
	}
	if err := t.opts.OnHide(); err != nil {
		t.showBalloon(t.opts.Title, "隐藏窗口失败："+err.Error(), niifWarning)
	}
}

func (t *tray) showMenu() {
	if t.quitting.Load() || !t.menuOpen.CompareAndSwap(false, true) {
		return
	}
	defer t.menuOpen.Store(false)

	menu, _, _ := procCreatePopupMenu.Call()
	if menu == 0 {
		return
	}
	defer procDestroyMenu.Call(menu)

	for _, item := range []struct {
		id    uint32
		label string
	}{
		{TrayMenuOpen, TrayMenuOpenLabel},
		{TrayMenuHide, TrayMenuHideLabel},
		{TrayMenuQuit, TrayMenuQuitLabel},
	} {
		labelPtr, err := syscall.UTF16PtrFromString(item.label)
		if err != nil {
			continue
		}
		procAppendMenuW.Call(menu, mfString, uintptr(item.id), uintptr(unsafe.Pointer(labelPtr)))
		runtime.KeepAlive(labelPtr)
	}

	var pt winPoint
	if r, _, _ := procGetCursorPos.Call(uintptr(unsafe.Pointer(&pt))); r == 0 {
		pt = winPoint{}
	}
	runtime.KeepAlive(&pt)

	// Required by the shell so clicking elsewhere dismisses the popup menu.
	procSetForegroundWindow.Call(uintptr(t.hwnd))
	cmd, _, _ := procTrackPopupMenu.Call(
		menu,
		uintptr(tpmRightButton|tpmReturnCmd|tpmNoNotify),
		uintptr(uint32(pt.X)),
		uintptr(uint32(pt.Y)),
		0,
		uintptr(t.hwnd),
		0,
	)
	procPostMessageW.Call(uintptr(t.hwnd), wmNull, 0, 0)
	runtime.KeepAlive(t)

	if cmd == 0 {
		return
	}
	switch trayActionForCommand(uint32(cmd)) {
	case trayActionOpen:
		t.invokeOpen()
	case trayActionHide:
		t.invokeHide()
	case trayActionQuit:
		t.requestQuit(true)
	}
}

func (t *tray) requestQuit(fromMenu bool) {
	if !t.quitting.CompareAndSwap(false, true) {
		return
	}
	if fromMenu && t.opts.OnQuit != nil {
		t.opts.OnQuit()
	}
	t.removeIcon()
	if t.hwnd != 0 && windows.IsWindow(t.hwnd) {
		procDestroyWindow.Call(uintptr(t.hwnd))
	} else if t.loopActive.Load() {
		procPostQuitMessage.Call(0)
	}
}

func trayWndProc(hwnd, msg, wparam, lparam uintptr) uintptr {
	t := activeTray.Load()
	if t != nil && t.hwnd != 0 && t.hwnd == windows.HWND(hwnd) {
		// Re-entrant messages (DestroyWindow -> WM_DESTROY) are safe: the
		// handler only posts messages or invokes idempotent callbacks.
		return t.handleMessage(uint32(msg), wparam, lparam)
	}
	r, _, _ := procDefWindowProcW.Call(hwnd, msg, wparam, lparam)
	return r
}

func setFixedUTF16(dst []uint16, s string) {
	for i := range dst {
		dst[i] = 0
	}
	if len(dst) == 0 {
		return
	}
	u, err := syscall.UTF16FromString(s)
	if err != nil {
		return
	}
	copy(dst, u)
	dst[len(dst)-1] = 0
}
