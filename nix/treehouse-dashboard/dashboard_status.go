package pool

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"

	"github.com/kunchenguid/treehouse/v3/internal/vcs"
)

const dashboardStateLimit = 1 << 20
const dashboardSlotLimit = 128

type DashboardRow struct {
	Name     string `json:"name"`
	Status   string `json:"status"`
	Branch   string `json:"branch,omitempty"`
	Detached bool   `json:"detached,omitempty"`
}

type DashboardPool struct {
	Presence    string         `json:"presence"`
	StatePath   string         `json:"statePath,omitempty"`
	StateSHA256 string         `json:"stateSha256,omitempty"`
	Partial     bool           `json:"partial,omitempty"`
	Rows        []DashboardRow `json:"rows"`
}

// DashboardStatus is a separate status mode: only existing, physically scoped
// Git pools qualify. Never enter normal ReadState/healState or automatic
// quarantine recovery (which can move checkout files and release a lease).
func DashboardStatus(repoRoot, poolDir string) (DashboardPool, error) {
	out := DashboardPool{Presence: "present", Rows: []DashboardRow{}}
	commonDir, err := dashboardGitDir(repoRoot)
	if err != nil || commonDir != filepath.Join(repoRoot, ".git") || !ordinaryPath(commonDir, true) {
		return out, errors.New("unverified dashboard repository")
	}
	if _, err := os.Lstat(poolDir); errors.Is(err, os.ErrNotExist) {
		out.Presence = "absent"
		return out, nil
	} else if err != nil {
		return out, err
	}
	physical, err := filepath.EvalSymlinks(poolDir)
	if err != nil || physical != poolDir || !ordinaryPath(poolDir, true) || !ordinaryPath(lockFilePath(poolDir), false) {
		return out, errors.New("unverified dashboard pool or lock")
	}
	err = withPoolLock(poolDir, os.O_RDONLY, func() error {
		statePath := stateFilePath(poolDir)
		before, err := dashboardStateBytes(statePath)
		if err != nil {
			return err
		}
		var state State
		if err := json.Unmarshal(before, &state); err != nil || state.Version != stateVersion || len(state.Worktrees) > dashboardSlotLimit {
			return errors.New("unsupported dashboard pool state")
		}
		paths, names := map[string]bool{}, map[string]bool{}
		// Qualify every slot before the first write, including ones not displayed.
		for _, wt := range state.Worktrees {
			if wt.Path == repoRoot || !filepath.IsAbs(wt.Path) || paths[wt.Path] || wt.Name == "" || names[wt.Name] {
				return errors.New("ambiguous dashboard pool slots")
			}
			paths[wt.Path], names[wt.Name] = true, true
			if physical, err := filepath.EvalSymlinks(wt.Path); err != nil || physical != wt.Path || !ordinaryPath(filepath.Join(wt.Path, ".git"), false) || vcs.WorktreeBackendName(wt.Path) != "git" {
				return errors.New("unverified dashboard checkout")
			}
			if common, err := dashboardGitDir(wt.Path); err != nil || common != commonDir || !dashboardLinkedCheckout(wt.Path, commonDir) {
				return errors.New("dashboard pool has a foreign checkout")
			}
		}
		// Preserve lease, seed authentication and recovery metadata byte for
		// byte at the value level. WriteState would re-sign seed inventories;
		// that authority belongs to the lifecycle owner, not the dashboard.
		var envelope map[string]json.RawMessage
		var records []map[string]json.RawMessage
		if json.Unmarshal(before, &envelope) != nil || json.Unmarshal(envelope["worktrees"], &records) != nil || len(records) != len(state.Worktrees) {
			return errors.New("unsupported dashboard state envelope")
		}
		changed := false
		for i := range state.Worktrees {
			wt := &state.Worktrees[i]
			if !wt.Leased && !wt.Destroying && wt.OwnerPID > 0 && errors.Is(syscall.Kill(int(wt.OwnerPID), 0), syscall.ESRCH) {
				wt.OwnerPID, wt.OwnerStartedAt = 0, 0
				delete(records[i], "owner_pid")
				delete(records[i], "owner_started_at")
				changed = true
			}
		}
		if changed {
			recordJSON, err := json.Marshal(records)
			if err != nil {
				return err
			}
			envelope["worktrees"] = recordJSON
			updated, err := json.MarshalIndent(envelope, "", "  ")
			if err != nil {
				return err
			}
			if err := atomicWriteFile(statePath, updated, 0644); err != nil {
				return err
			}
		}
		after, err := dashboardStateBytes(statePath)
		if err != nil {
			return err
		}
		sha := sha256.Sum256(after)
		out.StatePath, out.StateSHA256 = statePath, hex.EncodeToString(sha[:])
		for _, wt := range state.Worktrees {
			if wt.Destroying {
				out.Partial = true
				continue
			}
			row := DashboardRow{Name: wt.Name, Status: StatusUnverified}
			row.Branch, row.Detached, _ = vcs.CheckedOutBranch(wt.Path)
			switch {
			case wt.RecoveryError != "":
				row.Status = StatusDamaged
			case wt.Leased:
				row.Status = StatusLeased
			case ownerAlive(wt):
				row.Status = StatusInUse
			case wt.OwnerPID != 0:
				// An unverified owner is not evidence of availability.
			default:
				procs, err := findProcessesInWorktree(wt.Path)
				if err == nil {
					if len(procs) != 0 {
						row.Status = StatusInUse
					} else {
						row.Status = dashboardGitStatus(wt.Path)
					}
				}
			}
			out.Rows = append(out.Rows, row)
		}
		return nil
	})
	return out, err
}

