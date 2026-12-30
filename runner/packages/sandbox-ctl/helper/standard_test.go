//go:build linux

package main

import (
	"net"
	"strings"
	"testing"
)

const confined = "Name:\thelper\nUid:\t10001\t10001\t10001\t10001\nGid:\t10001\t10001\t10001\t10001\n" +
	"CapInh:\t0000000000000000\nCapPrm:\t0000000000000000\nCapEff:\t0000000000000000\n" +
	"CapBnd:\t0000000000000000\nCapAmb:\t0000000000000000\nNoNewPrivs:\t1\nSeccomp:\t2\nSeccomp_filters:\t1\n"

func TestRestrictedNeedsEveryContainerSetting(t *testing.T) {
	if !restricted(confined) {
		t.Fatal("a confined process was refused")
	}
	for from, to := range map[string]string{
		"Uid:\t10001\t10001":          "Uid:\t10001\t0",
		"Gid:\t10001":                 "Gid:\t0",
		"CapBnd:\t0000000000000000":   "CapBnd:\t00000000a80425fb",
		"CapAmb:\t0000000000000000\n": "",
		"NoNewPrivs:\t1":              "NoNewPrivs:\t0",
		"Seccomp:\t2":                 "Seccomp:\t0",
	} {
		changed := strings.Replace(confined, from, to, 1)
		if changed == confined || restricted(changed) {
			t.Errorf("accepted a process with %q", to)
		}
	}
}

func TestReachesAnyReportsAnOpenTarget(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	open := listener.Addr().String()
	if !reachesAny([]string{open}, nil) {
		t.Error("missed an open target")
	}
	listener.Close()
	if reachesAny([]string{open}, nil) {
		t.Error("reported a closed target")
	}
}

func TestStandardProbeRefusesAnUnconfinedProcess(t *testing.T) {
	if code := standardProbe("127.0.0.1"); code != 1 {
		t.Errorf("got %d, want 1", code)
	}
}
