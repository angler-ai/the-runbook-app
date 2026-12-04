//go:build linux

package main

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestWriteSecretFileRejectsBadPaths(t *testing.T) {
	value := []byte("fixture")
	for _, path := range []string{
		"",                       // empty
		"run/secrets/key",        // relative
		"./run/secrets/key",      // relative
		"/tmp/key",               // outside the allowed prefix
		"/run/other/key",         // outside the allowed prefix
		"/run/secrets",           // no file name
		"/run/secrets/",          // empty file name
		"/run/secrets/..",        // dot-dot name
		"/run/secrets/../escape", // traversal
		"/run/secrets/sub/key",   // subdirectory
		"/run/secrets/.hidden",   // leading dot
		"/run/secrets/has space", // whitespace
		"/run/secrets/" + strings.Repeat("a", 129), // too long
	} {
		if err := writeSecretFile(path, "0400", value); err == nil {
			t.Errorf("writeSecretFile(%q) succeeded, want refusal", path)
		}
	}
}

func TestWriteSecretFileInValidation(t *testing.T) {
	dir := t.TempDir()
	value := []byte("fixture")
	for _, mode := range []string{"", "040", "400", "0644", "0660", "0777", "0400 ", "rw-------"} {
		if err := writeSecretFileIn(dir, "key", mode, value); err == nil {
			t.Errorf("mode %q accepted, want refusal", mode)
		}
	}
	if err := writeSecretFileIn(dir, "key", "0400", nil); err == nil {
		t.Error("empty value accepted, want refusal")
	}
	if err := writeSecretFileIn(dir, "key", "0400", make([]byte, 16*1024+1)); err == nil {
		t.Error("oversized value accepted, want refusal")
	}
	for _, name := range []string{"", ".", "..", "../escape", "sub/key", "/run/secrets/key"} {
		if err := writeSecretFileIn(dir, name, "0400", value); err == nil {
			t.Errorf("name %q accepted, want refusal", name)
		}
	}
	if entries, err := os.ReadDir(dir); err != nil || len(entries) != 0 {
		t.Errorf("refused writes left files behind: entries=%v err=%v", entries, err)
	}
}

func TestWriteSecretFileWritesExactBytesWithMode(t *testing.T) {
	value := []byte("first line\nsecond \x00 binary line\nlast line without newline")
	for _, mode := range []string{"0400", "0600"} {
		dir := t.TempDir()
		if err := writeSecretFileIn(dir, "deploy_key", mode, value); err != nil {
			t.Fatalf("writeSecretFileIn(mode %s): %v", mode, err)
		}
		written, err := os.ReadFile(filepath.Join(dir, "deploy_key"))
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(written, value) {
			t.Errorf("mode %s: bytes differ: got %q want %q", mode, written, value)
		}
		info, err := os.Stat(filepath.Join(dir, "deploy_key"))
		if err != nil {
			t.Fatal(err)
		}
		want := os.FileMode(0o400)
		if mode == "0600" {
			want = 0o600
		}
		if info.Mode().Perm() != want {
			t.Errorf("mode %s: perm %o, want %o", mode, info.Mode().Perm(), want)
		}
		// Never overwritten: a second write to the same name fails and keeps the bytes.
		if err := writeSecretFileIn(dir, "deploy_key", mode, []byte("replacement")); err == nil {
			t.Errorf("mode %s: second write succeeded, want refusal", mode)
		}
		again, _ := os.ReadFile(filepath.Join(dir, "deploy_key"))
		if !bytes.Equal(again, value) {
			t.Errorf("mode %s: refused rewrite changed the bytes", mode)
		}
	}
	// The size limit is inclusive: exactly 16 KiB is written whole.
	dir := t.TempDir()
	full := bytes.Repeat([]byte("k"), 16*1024)
	if err := writeSecretFileIn(dir, "full", "0400", full); err != nil {
		t.Fatalf("16 KiB value refused: %v", err)
	}
	written, err := os.ReadFile(filepath.Join(dir, "full"))
	if err != nil || !bytes.Equal(written, full) {
		t.Errorf("16 KiB round-trip failed: err=%v equal=%v", err, bytes.Equal(written, full))
	}
}

func TestWriteSecretFileNeverFollowsSymlinks(t *testing.T) {
	outside := t.TempDir()
	target := filepath.Join(outside, "target")
	if err := os.WriteFile(target, []byte("original"), 0o600); err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	if err := os.Symlink(target, filepath.Join(dir, "planted")); err != nil {
		t.Fatal(err)
	}
	if err := writeSecretFileIn(dir, "planted", "0400", []byte("redirected")); err == nil {
		t.Fatal("write through a planted symlink succeeded, want refusal")
	}
	kept, err := os.ReadFile(target)
	if err != nil || string(kept) != "original" {
		t.Errorf("symlink target changed: %q err=%v", kept, err)
	}
	// The secrets directory itself must not be a symlink either.
	real := t.TempDir()
	link := filepath.Join(outside, "secrets-link")
	if err := os.Symlink(real, link); err != nil {
		t.Fatal(err)
	}
	if err := writeSecretFileIn(link, "key", "0400", []byte("fixture")); err == nil {
		t.Fatal("write through a symlinked directory succeeded, want refusal")
	}
	if entries, err := os.ReadDir(real); err != nil || len(entries) != 0 {
		t.Errorf("symlinked directory received files: entries=%v err=%v", entries, err)
	}
}
