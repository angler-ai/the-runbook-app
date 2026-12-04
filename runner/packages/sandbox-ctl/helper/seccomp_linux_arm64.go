package main

import "syscall"

const (
	auditArch = 0xc00000b7 // AUDIT_ARCH_AARCH64
	sysSetns  = syscall.SYS_SETNS
)
