package main

import "testing"

func TestFunctionExitReservesLauncherStatuses(t *testing.T) {
	for _, c := range []struct {
		name                       string
		status                     int
		exceeded, timedOut, denied bool
		want                       int
	}{
		{"success", 0, false, false, false, 0},
		{"transient", 75, false, false, false, 75},
		{"ordinary failure", 2, false, false, false, 2},
		{"signal", -1, false, false, false, exitLauncher},
		{"output limit wins", 0, true, true, true, exitOutputLimit},
		{"deadline", -1, false, true, false, exitTimedOut},
		{"gateway denial", 0, false, false, true, exitPolicyDenied},
		{"denial after a user 128", 128, false, false, true, exitPolicyDenied},
		{"user exits 128", 128, false, false, false, 1},
		{"user exits 124", 124, false, false, false, 1},
		{"user exits 126", 126, false, false, false, 1},
		{"user exits 127", 127, false, false, false, 1},
		{"user exits 129", 129, false, false, false, 129},
	} {
		if got := functionExit(c.status, c.exceeded, c.timedOut, c.denied); got != c.want {
			t.Errorf("%s: functionExit = %d, want %d", c.name, got, c.want)
		}
	}
}
