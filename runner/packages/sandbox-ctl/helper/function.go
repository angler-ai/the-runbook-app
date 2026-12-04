//go:build linux

package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"time"
	"unsafe"
)

const (
	functionHelper = "/runbook-trusted/helper"
	functionSource = "/runbook-source"
	functionSDK    = "/runbook-trusted/function"
	functionSocket = "/workspace/.runbook-http.sock"
)

// Stage runs only in the trusted init image. The author container gets both
// volumes read-only. Keep each encoded argument below Linux's per-arg limit.
func stageFunction(args []string) error {
	if len(args) < 3 || (args[1] != "python" && args[1] != "node") {
		return errors.New("invalid source")
	}
	source, err := base64.StdEncoding.DecodeString(strings.Join(args[2:], ""))
	if err != nil || len(source) > 128<<10 {
		return errors.New("invalid source")
	}
	if args[0] == "kube" {
		if err := os.Mkdir("/copy/function", 0755); err != nil {
			return err
		}
		for _, file := range []string{"helper", "function/launch.py", "function/runbook_http.py", "function/runbook-http.mjs"} {
			data, err := os.ReadFile(filepath.Join("/runbook-trusted", file))
			if err != nil {
				return err
			}
			mode := os.FileMode(0444)
			if file == "helper" {
				mode = 0555
			}
			if err := os.WriteFile(filepath.Join("/copy", file), data, mode); err != nil {
				return err
			}
		}
	} else if args[0] != "docker" {
		return errors.New("invalid backend")
	}
	file := "function.py"
	if args[1] == "node" {
		file = "function.ts"
		if err := os.WriteFile(functionSource+"/package.json", []byte(`{"type":"module"}`), 0444); err != nil {
			return err
		}
	}
	return os.WriteFile(filepath.Join(functionSource, file), source, 0444)
}

// Install an inheritable filter immediately before execve. The trusted
// broker owns the only Internet socket. A custom interpreter and descendants
// cannot instantiate an IP socket, use io_uring, or change namespaces.
func functionIsolation(kube bool) error {
	const (
		ld    = 0x20
		jeq   = 0x15
		jset  = 0x45
		ret   = 0x06
		allow = 0x7fff0000
		kill  = 0x80000000
		deny  = 0x00050000 | uint32(syscall.EPERM)
	)
	var arch uint32
	switch runtime.GOARCH {
	case "amd64":
		arch = 0xc000003e
	case "arm64":
		arch = 0xc00000b7
	default:
		return errors.New("unsupported function isolation architecture")
	}
	filter := []syscall.SockFilter{
		{Code: ld, K: 4}, // seccomp_data.arch
		{Code: jeq, Jt: 1, K: arch},
		{Code: ret, K: kill},
		{Code: ld, K: 0},                   // seccomp_data.nr
		{Code: jset, Jf: 1, K: 0x40000000}, // x32 ABI
		{Code: ret, K: kill},
	}
	for _, call := range []uint32{
		uint32(syscall.SYS_SETNS), uint32(syscall.SYS_UNSHARE),
		uint32(syscall.SYS_PTRACE), 425, 426, 427, // io_uring
	} {
		filter = append(filter, syscall.SockFilter{Code: jeq, Jf: 1, K: call}, syscall.SockFilter{Code: ret, K: deny})
	}
	filter = append(filter,
		syscall.SockFilter{Code: jeq, Jt: 1, K: uint32(syscall.SYS_SOCKET)},
		syscall.SockFilter{Code: jeq, Jf: 3, K: uint32(syscall.SYS_SOCKETPAIR)},
		syscall.SockFilter{Code: ld, K: 16}, // seccomp_data.args[0]
		syscall.SockFilter{Code: jeq, Jt: 1, K: syscall.AF_UNIX},
		syscall.SockFilter{Code: ret, K: deny},
		syscall.SockFilter{Code: ret, K: allow},
	)
	program := syscall.SockFprog{Len: uint16(len(filter)), Filter: &filter[0]}
	const (
		setNoNewPrivs = 38
		setSeccomp    = 22
		seccompFilter = 2
		rlimitNproc   = 6
	)
	// Docker already enforces a per-container cgroup PID limit. Linux's
	// RLIMIT_NPROC on Docker also counts this UID in other containers.
	if kube {
		limit := syscall.Rlimit{Cur: 32, Max: 32}
		if err := syscall.Setrlimit(rlimitNproc, &limit); err != nil {
			return err
		}
	}
	if _, _, err := syscall.RawSyscall6(syscall.SYS_PRCTL, setNoNewPrivs, 1, 0, 0, 0, 0); err != 0 {
		return err
	}
	if _, _, err := syscall.RawSyscall6(syscall.SYS_PRCTL, setSeccomp, seccompFilter, uintptr(unsafe.Pointer(&program)), 0, 0, 0); err != 0 {
		return err
	}
	runtime.KeepAlive(filter)
	return nil
}

