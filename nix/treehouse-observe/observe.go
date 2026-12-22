package pool

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"

	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/BurntSushi/toml"
	"github.com/kunchenguid/treehouse/v3/internal/config"
	"github.com/kunchenguid/treehouse/v3/internal/vcs"
)

const (
	poolFailure = "POOL_UNVERIFIED"
	changed     = "STATE_CHANGED"
	invisible   = "VISIBILITY_UNKNOWN"
	budget      = "LOCK_BUDGET"
	limit       = 1 << 20
)

type observation struct {
	Schema   string         `json:"schema"`
	Source   string         `json:"sourceVersion"`
	Repo     string         `json:"canonicalRepo"`
	Pool     string         `json:"canonicalPool"`
	Complete bool           `json:"complete"`
	Identity string         `json:"snapshotIdentity"`
	Slots    []observedSlot `json:"slots"`
	Held     int64          `json:"lockHeldNs"`
	Verified bool           `json:"visibilityScopeVerified"`
	Scope    string         `json:"visibilityScopeId"`
}
type observedSlot struct {
	evidence  string   // compared within a sample, hashed into snapshotIdentity
	Name      string   `json:"name"`
	Path      string   `json:"path"`
	Checkout  string   `json:"checkoutIdentity"`
	State     string   `json:"state"`
	Leased    bool     `json:"leased"`
	LeaseID   string   `json:"leaseId,omitempty"`
	Holder    string   `json:"holder,omitempty"`
	Owner     string   `json:"ownerState"`
	Coverage  string   `json:"processCoverage"`
	Count     int      `json:"processCount"`
	Attention []string `json:"attention"`
}

func ObserveJSON(args []string) ([]byte, int) {
	code := poolFailure
	if len(args) == 1 && args[0] == "--json" {
		var result observation
		result, code = observe(nil, time.Now, "/proc")
		if code == "" {
			data, err := json.Marshal(result)
			if err == nil && len(data) <= limit {
				return data, 0
			}
			code = poolFailure
		}
	}
	return []byte(`{"schema":"pa-treehouse-refusal/v1","code":"` + code + `"}`), 2
}

func cleanText(s string) bool {
	return utf8.ValidString(s) && strings.TrimSpace(s) != "" && strings.IndexFunc(s, unicode.IsControl) < 0
}
func hashObservation(v any) string {
	b, _ := json.Marshal(v)
	return fmt.Sprintf("%x", sha256.Sum256(b))
}
func absent(path string) bool { _, err := os.Lstat(path); return os.IsNotExist(err) }

type boundedOutput struct{ buf bytes.Buffer }

func (b *boundedOutput) Write(p []byte) (int, error) {
	if len(p) > limit-b.buf.Len() {
		return 0, fmt.Errorf("Git output limit")
	}
	return b.buf.Write(p)
}

