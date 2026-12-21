//go:build windows

package desktop

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	desktopTitle              = "幕光工作室"
	appWindowClassPrefix      = "Chrome_WidgetWin_"
	windowWaitTimeout         = 10 * time.Second
	windowPollInterval        = 120 * time.Millisecond
	showFindTimeout           = 2500 * time.Millisecond
	closeGraceTimeout         = 3 * time.Second
	killWaitTimeout           = 1500 * time.Millisecond
	closeReapWait             = 400 * time.Millisecond
	appWindowWidth            = "1440,900"
	desktopProfileDirRelative = "runtime/desktop-profile"
)

type processID struct {
	pid     uint32
	created windows.Filetime
	image   string
}

type launchedProcess struct {
	cmd     *exec.Cmd
	pid     uint32
	done    chan struct{}
	waitErr error
}

// AppWindow is a dedicated Chromium app-mode window (Edge or Chrome) using an
// isolated profile under <root>/runtime/desktop-profile. All Win32 operations
// are scoped to the browser process tree launched by this value.
type AppWindow struct {
	mu sync.Mutex

	url         string
	root        string
	title       string
	profileDir  string
	browserPath string
	imageName   string

	proc    *launchedProcess
	tracked map[uint32]processID
	hwnd    windows.HWND
}

// OpenAppWindow launches the dedicated browser window and waits briefly for its
// top-level window handle. It returns an error when no Chromium-based browser
// can be found or started; callers may then fall back to the default browser.
func OpenAppWindow(url, root, title string) (*AppWindow, error) {
	profileDir := desktopProfileDir(root)
	if err := os.MkdirAll(profileDir, 0o755); err != nil {
		return nil, fmt.Errorf("create desktop profile dir: %w", err)
	}
	browser, err := findBrowserExecutable()
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(title) == "" {
		title = desktopTitle
	}
	w := &AppWindow{
		url:         url,
		root:        absoluteClean(root),
		title:       title,
		profileDir:  profileDir,
		browserPath: browser,
		imageName:   strings.ToLower(filepath.Base(browser)),
		tracked:     make(map[uint32]processID),
	}

	w.mu.Lock()
	err = w.launchLocked()
	if err != nil {
		// Reap or terminate only what this object launched.
		_ = w.shutdownLocked(500 * time.Millisecond)
	}
	w.mu.Unlock()
	if err != nil {
		return nil, err
	}
	return w, nil
}

func absoluteClean(p string) string {
	if abs, err := filepath.Abs(p); err == nil {
		return filepath.Clean(abs)
	}
	return filepath.Clean(p)
}

func desktopProfileDir(root string) string {
	if strings.TrimSpace(root) == "" {
		root = "."
	}
	return filepath.Join(absoluteClean(root), "runtime", "desktop-profile")
}

// browserExecutableCandidates lists Edge first, then Chrome, from the common
// install roots and finally PATH. The result is de-duplicated, order preserved.
func browserExecutableCandidates() []string {
	seen := make(map[string]bool)
	var out []string
	add := func(p string) {
		p = strings.TrimSpace(p)
		if p == "" {
			return
		}
		p = filepath.Clean(p)
		key := strings.ToLower(p)
		if seen[key] {
			return
		}
		seen[key] = true
		out = append(out, p)
	}

	bases := []string{
		os.Getenv("ProgramFiles(x86)"),
		os.Getenv("ProgramFiles"),
		os.Getenv("ProgramW6432"),
		os.Getenv("LOCALAPPDATA"),
	}
	for _, base := range bases {
		if strings.TrimSpace(base) != "" {
			add(filepath.Join(base, "Microsoft", "Edge", "Application", "msedge.exe"))
		}
	}
	for _, base := range bases {
		if strings.TrimSpace(base) != "" {
			add(filepath.Join(base, "Google", "Chrome", "Application", "chrome.exe"))
		}
	}
	for _, name := range []string{"msedge.exe", "chrome.exe"} {
		if p, err := exec.LookPath(name); err == nil {
			add(p)
		}
	}
	return out
}

func findBrowserExecutable() (string, error) {
	for _, candidate := range browserExecutableCandidates() {
		info, err := os.Stat(candidate)
		if err == nil && !info.IsDir() {
			return candidate, nil
		}
	}
	return "", fmt.Errorf("no Chromium-based browser found (msedge.exe or chrome.exe)")
}

func buildBrowserArgs(url, profileDir string) []string {
	return []string{
		"--app=" + url,
		"--user-data-dir=" + profileDir,
		"--no-first-run",
		"--no-default-browser-check",
		"--window-size=" + appWindowWidth,
		"--disable-background-mode",
	}
}