func ordinaryPath(path string, directory bool) bool {
	info, err := os.Lstat(path)
	return err == nil && (directory && info.IsDir() || !directory && info.Mode().IsRegular())
}

func dashboardStateBytes(path string) ([]byte, error) {
	if !ordinaryPath(path, false) {
		return nil, errors.New("dashboard state unavailable")
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, dashboardStateLimit+1))
	if err != nil || len(data) > dashboardStateLimit {
		return nil, errors.New("dashboard state exceeds read budget")
	}
	return data, nil
}

func dashboardGitDir(path string) (string, error) {
	cmd := exec.Command("git", "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir")
	cmd.Dir = path
	output, err := cmd.Output()
	lines := strings.Split(strings.TrimSuffix(string(output), "\n"), "\n")
	if err != nil || len(lines) != 2 || lines[0] != path || !filepath.IsAbs(lines[1]) {
		return "", fmt.Errorf("cannot verify dashboard Git scope")
	}
	return filepath.EvalSymlinks(lines[1])
}

func dashboardLinkedCheckout(path, commonDir string) bool {
	cmd := exec.Command("git", "rev-parse", "--absolute-git-dir")
	cmd.Dir = path
	output, err := cmd.Output()
	dir := strings.TrimSuffix(string(output), "\n")
	if err != nil || filepath.Dir(dir) != filepath.Join(commonDir, "worktrees") {
		return false
	}
	physical, err := filepath.EvalSymlinks(dir)
	if err != nil || physical != dir {
		return false
	}
	back, err := dashboardStateBytes(filepath.Join(dir, "gitdir"))
	return err == nil && strings.TrimSuffix(string(back), "\n") == filepath.Join(path, ".git")
}

func dashboardGitStatus(path string) string {
	// Do not invoke configurable content filter processes from the dashboard.
	filters := exec.Command("git", "config", "--name-only", "--get-regexp", `^filter\.`)
	filters.Dir = path
	var exit *exec.ExitError
	if err := filters.Run(); !errors.As(err, &exit) || exit.ExitCode() != 1 {
		return StatusUnverified
	}
	// Nested repositories are not probed by this command. Treat a gitlink
	// as unverified rather than reporting an available slot over hidden edits.
	if !dashboardHasNoGitlinks(path) {
		return StatusUnverified
	}
	cmd := exec.Command("git", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "--no-optional-locks", "status", "--porcelain", "--ignore-submodules=all", "--untracked-files=normal")
	cmd.Dir = path
	stdout, err := cmd.StdoutPipe()
	if err != nil || cmd.Start() != nil {
		return StatusUnverified
	}
	// Drain stdout without keeping filenames (or the entire status output).
	n, readErr := io.Copy(io.Discard, stdout)
	if err := cmd.Wait(); err != nil || readErr != nil {
		return StatusUnverified
	}
	if n != 0 {
		return StatusDirty
	}
	return StatusAvailable
}

func dashboardHasNoGitlinks(path string) bool {
	cmd := exec.Command("git", "-c", "core.fsmonitor=false", "--no-optional-locks", "ls-files", "--stage", "-z")
	cmd.Dir = path
	stdout, err := cmd.StdoutPipe()
	if err != nil || cmd.Start() != nil {
		return false
	}
	var gitlink bool
	r := bufio.NewReader(stdout)
	for {
		entry, err := r.ReadSlice(0)
		if err != nil {
			// A truncated or oversized index record is not a verified result.
			gitlink = gitlink || !errors.Is(err, io.EOF) || len(entry) != 0
			break
		}
		gitlink = gitlink || bytes.HasPrefix(entry, []byte("160000 "))
	}
	_ = stdout.Close()
	return cmd.Wait() == nil && !gitlink
}
