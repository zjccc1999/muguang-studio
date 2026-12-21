package desktop

import "testing"

func TestTrayActionForCommand(t *testing.T) {
	tests := []struct {
		name string
		cmd  uint32
		want trayAction
	}{
		{name: "open", cmd: TrayMenuOpen, want: trayActionOpen},
		{name: "hide", cmd: TrayMenuHide, want: trayActionHide},
		{name: "quit", cmd: TrayMenuQuit, want: trayActionQuit},
		{name: "cancel zero", cmd: 0, want: trayActionNone},
		{name: "unknown", cmd: 99, want: trayActionNone},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := trayActionForCommand(tc.cmd); got != tc.want {
				t.Fatalf("trayActionForCommand(%d) = %d, want %d", tc.cmd, got, tc.want)
			}
		})
	}
}

func TestTrayMenuConstants(t *testing.T) {
	if TrayMenuOpen == TrayMenuHide || TrayMenuHide == TrayMenuQuit || TrayMenuOpen == TrayMenuQuit {
		t.Fatalf("menu command ids must be distinct: open=%d hide=%d quit=%d", TrayMenuOpen, TrayMenuHide, TrayMenuQuit)
	}
	for _, want := range []string{"打开幕光工作室", "隐藏到托盘", "退出并停止服务"} {
		found := false
		for _, label := range []string{TrayMenuOpenLabel, TrayMenuHideLabel, TrayMenuQuitLabel} {
			if label == want {
				found = true
			}
		}
		if !found {
			t.Errorf("menu labels missing %q", want)
		}
	}
	if TrayBalloonText != "幕光 Studio 已在托盘运行" {
		t.Errorf("balloon text = %q", TrayBalloonText)
	}
}
