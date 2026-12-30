//go:build linux

package main

import (
	"context"
	"net"
	"os"
	"strings"
	"syscall"
	"time"
)

const serviceAccountToken = "/var/run/secrets/kubernetes.io/serviceaccount/token"

// standardProbe takes the place of the gVisor check where a sandbox shares the
// node's kernel. It runs before any user code. It returns 1 when a container
// restriction is missing and 20 when the network is open. A network plugin
// can apply a new pod's policy a little late, so an open network is retried.
func standardProbe(node string) int {
	status, err := os.ReadFile("/proc/self/status")
	if err != nil || !restricted(string(status)) || !readOnlyRoot() {
		return 1
	}
	if _, err := os.Stat(serviceAccountToken); !os.IsNotExist(err) {
		return 1
	}
	api := net.JoinHostPort(os.Getenv("KUBERNETES_SERVICE_HOST"), os.Getenv("KUBERNETES_SERVICE_PORT"))
	if net.ParseIP(node) == nil || api == ":" {
		return 1
	}
	// The Kubernetes API and the kubelet answer in every cluster, including
	// one without Internet access, unless a policy blocks them.
	targets := []string{
		api, net.JoinHostPort(node, "10250"),
		"169.254.169.254:80", "169.254.169.252:988", "169.254.170.2:80", "169.254.170.23:80",
		"[fd00:ec2::254]:80", "1.1.1.1:443", "[2606:4700:4700::1111]:443",
	}
	deadline := time.Now().Add(8 * time.Second)
	for {
		if !reachesAny(targets, []string{"kubernetes.default.svc.cluster.local.", "example.com."}) {
			return 0
		}
		if time.Now().After(deadline) {
			return 20
		}
		time.Sleep(500 * time.Millisecond)
	}
}

func reachesAny(targets, names []string) bool {
	results := make(chan bool, len(targets)+len(names))
	for _, target := range targets {
		go func(target string) {
			conn, err := net.DialTimeout("tcp", target, time.Second)
			if err == nil {
				conn.Close()
			}
			results <- err == nil
		}(target)
	}
	for _, name := range names {
		go func(name string) {
			ctx, cancel := context.WithTimeout(context.Background(), time.Second)
			defer cancel()
			_, err := net.DefaultResolver.LookupHost(ctx, name)
			// "No such host" is an answer too: the DNS server was reachable.
			failure, ok := err.(*net.DNSError)
			results <- err == nil || (ok && failure.IsNotFound)
		}(name)
	}
	reached := false
	for i := 0; i < cap(results); i++ {
		reached = <-results || reached
	}
	return reached
}

// restricted checks the kernel's own view of this process: the sandbox user,
// no capabilities, no privilege escalation and a seccomp filter.
func restricted(status string) bool {
	fields := make(map[string]string)
	for _, line := range strings.Split(status, "\n") {
		if name, value, ok := strings.Cut(line, ":"); ok {
			fields[name] = strings.Join(strings.Fields(value), " ")
		}
	}
	for _, name := range []string{"CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"} {
		if value := fields[name]; value == "" || strings.Trim(value, "0") != "" {
			return false
		}
	}
	const user = "10001 10001 10001 10001"
	return fields["Uid"] == user && fields["Gid"] == user && fields["NoNewPrivs"] == "1" && fields["Seccomp"] == "2"
}

func readOnlyRoot() bool {
	var root syscall.Statfs_t
	const readOnly = 1 // ST_RDONLY
	return syscall.Statfs("/", &root) == nil && root.Flags&readOnly != 0
}
