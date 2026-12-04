package main

const (
	auditArch = 0xc000003e // AUDIT_ARCH_X86_64
	sysSetns  = 308        // Linux x86-64 syscall table; absent from Go's syscall package.
)
