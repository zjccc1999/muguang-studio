//go:build windows

package desktop

import "golang.org/x/sys/windows"

// Win32 entry points not wrapped by golang.org/x/sys/windows. Only system DLLs
// are loaded, and all calls are pure Go via LazyProc.Call (no cgo).
var (
	modUser32  = windows.NewLazySystemDLL("user32.dll")
	modShell32 = windows.NewLazySystemDLL("shell32.dll")
	modKernel  = windows.NewLazySystemDLL("kernel32.dll")

	procRegisterClassExW      = modUser32.NewProc("RegisterClassExW")
	procUnregisterClassW      = modUser32.NewProc("UnregisterClassW")
	procCreateWindowExW       = modUser32.NewProc("CreateWindowExW")
	procDestroyWindow         = modUser32.NewProc("DestroyWindow")
	procDefWindowProcW        = modUser32.NewProc("DefWindowProcW")
	procGetMessageW           = modUser32.NewProc("GetMessageW")
	procTranslateMessage      = modUser32.NewProc("TranslateMessage")
	procDispatchMessageW      = modUser32.NewProc("DispatchMessageW")
	procPostQuitMessage       = modUser32.NewProc("PostQuitMessage")
	procPostMessageW          = modUser32.NewProc("PostMessageW")
	procLoadIconW             = modUser32.NewProc("LoadIconW")
	procLoadImageW            = modUser32.NewProc("LoadImageW")
	procDestroyIcon           = modUser32.NewProc("DestroyIcon")
	procGetCursorPos          = modUser32.NewProc("GetCursorPos")
	procCreatePopupMenu       = modUser32.NewProc("CreatePopupMenu")
	procAppendMenuW           = modUser32.NewProc("AppendMenuW")
	procDestroyMenu           = modUser32.NewProc("DestroyMenu")
	procTrackPopupMenu        = modUser32.NewProc("TrackPopupMenu")
	procSetForegroundWindow   = modUser32.NewProc("SetForegroundWindow")
	procShowWindow            = modUser32.NewProc("ShowWindow")
	procIsIconic              = modUser32.NewProc("IsIconic")
	procGetWindowTextW        = modUser32.NewProc("GetWindowTextW")
	procGetSystemMetrics      = modUser32.NewProc("GetSystemMetrics")
	procRegisterWindowMessage = modUser32.NewProc("RegisterWindowMessageW")

	procShellNotifyIconW = modShell32.NewProc("Shell_NotifyIconW")

	procGetModuleHandleW = modKernel.NewProc("GetModuleHandleW")
)

const (
	wmNull        = 0x0000
	wmDestroy     = 0x0002
	wmClose       = 0x0010
	wmContextMenu = 0x007B
	wmApp         = 0x8000

	wmLButtonDblClk = 0x0203
	wmRButtonUp     = 0x0205

	wmTrayCallback = wmApp + 1
	wmAppQuit      = wmApp + 2

	csVRedraw = 0x0001
	csHRedraw = 0x0002

	idiApplication = 32512
	imageIcon      = 1
	lrLoadFromFile = 0x0010

	smCxIcon   = 11
	smCyIcon   = 12
	smCxSmIcon = 49
	smCySmIcon = 50

	nimAdd    = 0x00000000
	nimModify = 0x00000001
	nimDelete = 0x00000002

	nifMessage = 0x00000001
	nifIcon    = 0x00000002
	nifTip     = 0x00000004
	nifInfo    = 0x00000010

	niifInfo    = 0x00000001
	niifWarning = 0x00000002

	mfString = 0x00000000

	tpmRightButton = 0x0002
	tpmNoNotify    = 0x0080
	tpmReturnCmd   = 0x0100

	swHide    = 0
	swShow    = 5
	swRestore = 9

	gwOwner = 4

	processQueryLimitedInformation = 0x1000
	processTerminate               = 0x0001
	th32csSnapProcess              = 0x00000002
)

type winPoint struct {
	X int32
	Y int32
}

type winMsg struct {
	hwnd    windows.HWND
	message uint32
	wParam  uintptr
	lParam  uintptr
	time    uint32
	pt      winPoint
	private uint32
}

type wndClassExW struct {
	cbSize        uint32
	style         uint32
	lpfnWndProc   uintptr
	cbClsExtra    int32
	cbWndExtra    int32
	hInstance     windows.Handle
	hIcon         windows.Handle
	hCursor       windows.Handle
	hbrBackground windows.Handle
	lpszMenuName  *uint16
	lpszClassName *uint16
	hIconSm       windows.Handle
}

type winGUID struct {
	Data1 uint32
	Data2 uint16
	Data3 uint16
	Data4 [8]byte
}

// notifyIconDataW mirrors NOTIFYICONDATAW (Unicode) from the Windows SDK,
// including the anonymous uTimeout/uVersion union and trailing Vista+ fields.
type notifyIconDataW struct {
	cbSize           uint32
	hwnd             windows.HWND
	uID              uint32
	uFlags           uint32
	uCallbackMessage uint32
	hIcon            windows.Handle
	szTip            [128]uint16
	dwState          uint32
	dwStateMask      uint32
	szInfo           [256]uint16
	uVersion         uint32
	szInfoTitle      [64]uint16
	dwInfoFlags      uint32
	guidItem         winGUID
	hBalloonIcon     windows.Handle
}
