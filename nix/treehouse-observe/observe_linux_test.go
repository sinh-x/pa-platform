package pool

import (
	"os"
	"path/filepath"
	"strconv"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func TestObservePALock(t *testing.T) {
	f := setupObserve(t)
	p := lockFilePath(f.pool)
	lock, err := os.Open(p)
	mustObserve(t, err)
	defer lock.Close()
	mustObserve(t, lockFile(lock))
	f.refuse(t, "LOCK_BUSY")
	mustObserve(t, unix.Flock(int(lock.Fd()), unix.LOCK_SH))
	if _, c := f.read(simulated); c != "" {
		t.Fatal(c)
	}
	mustObserve(t, unlockFile(lock))
	for _, path := range []string{stateFilePath(f.pool), p, filepath.Join(f.w.Path, ".git")} {
		_, c := f.read(func(b binding) (scope, bool) {
			put(t, path+".new", contents(t, path))
			mustObserve(t, os.Rename(path+".new", path))
			return simulated(b)
		})
		if c != changed {
			t.Fatal(path, c)
		}
	}
	mustObserve(t, os.Remove(p))
	f.refuse(t, poolFailure)
	mustObserve(t, os.Symlink(stateFilePath(f.pool), p))
	f.refuse(t, poolFailure)
}
func TestObservePABudget(t *testing.T) {
	f := setupObserve(t)
	for _, times := range [][]int{{0, 101, 102}, {0, 1, 27}, {0, 60, 61, 500, 541, 542}, {0, 1, 20, 500, 501, 508}} {
		clock := func() time.Time { v := times[0]; times = times[1:]; return time.UnixMilli(int64(v)) }
		if _, c := observe(simulated, clock, f.proc); c != budget {
			t.Fatal(c)
		}
		lock, e := os.Open(lockFilePath(f.pool))
		mustObserve(t, e)
		mustObserve(t, unix.Flock(int(lock.Fd()), unix.LOCK_EX|unix.LOCK_NB))
		lock.Close()
	}
}

// This view deliberately contains only the current real process. It exercises
// procfs reads and caller inclusion without claiming host-wide coverage.
func TestObservePACaller(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, strconv.Itoa(os.Getpid()))
	mustObserve(t, os.Symlink("/proc/self", dir))
	slot := t.TempDir()
	t.Chdir(slot)
	counts, ok := scanProcesses(root, []observedSlot{{Path: slot}, {Path: slot + "-other"}})
	if !ok || counts[0] != 1 || counts[1] != 0 {
		t.Fatal("caller not counted precisely")
	}
	mustObserve(t, os.Symlink("/proc/self", filepath.Join(root, "99999999")))
	if _, ok := scanProcesses(root, nil); ok {
		t.Fatal("mismatched process identity accepted")
	}
}