// launchLocked starts Edge/Chrome in app mode. w.mu must be held.
func (w *AppWindow) launchLocked() error {
	if w.proc != nil || len(w.tracked) != 0 {
		_ = w.shutdownLocked(500 * time.Millisecond)
	}
	cmd := exec.Command(w.browserPath, buildBrowserArgs(w.url, w.profileDir)...)
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("start %s: %w", w.imageName, err)
	}
	p := &launchedProcess{
		cmd:  cmd,
		pid:  uint32(cmd.Process.Pid),
		done: make(chan struct{}),
	}
	go func() {
		p.waitErr = cmd.Wait()
		close(p.done)
	}()
	w.proc = p
	w.hwnd = 0
	w.tracked = make(map[uint32]processID)
	if id, ok := identifyProcess(p.pid, w.imageName); ok {
		w.tracked[p.pid] = id
	}

	deadline := time.Now().Add(windowWaitTimeout)
	for {
		if h := w.findAppWindowLocked(); h != 0 {
			w.hwnd = h
			return nil
		}
		exited := processDone(p)
		if exited && !w.anyTrackedAliveLocked() {
			// One final look in case the window appeared and vanished with the process.
			if h := w.findAppWindowLocked(); h != 0 {
				w.hwnd = h
				return nil
			}
			return fmt.Errorf("%s exited before opening the app window (%v)", w.imageName, p.waitErr)
		}
		if !time.Now().Before(deadline) {
			// The process is alive but slow; Show() can rediscover the window later.
			return nil
		}
		time.Sleep(windowPollInterval)
	}
}

// Show brings the existing app window to the foreground. If the user closed
// the window, it launches a fresh app window with the same isolated profile.
func (w *AppWindow) Show() error {
	w.mu.Lock()
	defer w.mu.Unlock()

	if w.hwnd != 0 {
		if windows.IsWindow(w.hwnd) && w.windowOwnedLocked(w.hwnd) {
			showAndForeground(w.hwnd)
			return nil
		}
		w.hwnd = 0
	}
	if h := w.findAppWindowLocked(); h != 0 {
		w.hwnd = h
		showAndForeground(h)
		return nil
	}
	if w.anyTrackedAliveLocked() {
		deadline := time.Now().Add(showFindTimeout)
		for time.Now().Before(deadline) {
			if !w.anyTrackedAliveLocked() {
				break
			}
			time.Sleep(windowPollInterval)
			if h := w.findAppWindowLocked(); h != 0 {
				w.hwnd = h
				showAndForeground(h)
				return nil
			}
		}
		if w.anyTrackedAliveLocked() {
			// A leftover background browser for this profile holds the profile
			// lock; shut down only our verified processes before relaunching.
			_ = w.shutdownLocked(800 * time.Millisecond)
		}
	}
	if err := w.launchLocked(); err != nil {
		return err
	}
	if w.hwnd != 0 {
		showAndForeground(w.hwnd)
	}
	return nil
}

// Hide hides the app window to the tray. Without a usable tracked window it is
// a no-op, leaving the service and tray running.
func (w *AppWindow) Hide() error {
	w.mu.Lock()
	defer w.mu.Unlock()

	h := w.hwnd
	if h != 0 && (!windows.IsWindow(h) || !w.windowOwnedLocked(h)) {
		w.hwnd = 0
		h = 0
	}
	if h == 0 {
		h = w.findAppWindowLocked()
		w.hwnd = h
	}
	if h == 0 {
		return nil
	}
	procShowWindow.Call(uintptr(h), swHide)
	return nil
}

// Close asks our app windows to close (WM_CLOSE), waits briefly, then
// terminates only still-running processes verified as ours. It never touches
// other browser windows or processes.
func (w *AppWindow) Close() error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.proc == nil && len(w.tracked) == 0 && w.hwnd == 0 {
		return nil
	}
	return w.shutdownLocked(closeGraceTimeout)
}