// Git runs only at the primary repository. Never ask a slot to resolve its own identity.
func gitRead(repo string, args ...string) (string, bool) {
	cmd := exec.Command("git", append([]string{"-C", repo, "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "protocol.allow=never"}, args...)...)
	cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "LC_ALL=C", "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null", "GIT_OPTIONAL_LOCKS=0", "GIT_NO_LAZY_FETCH=1", "GIT_TERMINAL_PROMPT=0"}
	var out, errOut boundedOutput
	cmd.Stdout = &out
	cmd.Stderr = &errOut
	err := cmd.Run()
	return out.buf.String(), err == nil && errOut.buf.Len() == 0 && utf8.Valid(out.buf.Bytes())
}

func resolveObservation() (string, string, bool) {
	repo, err := os.Getwd()
	home, e := os.UserHomeDir()
	common := filepath.Join(repo, ".git")
	if err != nil || e != nil || !physicalDir(repo) || !physicalDir(home) || !physicalDir(common) || !absent(filepath.Join(repo, ".jj")) {
		return "", "", false
	}
	// Match config.Load precedence without warnings, silent stat failures or hooks.
	cfg := config.DefaultConfig()
	for _, p := range []string{filepath.Join(home, ".config/treehouse/config.toml"), filepath.Join(repo, "treehouse.toml")} {
		if absent(p) {
			continue
		}
		b, _, ok := readObserved(p, limit)
		cfg = config.DefaultConfig()
		if !ok {
			return "", "", false
		}
		if _, err := toml.Decode(string(b), &cfg); err != nil {
			return "", "", false
		}
	}
	root := config.ResolveRoot("", cfg)
	if root == ".." || strings.HasPrefix(root, "../") || strings.Contains(root, "$") || root != "" && filepath.Clean(root) != root {
		return "", "", false
	}
	base, err := config.ResolvePoolRoot(repo, root)
	if err != nil || !physicalDir(base) {
		return "", "", false
	}
	if _, _, ok := readObserved(filepath.Join(common, "config"), limit); !ok {
		return "", "", false
	}
	raw, ok := gitRead(repo, "config", "--local", "--no-includes", "-z", "--list")
	if !ok {
		return "", "", false
	}
	origin := ""
	for _, line := range strings.Split(strings.TrimSuffix(raw, "\x00"), "\x00") {
		k, v, _ := strings.Cut(line, "\n")
		key := strings.ToLower(k)
		if strings.HasPrefix(key, "include") || strings.HasPrefix(key, "url.") || key == "extensions.worktreeconfig" || key == "core.worktree" {
			return "", "", false
		}
		if key == "remote.origin.url" {
			if k != "remote.origin.url" || origin != "" || !cleanText(v) || v != strings.TrimSpace(v) {
				return "", "", false
			}
			origin = v
		}
	}
	top, ok := gitRead(repo, "rev-parse", "--show-toplevel", "--absolute-git-dir")
	if !ok || top != repo+"\n"+common+"\n" || !absent(filepath.Join(common, "commondir")) {
		return "", "", false
	}
	remotes, ok := gitRead(repo, "remote")
	if !ok {
		return "", "", false
	}
	input := repo
	if origin != "" {
		url, ok := gitRead(repo, "remote", "get-url", "origin")
		if !ok || url != origin+"\n" {
			return "", "", false
		}
		input = origin
	} else if strings.Contains("\n"+remotes, "\norigin\n") || !absent(filepath.Join(common, "remotes", "origin")) || !absent(filepath.Join(common, "branches", "origin")) {
		return "", "", false
	}
	pool := filepath.Join(base, filepath.Base(repo)+"-"+vcs.ShortHash(input))
	return repo, pool, physicalDir(pool)
}

var slotNumber = regexp.MustCompile(`^[1-9][0-9]*$`)

func inventory(repo, pool string, s sample) ([]observedSlot, bool) {
	var state State
	if !utf8.Valid(s.Data) || json.Unmarshal(s.Data, &state) != nil || state.Version != stateVersion || state.Worktrees == nil {
		return nil, false
	}
	// Accept the pinned writer's encoding only. Round-trip rejects duplicate,
	// case-folded, unknown and explicitly empty optional fields, even nested ones.
	var compact bytes.Buffer
	canonical, err := json.Marshal(state)
	if err != nil || json.Compact(&compact, s.Data) != nil || !bytes.Equal(compact.Bytes(), canonical) {
		return nil, false
	}
	names := map[string]bool{}
	leases := map[string]bool{}
	paths := map[string]bool{}
	slots := []observedSlot{}
	for _, w := range state.Worktrees {
		if !validSeedInventoryDigest(s.Key, w) || w.SeedBackend == "jj" || w.Destroying || w.RecoveryError != "" || w.RecoveryReason != "" || w.CreatedAt.IsZero() || w.OwnerPID < 0 || w.OwnerStartedAt < 0 || (w.OwnerPID == 0) != (w.OwnerStartedAt == 0) {
			return nil, false
		}
		if !slotNumber.MatchString(w.Name) || names[w.Name] || paths[w.Path] || filepath.Dir(w.Path) != filepath.Join(pool, w.Name) || !physicalDir(w.Path) {
			return nil, false
		}
		names[w.Name] = true
		paths[w.Path] = true
		row := observedSlot{Name: w.Name, Path: w.Path, State: StatusAvailable, Owner: "none", Leased: w.Leased, Coverage: "complete", Attention: []string{}}
		if w.Leased {
			if !cleanText(w.LeaseID) || !cleanText(w.LeaseHolder) || leases[w.LeaseID] || w.LeasedAt.IsZero() || w.LeaseHolder == RecoveredLeaseHolder || w.LeaseHolder == acquisitionIncompleteLeaseHolder {
				return nil, false
			}
			leases[w.LeaseID] = true
			row.State = StatusLeased
			row.LeaseID = w.LeaseID
			row.Holder = w.LeaseHolder
		} else if w.LeaseID != "" || w.LeaseHolder != "" || !w.LeasedAt.IsZero() {
			return nil, false
		}
		if w.OwnerPID != 0 {
			row.Owner = "reserved"
			row.State = StatusUnverified
		}
		if !authenticate(repo, &row) {
			return nil, false
		}
		slots = append(slots, row)
	}
	entries, err := os.ReadDir(pool)
	if err != nil {
		return nil, false
	}
	for _, entry := range entries {
		p := filepath.Join(pool, entry.Name())
		if p == lockFilePath(pool) || p == stateFilePath(pool) || p == stateKeyPath(pool) {
			continue
		}
		if !names[entry.Name()] || !entry.IsDir() {
			return nil, false
		}
		nested, err := os.ReadDir(p)
		if err != nil || len(nested) != 1 || !nested[0].IsDir() || !paths[filepath.Join(p, nested[0].Name())] {
			return nil, false
		}
	}
	registered, ok := gitRead(repo, "worktree", "list", "--porcelain", "-z")
	if !ok {
		return nil, false
	}
	for _, field := range strings.Split(registered, "\x00") {
		if p, found := strings.CutPrefix(field, "worktree "); found && strings.HasPrefix(p, pool+"/") {
			if !paths[p] {
				return nil, false
			}
			delete(paths, p)
		}
	}
	return slots, len(paths) == 0
}

var headSyntax = regexp.MustCompile(`^([0-9a-f]{40}|[0-9a-f]{64}|ref: refs/heads/[^[:space:][:cntrl:]]+)\n$`)

func authenticate(repo string, row *observedSlot) bool {
	marker := filepath.Join(row.Path, ".git")
	data, id, ok := readObserved(marker, 4096)
	admin := strings.TrimSuffix(strings.TrimPrefix(string(data), "gitdir: "), "\n")
	if !ok || string(data) != "gitdir: "+admin+"\n" || filepath.Dir(admin) != filepath.Join(repo, ".git/worktrees") || !physicalDir(admin) || !absent(filepath.Join(row.Path, ".jj")) {
		return false
	}
	back, bid, bok := readObserved(filepath.Join(admin, "gitdir"), 4096)
	common, cid, cok := readObserved(filepath.Join(admin, "commondir"), 4096)
	if !bok || !cok || string(back) != marker+"\n" || string(common) != "../..\n" {
		return false
	}
	for _, name := range []string{"locked", "HEAD.lock", "index.lock"} {
		if !absent(filepath.Join(admin, name)) {
			row.Attention = append(row.Attention, "LOCKED")
			row.State = StatusLocked
			break
		}
	}
	head, hid, ok := readObserved(filepath.Join(admin, "HEAD"), 4096)
	if !ok || !headSyntax.Match(head) {
		return false
	}
	ids := []string{identity(repo), identity(filepath.Join(repo, ".git")), identity(row.Path), identity(admin), admin, id, bid, cid, hid}
	stable := []string{directoryID(repo), directoryID(filepath.Join(repo, ".git")), directoryID(row.Path), directoryID(admin), admin, id, bid, cid}
	for _, id := range append(ids, stable...) {
		if id == "" {
			return false
		}
	}
	row.evidence = hashObservation(ids)
	row.Checkout = hashObservation(stable)
	return true
}

func observe(owner scopeOwner, now func() time.Time, proc string) (observation, string) {
	var empty observation
	repo, pool, ok := resolveObservation()
	if !ok {
		return empty, poolFailure
	}
	var held occupancy
	first, code := capture(pool, &held, now)
	if code != "" {
		return empty, code
	}
	slots, ok := inventory(repo, pool, first)
	if !ok {
		return empty, poolFailure
	}
	proof, ok := verifyScope(owner, slots)
	if !ok {
		return empty, invisible
	}
	counts, ok := scanProcesses(proc, slots)
	if !ok {
		return empty, invisible
	}
	r, p, ok := resolveObservation()
	if !ok {
		return empty, poolFailure
	}
	if r != repo || p != pool {
		return empty, changed
	}
	again, ok := inventory(repo, pool, first)
	if !ok {
		return empty, poolFailure
	}
	if !reflect.DeepEqual(slots, again) {
		return empty, changed
	}
	last, code := capture(pool, &held, now)
	if code != "" {
		return empty, code
	}
	if !reflect.DeepEqual(first, last) {
		return empty, changed
	}
	end, ok := verifyScope(owner, slots)
	if !ok || proof != end {
		return empty, invisible
	}
	evidence := []string{hashObservation(first)}
	for i, n := range counts {
		evidence = append(evidence, slots[i].evidence)
		slots[i].Count = n
		if n > 0 {
			slots[i].State = StatusInUse
		}
	}
	return observation{"pa-treehouse-observation/v1", "v3.1.8", repo, pool, true, hashObservation(evidence), slots, held.total.Nanoseconds(), true, proof.ID}, ""
}
