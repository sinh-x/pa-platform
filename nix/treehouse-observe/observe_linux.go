package pool

import (
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

func physicalDir(p string) bool {
	if !cleanText(p) || !filepath.IsAbs(p) || filepath.Clean(p) != p {
		return false
	}
	resolved, err := filepath.EvalSymlinks(p)
	info, e := os.Lstat(p)
	return err == nil && resolved == p && e == nil && info.IsDir()
}
func fileID(info os.FileInfo) string {
	stat := info.Sys().(*syscall.Stat_t)
	return fmt.Sprintf("%d:%d:%d:%d", stat.Dev, stat.Ino, stat.Ctim.Sec, stat.Ctim.Nsec)
}

// Directory ctime changes on an authorized child rename. Keep it in
// the per-sample evidence, separate from physical checkout continuity.
func directoryID(p string) string {
	info, err := os.Lstat(p)
	if err != nil || !info.IsDir() {
		return ""
	}
	stat := info.Sys().(*syscall.Stat_t)
	return fmt.Sprintf("%d:%d", stat.Dev, stat.Ino)
}
func identity(p string) string {
	info, err := os.Lstat(p)
	if err != nil {
		return ""
	}
	return fileID(info)
}

func openObserved(p string) (*os.File, string, bool) {
	info, err := os.Lstat(p)
	if err != nil || !info.Mode().IsRegular() || info.Sys().(*syscall.Stat_t).Nlink != 1 {
		return nil, "", false
	}
	fd, err := unix.Openat2(unix.AT_FDCWD, p, &unix.OpenHow{Flags: unix.O_RDONLY | unix.O_NOFOLLOW | unix.O_NONBLOCK | unix.O_CLOEXEC | unix.O_NOATIME, Resolve: unix.RESOLVE_NO_SYMLINKS})
	if err != nil {
		return nil, "", false
	}
	f := os.NewFile(uintptr(fd), p)
	opened, err := f.Stat()
	if err != nil || !os.SameFile(info, opened) || fileID(opened) != identity(p) {
		f.Close()
		return nil, "", false
	}
	return f, fileID(opened), true
}
func readObserved(p string, max int) ([]byte, string, bool) {
	f, id, ok := openObserved(p)
	if !ok {
		return nil, "", false
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, int64(max+1)))
	return data, id, err == nil && len(data) <= max && id == identity(p)
}

type sample struct {
	Pool, Lock, State, KeyID string
	Data, Key                []byte
}

type occupancy struct{ total, cleanup time.Duration }

func capture(pool string, held *occupancy, now func() time.Time) (s sample, code string) {
	path := lockFilePath(pool)
	f, id, ok := openObserved(path)
	if !ok {
		return s, poolFailure
	}
	defer f.Close()
	start := now()
	err := unix.Flock(int(f.Fd()), unix.LOCK_SH|unix.LOCK_NB)
	if err == unix.EWOULDBLOCK {
		return s, "LOCK_BUSY"
	}
	if err != nil {
		return s, poolFailure
	}
	defer func() {
		work := now()
		err := unlockFile(f)
		end := now()
		elapsed := end.Sub(start)
		held.total += elapsed
		held.cleanup += end.Sub(work)
		if err != nil {
			code = poolFailure
		}
		if held.total > 125*time.Millisecond || held.total-held.cleanup > 100*time.Millisecond || held.cleanup > 25*time.Millisecond {
			code = budget
		}
	}()
	s.Lock = id
	s.Pool = identity(pool)
	if s.Pool == "" || identity(path) != id {
		return s, changed
	}
	s.Data, s.State, ok = readObserved(stateFilePath(pool), limit)
	if !ok {
		return s, poolFailure
	}
	s.Key, s.KeyID, ok = readObserved(stateKeyPath(pool), 32)
	if !ok || len(s.Key) != 32 {
		return s, poolFailure
	}
	if identity(path) != id || identity(pool) != s.Pool || identity(stateFilePath(pool)) != s.State {
		return s, changed
	}
	return s, ""
}