func functionChild(args []string) int {
	if len(args) < 2 || (args[0] != "kube" && args[0] != "docker") {
		return 125
	}
	// seccomp via prctl applies to this OS thread. execve on that same
	// thread replaces the entire Go process and carries the filter forward.
	runtime.LockOSThread()
	if err := functionIsolation(args[0] == "kube"); err != nil {
		return 125
	}
	_ = syscall.Exec(args[1], args[1:], os.Environ())
	return 125
}

func functionBroker(ctx context.Context, rawURL, secret string, denied *atomic.Bool) (func(), error) {
	u, err := url.Parse(rawURL)
	if err != nil || u.Scheme != "http" || net.ParseIP(u.Hostname()) == nil || u.Port() == "" || u.User != nil ||
		u.RawQuery != "" || u.Fragment != "" || (u.Path != "" && u.Path != "/") || secret == "" {
		return nil, errors.New("invalid gateway listener")
	}
	listener, err := net.Listen("unix", functionSocket)
	if err != nil {
		return nil, err
	}
	transport := &http.Transport{DialContext: (&net.Dialer{Timeout: time.Second}).DialContext,
		DisableCompression: true, DisableKeepAlives: true, MaxResponseHeaderBytes: 16 << 10}
	client := &http.Client{Timeout: 15 * time.Second, Transport: transport,
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse }}
	var requests atomic.Uint32
	parallel := make(chan struct{}, 4)
	server := &http.Server{
		ReadHeaderTimeout: time.Second, ReadTimeout: 16 * time.Second, WriteTimeout: 16 * time.Second,
		MaxHeaderBytes: 8 << 10, BaseContext: func(net.Listener) context.Context { return ctx },
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			fail := func(status int, payload string) {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(status)
				_, _ = io.WriteString(w, payload)
			}
			if r.Method != "POST" || r.URL.RawQuery != "" ||
				(r.URL.Path != "/v1/request" && r.URL.Path != "/v1/record_receipt") {
				fail(403, `{"code":"policy_denied","message":"unsupported SDK operation"}`)
				return
			}
			select {
			case parallel <- struct{}{}:
				defer func() { <-parallel }()
			default:
				fail(429, `{"code":"limit_exceeded","message":"too many concurrent requests"}`)
				return
			}
			if requests.Add(1) > 64 {
				fail(429, `{"code":"limit_exceeded","message":"too many SDK operations"}`)
				return
			}
			body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 384<<10))
			if err != nil {
				fail(413, `{"code":"limit_exceeded","message":"SDK request too large"}`)
				return
			}
			endpoint := *u
			endpoint.Path = r.URL.Path
			request, err := http.NewRequestWithContext(r.Context(), "POST", endpoint.String(), bytes.NewReader(body))
			if err != nil {
				fail(502, `{"code":"transport","message":"gateway unavailable"}`)
				return
			}
			request.Header.Set("Content-Type", "application/json")
			request.Header.Set("Proxy-Authorization", "Basic "+base64.StdEncoding.EncodeToString([]byte("runbook:"+secret)))
			reply, err := client.Do(request)
			if err != nil {
				fail(502, `{"code":"transport","message":"gateway unavailable"}`)
				return
			}
			defer reply.Body.Close()
			const maxReply = 1408 << 10
			data, err := io.ReadAll(io.LimitReader(reply.Body, maxReply+1))
			if err != nil || len(data) > maxReply || reply.StatusCode/100 == 3 {
				fail(502, `{"code":"transport","message":"invalid gateway response"}`)
				return
			}
			if reply.StatusCode == http.StatusUnauthorized || reply.StatusCode == http.StatusForbidden {
				denied.Store(true)
			}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(reply.StatusCode)
			_, _ = w.Write(data)
		}),
	}
	go func() { _ = server.Serve(listener) }()
	return func() {
		_ = server.Close()
		transport.CloseIdleConnections()
	}, nil
}