func (w *AppWindow) shutdownLocked(grace time.Duration) error {
	w.refreshTrackedLocked()
	posted := false
	for _, win := range w.appWindowsLocked(false) {
		if r, _, _ := procPostMessageW.Call(uintptr(win.hwnd), wmClose, 0, 0); r != 0 {
			posted = true
		}
	}
	if w.hwnd != 0 && windows.IsWindow(w.hwnd) && w.windowOwnedLocked(w.hwnd) {
		if r, _, _ := procPostMessageW.Call(uintptr(w.hwnd), wmClose, 0, 0); r != 0 {
			posted = true
		}
	}
	_ = posted
	w.hwnd = 0

	deadline := time.Now().Add(grace)
	for {
		w.refreshTrackedLocked()
		if len(w.tracked) == 0 || !time.Now().Before(deadline) {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if len(w.tracked) > 0 {
		for _, id := range w.tracked {
			terminateVerified(id)
		}
		deadline = time.Now().Add(killWaitTimeout)
		for {
			w.refreshTrackedLocked()
			if len(w.tracked) == 0 || !time.Now().Before(deadline) {
				break
			}
			time.Sleep(40 * time.Millisecond)
		}
	}
	var closeErr error
	if len(w.tracked) > 0 {
		closeErr = fmt.Errorf("desktop app processes still running: %d", len(w.tracked))
	}
	if p := w.proc; p != nil {
		select {
		case <-p.done:
		case <-time.After(closeReapWait):
		}
	}
	w.proc = nil
	w.tracked = make(map[uint32]processID)
	return closeErr
}

func processDone(p *launchedProcess) bool {
	if p == nil {
		return true
	}
	select {
	case <-p.done:
		return true
	default:
		return false
	}
}

func showAndForeground(h windows.HWND) {
	if r, _, _ := procIsIconic.Call(uintptr(h)); r != 0 {
		procShowWindow.Call(uintptr(h), swRestore)
	} else {
		procShowWindow.Call(uintptr(h), swShow)
	}
	procSetForegroundWindow.Call(uintptr(h))
}

func (w *AppWindow) trackedPIDsLocked() map[uint32]bool {
	pids := make(map[uint32]bool, len(w.tracked))
	for pid := range w.tracked {
		pids[pid] = true
	}
	return pids
}

func (w *AppWindow) appWindowsLocked(visibleOnly bool) []windowInfo {
	pids := w.trackedPIDsLocked()
	if len(pids) == 0 {
		return nil
	}
	return enumerateTopLevelWindows(pids, visibleOnly, appWindowClassPrefix)
}

func (w *AppWindow) findAppWindowLocked() windows.HWND {
	w.refreshTrackedLocked()
	return chooseAppWindow(w.appWindowsLocked(true), w.title)
}

func (w *AppWindow) windowOwnedLocked(h windows.HWND) bool {
	var pid uint32
	_, _ = windows.GetWindowThreadProcessId(h, &pid)
	if pid == 0 {
		return false
	}
	id, ok := w.tracked[pid]
	return ok && processMatches(id)
}

func (w *AppWindow) anyTrackedAliveLocked() bool {
	w.refreshTrackedLocked()
	return len(w.tracked) > 0
}

// refreshTrackedLocked removes dead identities and records Chromium child
// processes (renderer/GPU helpers) observed under the launched browser root.
func (w *AppWindow) refreshTrackedLocked() {
	snap, err := snapshotProcesses()
	if err != nil {
		return
	}
	active := make(map[uint32]bool, len(w.tracked))
	for pid, id := range w.tracked {
		if id.pid == 0 || !processMatches(id) {
			delete(w.tracked, pid)
			continue
		}
		active[pid] = true
	}
	for {
		added := false
		for _, entry := range snap {
			if entry.ProcessID == 0 || entry.ProcessID == entry.ParentProcessID {
				continue
			}
			if !active[entry.ParentProcessID] || active[entry.ProcessID] {
				continue
			}
			id, ok := identifyProcess(entry.ProcessID, "")
			if !ok || !strings.EqualFold(id.image, w.imageName) {
				continue
			}
			w.tracked[entry.ProcessID] = id
			active[entry.ProcessID] = true
			added = true
		}
		if !added {
			break
		}
	}
}

func identifyProcess(pid uint32, fallbackImage string) (processID, bool) {
	if pid == 0 {
		return processID{}, false
	}
	h, err := windows.OpenProcess(processQueryLimitedInformation, false, pid)
	if err != nil {
		return processID{}, false
	}
	defer windows.CloseHandle(h)
	var creation, exit, kernel, user windows.Filetime
	if err := windows.GetProcessTimes(h, &creation, &exit, &kernel, &user); err != nil {
		return processID{}, false
	}
	if creation.LowDateTime == 0 && creation.HighDateTime == 0 {
		return processID{}, false
	}
	image, err := imageBaseName(h)
	if err != nil || image == "" {
		if strings.TrimSpace(fallbackImage) == "" {
			return processID{}, false
		}
		image = strings.ToLower(fallbackImage)
	}
	return processID{pid: pid, created: creation, image: image}, true
}

func imageBaseName(h windows.Handle) (string, error) {
	buf := make([]uint16, 32768)
	size := uint32(len(buf))
	if err := windows.QueryFullProcessImageName(h, 0, &buf[0], &size); err != nil {
		return "", err
	}
	if size == 0 {
		return "", fmt.Errorf("empty process image path")
	}
	return strings.ToLower(filepath.Base(windows.UTF16ToString(buf[:size]))), nil
}

func matchesHandle(h windows.Handle, id processID) bool {
	if id.pid == 0 || id.image == "" {
		return false
	}
	if id.created.LowDateTime == 0 && id.created.HighDateTime == 0 {
		return false
	}
	var creation, exit, kernel, user windows.Filetime
	if err := windows.GetProcessTimes(h, &creation, &exit, &kernel, &user); err != nil {
		return false
	}
	if creation != id.created {
		return false
	}
	image, err := imageBaseName(h)
	if err != nil {
		return false
	}
	return strings.EqualFold(image, id.image)
}

func processMatches(id processID) bool {
	if id.pid == 0 {
		return false
	}
	h, err := windows.OpenProcess(processQueryLimitedInformation, false, id.pid)
	if err != nil {
		return false
	}
	defer windows.CloseHandle(h)
	return matchesHandle(h, id)
}

// terminateVerified re-checks image name and creation time on the very handle
// used to terminate, so a reused PID is never touched.
func terminateVerified(id processID) {
	h, err := windows.OpenProcess(processTerminate|processQueryLimitedInformation, false, id.pid)
	if err != nil {
		return
	}
	defer windows.CloseHandle(h)
	if !matchesHandle(h, id) {
		return
	}
	_ = windows.TerminateProcess(h, 1)
}

func snapshotProcesses() ([]windows.ProcessEntry32, error) {
	snap, err := windows.CreateToolhelp32Snapshot(th32csSnapProcess, 0)
	if err != nil {
		return nil, err
	}
	defer windows.CloseHandle(snap)
	var entry windows.ProcessEntry32
	entry.Size = uint32(unsafe.Sizeof(entry))
	if err := windows.Process32First(snap, &entry); err != nil {
		return nil, err
	}
	var out []windows.ProcessEntry32
	for {
		out = append(out, entry)
		if err := windows.Process32Next(snap, &entry); err != nil {
			break
		}
	}
	return out, nil
}

type windowInfo struct {
	hwnd  windows.HWND
	pid   uint32
	title string
	class string
}

type enumQuery struct {
	pids        map[uint32]bool
	visibleOnly bool
	classPrefix string
	out         []windowInfo
}

var (
	enumMu              sync.Mutex
	enumState           atomic.Pointer[enumQuery]
	enumWindowsCallback = syscall.NewCallback(enumWindowsProc)
)

func enumerateTopLevelWindows(pids map[uint32]bool, visibleOnly bool, classPrefix string) []windowInfo {
	if len(pids) == 0 {
		return nil
	}
	enumMu.Lock()
	defer enumMu.Unlock()
	q := &enumQuery{pids: pids, visibleOnly: visibleOnly, classPrefix: classPrefix}
	enumState.Store(q)
	_ = windows.EnumWindows(enumWindowsCallback, nil)
	enumState.Store(nil)
	return q.out
}

func enumWindowsProc(hwnd, lparam uintptr) uintptr {
	q := enumState.Load()
	if q == nil {
		return 0
	}
	h := windows.HWND(hwnd)
	if q.visibleOnly && !windows.IsWindowVisible(h) {
		return 1
	}
	var pid uint32
	_, _ = windows.GetWindowThreadProcessId(h, &pid)
	if pid == 0 || !q.pids[pid] {
		return 1
	}
	var classBuf [128]uint16
	n, err := windows.GetClassName(h, &classBuf[0], int32(len(classBuf)))
	if err != nil || n <= 0 {
		return 1
	}
	class := windows.UTF16ToString(classBuf[:n])
	if q.classPrefix != "" && !strings.HasPrefix(class, q.classPrefix) {
		return 1
	}
	var titleBuf [512]uint16
	copied, _, _ := procGetWindowTextW.Call(hwnd, uintptr(unsafe.Pointer(&titleBuf[0])), uintptr(len(titleBuf)))
	if copied >= uintptr(len(titleBuf)) {
		copied = uintptr(len(titleBuf) - 1)
	}
	title := windows.UTF16ToString(titleBuf[:copied])
	q.out = append(q.out, windowInfo{hwnd: h, pid: pid, title: title, class: class})
	return 1
}

// chooseAppWindow prefers a title containing the expected name, then a title
// containing "幕光", then any titled window, then the first candidate.
func chooseAppWindow(windowsFound []windowInfo, title string) windows.HWND {
	if len(windowsFound) == 0 {
		return 0
	}
	if title != "" {
		for _, win := range windowsFound {
			if strings.Contains(win.title, title) {
				return win.hwnd
			}
		}
	}
	for _, win := range windowsFound {
		if strings.Contains(win.title, "幕光") {
			return win.hwnd
		}
	}
	for _, win := range windowsFound {
		if strings.TrimSpace(win.title) != "" {
			return win.hwnd
		}
	}
	return windowsFound[0].hwnd
}
