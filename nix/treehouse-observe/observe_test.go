package pool

import (
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/kunchenguid/treehouse/v3/internal/vcs"
)

func mustObserve(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}
func put(t *testing.T, path string, data []byte) {
	t.Helper()
	mustObserve(t, os.WriteFile(path, data, 0600))
}
func contents(t *testing.T, p string) []byte {
	t.Helper()
	b, e := os.ReadFile(p)
	mustObserve(t, e)
	return b
}

type fixture struct {
	repo, pool, proc string
	w                WorktreeEntry
}

func setupObserve(t *testing.T) fixture {
	root := t.TempDir()
	t.Setenv("HOME", root)
	t.Setenv("TREEHOUSE_ROOT", root)
	repo := filepath.Join(root, "demo")
	mustObserve(t, os.Mkdir(repo, 0700))
	t.Chdir(repo)
	git := func(args ...string) {
		if b, e := exec.Command("git", args...).CombinedOutput(); e != nil {
			t.Fatal(e, string(b))
		}
	}
	git("init", "-q")
	git("-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "base")
	pool := filepath.Join(root, ".treehouse", "demo-"+vcs.ShortHash(repo))
	w := WorktreeEntry{Name: "1", Path: filepath.Join(pool, "1", "demo"), CreatedAt: time.Now().UTC(), SeedInventoryKnown: true}
	git("worktree", "add", "-q", "--detach", w.Path)
	put(t, lockFilePath(pool), nil)
	mustObserve(t, WriteState(pool, State{Worktrees: []WorktreeEntry{w}}))
	proc := filepath.Join(root, "proc")
	dir := filepath.Join(proc, "42")
	mustObserve(t, os.MkdirAll(dir, 0700))
	put(t, filepath.Join(dir, "stat"), []byte("42 (test ) task) S "+strings.Repeat("0 ", 18)+"99"))
	mustObserve(t, os.Symlink(repo, filepath.Join(dir, "cwd")))
	return fixture{repo, pool, proc, w}
}
func simulated(b binding) (scope, bool) { return scope{"fixture", "test_scope-1", b}, true }
func (f fixture) read(owner scopeOwner) (observation, string) {
	return observe(owner, time.Now, f.proc)
}
func (f fixture) refuse(t *testing.T, code string) {
	t.Helper()
	got, c := f.read(simulated)
	if c != code || got.Complete {
		t.Fatalf("wanted %s, got %q", code, c)
	}
}

func TestObservePACheckoutContinuity(t *testing.T) {
	f := setupObserve(t)
	generated := filepath.Join(f.w.Path, "node_modules")
	mustObserve(t, os.Mkdir(generated, 0700))
	before, c := f.read(simulated)
	if c != "" {
		t.Fatal(c)
	}
	mustObserve(t, os.Rename(generated, filepath.Join(t.TempDir(), "saved")))
	after, c := f.read(simulated)
	if c != "" || before.Slots[0].Checkout != after.Slots[0].Checkout || before.Identity == after.Identity {
		t.Fatal("generated move must change evidence, not physical identity", c)
	}
	old := f.w.Path + "-old"
	mustObserve(t, os.Rename(f.w.Path, old))
	mustObserve(t, os.Mkdir(f.w.Path, 0700))
	mustObserve(t, os.Rename(filepath.Join(old, ".git"), filepath.Join(f.w.Path, ".git")))
	slot := after.Slots[0]
	if !authenticate(before.Repo, &slot) || slot.Checkout == after.Slots[0].Checkout {
		t.Fatal("replacement directory retained checkout identity")
	}
}

func TestObservePAWire(t *testing.T) {
	// Keep the actual Go wire keys, types, enum values and optional fields.
	// Normalize only the disposable paths, identities and elapsed time.
	golden := bytes.TrimSpace(contents(t, "observation.golden.json"))
	f := setupObserve(t)
	f.w.Leased, f.w.LeaseID, f.w.LeaseHolder, f.w.LeasedAt = true, "immutable", "holder", time.Now().UTC()
	mustObserve(t, WriteState(f.pool, State{Worktrees: []WorktreeEntry{f.w}}))
	cwd := filepath.Join(f.proc, "42/cwd")
	mustObserve(t, os.Remove(cwd))
	mustObserve(t, os.Symlink(f.w.Path, cwd))
	first, code := f.read(simulated)
	if code != "" || len(first.Slots) != 1 {
		t.Fatal("first sample", code)
	}
	proc := filepath.Join(f.proc, "43")
	mustObserve(t, os.Mkdir(proc, 0700))
	put(t, filepath.Join(proc, "stat"), []byte("43 (test) S "+strings.Repeat("0 ", 18)+"100"))
	mustObserve(t, os.Symlink(f.w.Path, filepath.Join(proc, "cwd")))
	second, code := f.read(simulated)
	if code != "" || second.Identity != first.Identity || second.Slots[0].Count != 2 {
		t.Fatal("count drift", code)
	}
	first.Repo, first.Pool, first.Identity, first.Held = "/repo", "/pool", strings.Repeat("c", 64), 100
	first.Slots[0].Path, first.Slots[0].Checkout = "/pool/1/primary", strings.Repeat("a", 64)
	wire, err := json.Marshal(first)
	mustObserve(t, err)
	if !bytes.Equal(wire, golden) {
		t.Fatalf("wire mismatch: %s", wire)
	}
}

func TestObservePALocked(t *testing.T) {
	f := setupObserve(t)
	marker := contents(t, filepath.Join(f.w.Path, ".git"))
	admin := strings.TrimSpace(strings.TrimPrefix(string(marker), "gitdir: "))
	put(t, filepath.Join(admin, "locked"), []byte("maintenance"))
	got, code := f.read(simulated)
	if code != "" || len(got.Slots) != 1 || got.Slots[0].State != StatusLocked || len(got.Slots[0].Attention) != 1 || got.Slots[0].Attention[0] != "LOCKED" {
		t.Fatal("missing linked worktree lock", code)
	}
}

func TestObservePAInventory(t *testing.T) {
	f := setupObserve(t)
	before := fingerprint(t, f)
	got, c := f.read(simulated)
	if c != "" || !got.Complete || !got.Verified || len(got.Slots) != 1 || got.Slots[0].Count != 0 || got.Slots[0].Leased {
		t.Fatalf("quiet %q", c)
	}
	again, c := f.read(simulated)
	if c != "" || got.Identity != again.Identity {
		t.Fatal("unstable snapshot")
	}
	var out, stderr bytes.Buffer
	cmd := exec.Command(os.Getenv("OBSERVER_TEST_BINARY"), "--json")
	cmd.Stdout = &out
	cmd.Stderr = &stderr
	if cmd.Run() == nil || cmd.ProcessState.ExitCode() != 2 || out.String() != `{"schema":"pa-treehouse-refusal/v1","code":"VISIBILITY_UNKNOWN"}` || stderr.Len() != 0 {
		t.Fatal("private CLI refusal", out.String())
	}
	if fingerprint(t, f) != before {
		t.Fatal("observer mutated fixture")
	}
	f.w.Leased = true
	f.w.LeaseID = "immutable"
	f.w.LeaseHolder = "holder"
	f.w.LeasedAt = time.Now().UTC()
	mustObserve(t, WriteState(f.pool, State{Worktrees: []WorktreeEntry{f.w}}))
	got, c = f.read(simulated)
	if c != "" || got.Slots[0].State != StatusLeased || got.Slots[0].Holder != "holder" {
		t.Fatal("lease")
	}
	cwd := filepath.Join(f.proc, "42/cwd")
	mustObserve(t, os.Remove(cwd))
	mustObserve(t, os.Symlink(f.w.Path, cwd))
	got, c = f.read(simulated)
	if c != "" || got.Slots[0].Count != 1 || got.Slots[0].State != StatusInUse {
		t.Fatal("busy")
	}
	mustObserve(t, os.Remove(cwd))
	f.refuse(t, invisible)
}

func fingerprint(t *testing.T, f fixture) string {
	var all []string
	for _, root := range []string{f.pool, f.repo} {
		mustObserve(t, filepath.Walk(root, func(p string, info os.FileInfo, err error) error {
			if err != nil {
				return err
			}
			all = append(all, p, identity(p), info.ModTime().String())
			if info.Mode().IsRegular() {
				all = append(all, hashObservation(contents(t, p)))
			}
			return nil
		}))
	}
	return hashObservation(all)
}
func TestObservePARejectState(t *testing.T) {
	f := setupObserve(t)
	p := stateFilePath(f.pool)
	valid := contents(t, p)
	for _, bad := range [][]byte{nil, bytes.Repeat([]byte(" "), limit+1), append(valid, 'x'), append(valid, 255), bytes.Replace(valid, []byte(`"version": 4`), []byte(`"version": 3`), 1), bytes.Replace(valid, []byte("{"), []byte(`{"version":4,`), 1), bytes.Replace(valid, []byte("digest\": \""), []byte("digest\": \"x"), 1)} {
		put(t, p, bad)
		f.refuse(t, poolFailure)
	}
	mustObserve(t, os.Remove(p))
	f.refuse(t, poolFailure)
	mustObserve(t, os.Symlink(stateKeyPath(f.pool), p))
	f.refuse(t, poolFailure)
	mustObserve(t, os.Remove(p))
	mustObserve(t, WriteState(f.pool, State{Worktrees: []WorktreeEntry{f.w, f.w}}))
	f.refuse(t, poolFailure)
	put(t, p, valid)
	mustObserve(t, os.Mkdir(filepath.Join(f.pool, "2"), 0700))
	f.refuse(t, poolFailure)
	mustObserve(t, os.Remove(filepath.Join(f.pool, "2")))
	marker := filepath.Join(f.w.Path, ".git")
	put(t, marker, []byte("gitdir: "+f.repo+"/.git\n"))
	f.refuse(t, poolFailure)
}

func TestObservePAScope(t *testing.T) {
	f := setupObserve(t)
	for _, bad := range []scopeOwner{nil, func(b binding) (scope, bool) { return scope{"fixture", "bad id", b}, true }, func(b binding) (scope, bool) { return scope{"fixture", "abc", binding{}}, true }} {
		if _, c := f.read(bad); c != invisible {
			t.Fatal(c)
		}
	}
	calls := 0
	_, c := f.read(func(b binding) (scope, bool) { calls++; s, _ := simulated(b); return s, calls == 1 })
	if c != invisible || calls != 2 {
		t.Fatal("lost coverage", c)
	}
}

func TestObservePASelection(t *testing.T) {
	f := setupObserve(t)
	cfg := filepath.Join(f.repo, ".git/config")
	orig := contents(t, cfg)
	put(t, cfg, append(orig, []byte("\n[remote \"origin\"]\nurl = https://example.invalid/demo\n")...))
	target := filepath.Join(filepath.Dir(f.pool), "demo-"+vcs.ShortHash("https://example.invalid/demo"))
	mustObserve(t, os.Mkdir(target, 0700))
	if _, p, ok := resolveObservation(); !ok || p != target {
		t.Fatal("remote selection")
	}
	put(t, cfg, append(orig, []byte("\n[invalid")...))
	f.refuse(t, poolFailure)
	put(t, cfg, orig)
	alias := filepath.Join(filepath.Dir(f.repo), "alias")
	mustObserve(t, os.Symlink(filepath.Dir(f.repo), alias))
	t.Setenv("TREEHOUSE_ROOT", alias)
	f.refuse(t, poolFailure)
}
func TestObservePAReservation(t *testing.T) {
	f := setupObserve(t)
	f.w.OwnerPID = 42
	f.w.OwnerStartedAt = 100
	mustObserve(t, WriteState(f.pool, State{Worktrees: []WorktreeEntry{f.w}}))
	before := fingerprint(t, f)
	got, c := f.read(simulated)
	if c != "" || got.Slots[0].Owner != "reserved" || got.Slots[0].State != StatusUnverified || before != fingerprint(t, f) {
		t.Fatal("reservation")
	}
	f.w.LeaseHolder = "unexpected"
	mustObserve(t, WriteState(f.pool, State{Worktrees: []WorktreeEntry{f.w}}))
	f.refuse(t, poolFailure)
}