type functionOutput struct {
	sink     io.Writer
	limit    int
	overflow func()
}

func (out *functionOutput) Write(data []byte) (int, error) {
	if len(data) > out.limit {
		out.overflow()
		return 0, errors.New("function output limit")
	}
	out.limit -= len(data)
	return out.sink.Write(data)
}

func runFunction(input request, backend string) int {
	runtime.GOMAXPROCS(2)
	if (backend != "docker" && backend != "kube") || len(input.Argv) != 3 || len(input.Stdin) > 64<<10 || input.Timeout <= 0 || input.Timeout > 300 {
		return 125
	}
	// Hide broker state and inherited descriptors from same-UID user code.
	const setDumpable = 4
	const setChildSubreaper = 36
	for _, setting := range []struct{ op, value uintptr }{{setDumpable, 0}, {setChildSubreaper, 1}} {
		if _, _, err := syscall.RawSyscall6(syscall.SYS_PRCTL, setting.op, setting.value, 0, 0, 0, 0); err != 0 {
			return 125
		}
	}
	family, interpreter, release := input.Argv[0], input.Argv[1], input.Argv[2]
	var prefix, script []string
	switch family {
	case "python":
		prefix, script = []string{"-I", "-B"}, []string{functionSDK + "/launch.py"}
	case "node":
		prefix, script = []string{"--v8-pool-size=1"}, []string{functionSource + "/function.ts"}
	default:
		return 125
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(input.Timeout*float64(time.Second)))
	defer cancel()
	env := []string{"PATH=/usr/local/bin:/usr/bin:/bin", "HOME=/workspace", "TMPDIR=/workspace", "LANG=C.UTF-8", "UV_THREADPOOL_SIZE=2"}
	var denied atomic.Bool
	if input.ProxyURL != "" {
		close, err := functionBroker(ctx, input.ProxyURL, input.ListenerSecret, &denied)
		if err != nil {
			return 125
		}
		defer close()
		env = append(env, "RUNBOOK_FUNCTION_SOCKET="+functionSocket)
	}
	child := func(tail ...string) *exec.Cmd {
		args := append([]string{"function-child", backend, interpreter}, prefix...)
		cmd := exec.CommandContext(ctx, functionHelper, append(args, tail...)...)
		cmd.Env, cmd.Dir = env, "/workspace"
		cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
		cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
		return cmd
	}
	version := child("--version")
	var versionOutput bytes.Buffer
	version.Stdout = &functionOutput{sink: &versionOutput, limit: 256, overflow: cancel}
	if version.Run() != nil {
		return 126
	}
	reported := strings.TrimSpace(versionOutput.String())
	if (family == "python" && reported != "Python "+release) || (family == "node" && reported != "v"+release) {
		return 126
	}
	if version.Process != nil {
		_ = syscall.Kill(-version.Process.Pid, syscall.SIGKILL)
	}
	if !drainChildren() {
		return 125
	}
	cmd := child(script...)
	cmd.Stdin = strings.NewReader(input.Stdin)
	var exceeded atomic.Bool
	overflow := func() { exceeded.Store(true); cancel() }
	cmd.Stdout = &functionOutput{sink: os.Stdout, limit: 64 << 10, overflow: overflow}
	cmd.Stderr = &functionOutput{sink: os.Stderr, limit: 32 << 10, overflow: overflow}
	// A descendant can retain the output pipes after its parent exits.
	cmd.WaitDelay = 100 * time.Millisecond
	err := cmd.Run()
	if cmd.Process != nil {
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
	}
	if !drainChildren() {
		return 125
	}
	if exceeded.Load() {
		return 127
	}
	if ctx.Err() != nil {
		return 124
	}
	if denied.Load() {
		return 128
	}
	if err == nil {
		return 0
	}
	var exit *exec.ExitError
	if errors.As(err, &exit) && exit.ExitCode() >= 0 {
		return exit.ExitCode()
	}
	return 125
}

func idleFunction(timeout string) int {
	runtime.GOMAXPROCS(2)
	ms, err := strconv.ParseInt(timeout, 10, 64)
	if err != nil || ms < 1 || ms > 305000 {
		return 125
	}
	time.Sleep(time.Duration(ms) * time.Millisecond)
	return 0
}
