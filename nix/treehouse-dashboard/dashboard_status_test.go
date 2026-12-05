package pool

import (
	"bytes"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestDashboardStatusKeepsRecoveryAndScopeSeparate(t *testing.T) {
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	repo, pool := filepath.Join(root, "repo"), filepath.Join(root, "pool")
	git := func(dir string, args ...string) {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v %s", args, err, out)
		}
	}
	initRepo := func(path string) {
		git(root, "init", "--initial-branch=develop", path)
		git(path, "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-m", "fixture")
	}
	initRepo(repo)
	absent, err := DashboardStatus(repo, pool)
	if err != nil || absent.Presence != "absent" {
		t.Fatalf("absent = %#v, %v", absent, err)
	}
	if _, err := os.Stat(pool); !os.IsNotExist(err) {
		t.Fatalf("status created absent pool: %v", err)
	}
	if err := WithStateLock(pool, func() error { return WriteState(pool, State{}) }); err != nil {
		t.Fatal(err)
	}
	empty, err := DashboardStatus(repo, pool)
	if err != nil || empty.Presence != "present" || len(empty.Rows) != 0 || empty.StateSHA256 == "" {
		t.Fatalf("empty = %#v, %v", empty, err)
	}

	slot := filepath.Join(pool, "1", "repo")
	extra := filepath.Join(root, "git-only")
	git(repo, "worktree", "add", "--detach", slot)
	git(repo, "worktree", "add", "--detach", extra)
	ownFile := filepath.Join(slot, "keep.txt")
	if err := os.WriteFile(ownFile, []byte("owned content"), 0600); err != nil {
		t.Fatal(err)
	}
	s := State{Worktrees: []WorktreeEntry{{Name: "1", Path: slot, Leased: true, LeaseHolder: RecoveredLeaseHolder}}}
	if err := WriteState(pool, s); err != nil {
		t.Fatal(err)
	}
	observation, err := DashboardStatus(repo, pool)
	if err != nil || len(observation.Rows) != 1 || observation.Rows[0].Status != StatusLeased || !observation.Rows[0].Detached {
		t.Fatalf("got %#v, %v", observation, err)
	}
	persisted, err := ReadState(pool)
	if err != nil || len(persisted.Worktrees) != 1 || persisted.Worktrees[0].LeaseHolder != RecoveredLeaseHolder {
		t.Fatalf("dashboard recovered a lease: %#v, %v", persisted, err)
	}
	if bytes, err := os.ReadFile(ownFile); err != nil || string(bytes) != "owned content" {
		t.Fatalf("dashboard moved a file: %v", err)
	}

	// Reconcile a positively absent process owner without touching the lease.
	s.Worktrees = append(s.Worktrees, WorktreeEntry{Name: "free", Path: extra, OwnerPID: 2147483647, OwnerStartedAt: 1})
	if err := WriteState(pool, s); err != nil {
		t.Fatal(err)
	}
	updated, err := DashboardStatus(repo, pool)
	if err != nil || len(updated.Rows) != 2 || updated.Rows[1].Status != StatusAvailable {
		t.Fatalf("dead owner not reconciled: %#v, %v", updated, err)
	}
	persisted, err = ReadState(pool)
	if err != nil || persisted.Worktrees[1].OwnerPID != 0 || persisted.Worktrees[0].LeaseHolder != RecoveredLeaseHolder {
		t.Fatalf("unexpected owner update: %#v, %v", persisted, err)
	}

	foreign := filepath.Join(root, "foreign")
	initRepo(foreign)
	wrongSlot := filepath.Join(pool, "2", "foreign")
	git(foreign, "worktree", "add", "--detach", wrongSlot)
	s.Worktrees = append(s.Worktrees, WorktreeEntry{Name: "2", Path: wrongSlot})
	if err := WriteState(pool, s); err != nil {
		t.Fatal(err)
	}
	statePath := stateFilePath(pool)
	before, err := os.Stat(statePath)
	if err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(statePath)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := DashboardStatus(repo, pool); err == nil {
		t.Fatal("admitted mixed pool")
	}
	after, err := os.Stat(statePath)
	if err != nil || !os.SameFile(before, after) {
		t.Fatalf("foreign state was replaced: %v", err)
	}
	if got, err := os.ReadFile(statePath); err != nil || !bytes.Equal(data, got) {
		t.Fatalf("foreign state changed: %v", err)
	}
}