// Only a trusted integration can supply an owner. It must independently
// attest reachability, mount aliases, proc restrictions and lifetime, check
// freshness/revocation on every call and never recycle IDs across scopes.
// Local fingerprints are bindings for that check, never evidence of coverage.
type binding struct {
	Boot, Reader, Credentials, PIDNS, MountNS, View, Checkouts string
}
type scope struct {
	Issuer, ID string
	Current    binding
}
type scopeOwner func(binding) (scope, bool)

var scopeName = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,128}$`)

func verifyScope(owner scopeOwner, slots []observedSlot) (scope, bool) {
	if owner == nil {
		return scope{}, false
	}
	b := binding{Checkouts: hashObservation(slots)}
	for dst, path := range map[*string]string{&b.Boot: "/proc/sys/kernel/random/boot_id", &b.View: "/proc/self/mountinfo", &b.Credentials: "/proc/self/status"} {
		data, err := os.ReadFile(path)
		if err != nil || len(data) == 0 || len(data) > limit {
			return scope{}, false
		}
		if dst == &b.Credentials {
			var lines []string
			for _, line := range strings.Split(string(data), "\n") {
				key, _, _ := strings.Cut(line, ":")
				switch key {
				case "Uid", "Gid", "Groups", "CapEff", "NoNewPrivs", "Seccomp":
					lines = append(lines, line)
				}
			}
			if len(lines) != 6 {
				return scope{}, false
			}
			*dst = hashObservation(lines)
		} else {
			*dst = hashObservation(data)
		}
	}
	var err error
	b.PIDNS, err = os.Readlink("/proc/self/ns/pid")
	if err != nil {
		return scope{}, false
	}
	b.MountNS, err = os.Readlink("/proc/self/ns/mnt")
	if err != nil {
		return scope{}, false
	}
	b.Reader = incarnation("/proc/self")
	if b.Reader == "" {
		return scope{}, false
	}
	proof, valid := owner(b)
	return proof, valid && proof.Current == b && proof.Issuer != "" && scopeName.MatchString(proof.ID)
}

func incarnation(dir string) string {
	data, err := os.ReadFile(filepath.Join(dir, "stat"))
	if err != nil {
		return ""
	}
	s := string(data)
	start, end := strings.Index(s, " ("), strings.LastIndex(s, ") ")
	if start < 1 || end <= start {
		return ""
	}
	fields := strings.Fields(s[end+2:])
	if len(fields) < 20 {
		return ""
	}
	if _, err := strconv.ParseUint(fields[19], 10, 64); err != nil {
		return ""
	}
	return s[:start] + ":" + fields[19]
}

// Keep each proc directory open across both reads. An exited task, kernel
// thread or inaccessible cwd is conservatively unknown. No UID exemptions.
func scanProcesses(root string, slots []observedSlot) ([]int, bool) {
	entries, err := os.ReadDir(root)
	if err != nil {
		return nil, false
	}
	counts := make([]int, len(slots))
	seen := false
	for _, e := range entries {
		if !slotNumber.MatchString(e.Name()) {
			continue
		}
		if root != "/proc" || e.Name() == strconv.Itoa(os.Getpid()) {
			seen = true
		}
		dir := filepath.Join(root, e.Name())
		f, err := os.Open(dir)
		if err != nil {
			return nil, false
		}
		pinned := "/proc/self/fd/" + strconv.Itoa(int(f.Fd()))
		before := incarnation(pinned)
		cwd, err := os.Readlink(pinned + "/cwd")
		after := incarnation(dir)
		cwdAgain, readErr := os.Readlink(pinned + "/cwd")
		stable := readErr == nil && cwdAgain == cwd && incarnation(pinned) == before
		f.Close()
		if err != nil || !stable || !strings.HasPrefix(before, e.Name()+":") || before != after || !cleanText(cwd) || !filepath.IsAbs(cwd) || filepath.Clean(cwd) != cwd || strings.HasSuffix(cwd, " (deleted)") {
			return nil, false
		}
		for i, row := range slots {
			if cwd == row.Path || strings.HasPrefix(cwd, row.Path+"/") {
				counts[i]++
			}
		}
	}
	return counts, seen
}
