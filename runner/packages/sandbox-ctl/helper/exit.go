package main

// Exit statuses the launcher reserves to report its own findings to the
// sandbox controller (runner/packages/sandbox-ctl/src/function.ts) and the
// worker (runner/packages/worker/src/function.ts).
const (
	exitTimedOut      = 124 // the function's deadline elapsed
	exitLauncher      = 125 // the launcher itself failed
	exitRuntime       = 126 // the interpreter did not match the pinned release
	exitOutputLimit   = 127 // stdout or stderr exceeded its limit
	exitPolicyDenied  = 128 // the gateway refused an SDK request
	exitReservedInUse = 1   // what user code that exits with a reserved status reports
)

// functionExit maps how the user's process ended to the status the launcher
// reports. status is the process's exit status, or -1 when it did not exit
// normally (a signal or a failure to start). User code that exits with one
// of the reserved statuses itself (git exits 128 on a fatal error) is
// reported as exit 1, so it is not mistaken for a launcher finding.
func functionExit(status int, outputExceeded, timedOut, denied bool) int {
	switch {
	case outputExceeded:
		return exitOutputLimit
	case timedOut:
		return exitTimedOut
	case denied:
		return exitPolicyDenied
	case status < 0:
		return exitLauncher
	case status >= exitTimedOut && status <= exitPolicyDenied:
		return exitReservedInUse
	default:
		return status
	}
}
