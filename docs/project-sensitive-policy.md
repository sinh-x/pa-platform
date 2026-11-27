# Project-sensitive policy foundation

PAP-335 adds a PAP-owned policy journal and pattern/permission evaluator. **This
revision does not enable sensitive file reads, writes, edits or env commands.**
Existing path, content, execution and output guards remain authoritative. No rule
is created by installation, this document, a ticket, a chat answer or an
`APPROVED:` prefix. AgentKit changes are excluded by the implementation-session
scope decision; its installed guard is not disabled or bypassed.

## Native operator interface

The source PPA CLI supports:

```text
ppa sensitive-policy --help
ppa sensitive-policy status <registered-project-key> [original-request-id]
ppa sensitive-policy replace <registered-project-key> <expected-version> <request-id> <rules-json>
```

`status` is read-only and returns JSON with the resolved project identity, current
policy, optional original-request result and `effectsEnabled: false`. It does not
initialize missing state. The source command is not proof that the installed PPA
version supports it.

`replace` is available only outside a managed agent and its descendants, with an
interactive operator terminal. It displays the canonical project root, full
replacement, current version, persistence and future-file consequences. The
operator must type `REPLACE`. There is no `--yes`, approval token, stdin-pipe
confirmation or model-facing policy mutation tool. Cancellation preserves state.
Replacing the rule list performs add/edit/remove in one expected-version update;
`[]` removes all rules. This foundation explicitly warns before confirmation that
no file/command effect consumer is enabled. It must not be represented as a
working access grant.

Example proposal (not an active rule):

```json
[{"id":"test-env","pattern":"**/test.env","permissions":["read","write"]}]
```

Each replacement uses a durable request ID. Inspect the same project/request
after an uncertain result before repeating any effect. An identical request
returns its original historical result without another confirmation prompt,
not a claim that the result is still current. CLI replay JSON labels
`originalRequest`, `current` and `replayed: true`; original bytes are revalidated
and directory durability is reaffirmed before success. A request ID cannot name
a different intent; a stale version cannot
overwrite a winner. Sequence publication is immutable and no-clobber. There is no
automatic cleanup or recovery of corrupt/uncertain records.

## Pattern and permission semantics

Patterns are anchored relative to a separately authenticated worktree root.
`**/test.env` matches `test.env`, `backend/test.env`, `frontend/test.env` and deeper
matching paths, including future files. Backend is not special. Literal
`backend/test.env` remains narrower. Matching is case-sensitive. `*` and `?` do
not cross directory separators; `**` must be an entire directory component.
Absolute paths, empty/dot/traversal components, backslashes, negation, braces,
character classes, and explicit `.git`/`.pa` components are rejected.

`read` covers metadata, content acquisition subject to output filtering, and
qualified env consumption. `write` does not imply read. Content-inspecting edits
require both; overlapping matching rules may supply the permissions together.
Delete, rename, credential staging, arbitrary execution and unfiltered disclosure
are never implied. The membership evaluator returns `eligible`, **not** `allowed`:
callers still need native project/worktree authentication, current policy,
physical target binding and every independent guard. It does not inspect the
filesystem or certify symlink, inode, parent or worktree safety.

## Ownership and storage

The fixed native store is outside Git at
`~/.local/share/pa-platform/prepared-autonomy/project-sensitive-policy`, within an
existing protected authority-path class. Each canonical project identity has its
own hashed journal directory, capped at 1,000 immutable updates. The final slot
is reserved for full human removal so ordinary capacity exhaustion cannot strand
active rules. After that final empty state, the journal supports inspection and
original-request replay, not new replacements; extending capacity requires its
own reviewed owner change, never history deletion. Other projects do not share
the record primitive's per-directory count ceiling. Newly created
ancestor entries are directory-synchronized before durable success. Unreleased
flat-journal layouts are preserved and rejected, never silently migrated or
interpreted as empty policy. No environment or CLI store override is
supported. Policy history contains project identity, rules, sequence, previous
version and original request identity/hash, not file contents or credentials.
The journal reuses `ProtectedWorkflowStore` and its owner-only, single-link,
no-symlink, bounded immutable publication checks. Like that primitive, it assumes
a trusted same-UID storage owner; file modes are not a hostile same-UID sandbox.
Native fixture dependencies are test seams, not supported user/agent inputs, and
cannot override authentication at the production store root.

No TTL or one-use consumption is added. New inspections read the current journal
rather than a session cache. Replacement/removal does not undo in-flight effects.
Full admission/use/denial audit and ordering against effect start still require an
actual effect owner; a policy version alone proves neither execution nor UAT.

The interaction catalogue separately classifies PPA help/status as reads and
replacement as sensitive/operator-only, with no native/delegation/schema binding.
Semantic reconciliation renews only the changed core dispatcher hash and adds
explicit hashes for the new CLI/policy owner plus the reused operator-origin,
operator-terminal and immutable-store dependencies. Negative catalogue tests
reject downgrading replacement to read/native-supported or omitting it. This is
source reconciliation, not installed exposure, effect admission or approval.

## Remaining integration work

P1's Linux/Node probes are executable investigation, not feature acceptance:

```bash
node --test scripts/dev/project-sensitive-feasibility.test.mjs
node --import=tsx --test packages/pa-core/src/__tests__/project-sensitive-policy.test.ts
```

An inherited regular descriptor selects the opened inode after pathname
replacement and supports both Node env-option forms. It does not freeze
same-inode bytes. `O_NOFOLLOW` does not reject hardlinks. A pinned parent or a final
pre-effect identity check alone cannot prevent mutation of an object moved during
the operation. The probes preserve these counterexamples; passing them is not a
pass for the approved race-safety criteria.

Before enabling effects, the PAP security/runtime owner must qualify a binding
mechanism for the required read/write/create/overwrite and effective-cwd Node
operations. General shell execution is not a filesystem sandbox. No fallback to
another tool or guard disablement is permitted. Registered-worktree consumers,
all-operand admission, removal ordering, secret-free use audit, output protection,
independent review and separately authorized installed foreground qualification
remain unproven. Historical MVM incident root cause remains unconfirmed.

## Reopened binding design (proposal, not approved effect behavior)

Sinh explicitly requested reopening the binding design after the P1 findings.
The mechanism below addresses immutable env consumption, **not** namespace-safe
writes. It is a proposed continuation, not a new access rule or permission to
install a helper. Production effects remain disabled.

### Candidate read/consume route: sealed snapshot, not a regular source FD

1. The native PAP owner authenticates the canonical project and registered
   physical worktree. It classifies all path operands, resolves env-option values
   against the actual effective cwd, and rejects dynamic/unsupported invocation
   forms. No child starts while an operand is denied or unsupported.
2. Current human-approved read membership permits the private ingress owner to
   acquire bounded regular/single-link bytes through no-follow descriptors.
   Recheck source and parent association, inode, size, mode, owner, link count and
   nanosecond change metadata around the complete copy. Observed mutation aborts
   before child start. This step must preserve all non-overridable authority and
   output protections; it must not be exposed as a caller-selected bypass flag.
3. The effect owner creates an anonymous Linux memfd, copies exactly the checked
   bytes and installs **WRITE + GROW + SHRINK + SEAL** seals. Verify all seals
   before child start. `F_SEAL_FUTURE_WRITE` alone is insufficient because
   pre-existing writable mappings can still change bytes. A missing primitive,
   failed seal or failed source revalidation returns unsupported/denied, not a
   regular-file fallback. Do not put the snapshot in a named spill file.
4. Recheck/record admission against the current native policy. A proposed shared
   ordered admission/removal journal must settle which version admitted the
   operation; a cache or a check immediately before spawn is not sufficient to
   establish that ordering. A committed admission before removal is in-flight;
   removal rejects subsequent admissions and cannot pretend to undo the former.
5. Only the separately admitted executable/argv/cwd may receive inherited sealed
   FDs. Rewrite each parsed env value to its own inherited descriptor, preserving
   Node's option order and env precedence. The native owner must also qualify
   environment-driven Node behavior such as `NODE_OPTIONS`, cancellation, FD
   lifetime/closure, startup errors, all-operand failure and output filtering.
   A model-supplied `allowed` field, descriptor spelling or helper command is not
   native authority. A helper must have a pinned maintained build and private
   transport; the Python probe below is not that helper.

The new inert Python/Node probe demonstrates 24 assertions within one Node test:
root/backend/deep-nested selection, both option forms, actual cwd, unchanged
snapshot consumption after source overwrite/replacement, kernel rejection of
writes/growth/shrink/seal changes through original/duplicate/reopened descriptors,
multiple-env-file precedence, process-env priority and literal argument retention.
It never prints fixture values. It deliberately sets
`productionBindingQualified: false`: source ingress, current-policy admission,
real guards, Node option safety and the installed foreground flow are not tested
by this mechanism probe. Run it through the existing feasibility test command.

### Mutation disposition: still unresolved, not solved by sealing

Sealing freezes input bytes; it does not freeze a pathname or directory namespace.
Opening with `O_NOFOLLOW`, holding a parent FD and checking an inode before a
write do not atomically condition that write on continued pathname association.
The deterministic P1 counterexamples remain required negative evidence.

The P1 namespace probes use private disposable Linux fixtures and deterministic
ordering (no timing-dependent race or real env file). A passing counterexample
means the proposed mechanism **failed to prevent** the forbidden effect:

| Attempted invariant | Observed counterexample |
| --- | --- |
| Exclusive advisory `flock` on both file and parent | A second process cannot acquire either lock, but can still modify the inode and rename the parent without cooperating. |
| Check destination identity, then `RENAME_EXCHANGE` | The exchange changes the replacement occupant's pathname association before inspection of the exchanged-out inode can report the mismatch. |
| Pin parent and publish with `RENAME_NOREPLACE` | An existing leaf is preserved with `EEXIST`, but a new leaf can still be published in a displaced parent. |

These tests require Linux, Python, and a libc/filesystem supporting the tested
`renameat2` modes. An unsupported primitive is not a passing result. A file lease
likewise addresses conflicting opens/truncation, not exclusive control of every
ancestor directory entry. Checking after mutation or attempting rollback is not
prevention. No such mechanism is selected as a repair for the current guarantee.

Two materially different directions need security-owner investigation and an
exact scope decision before implementation:

- **Retain the original pathname-race guarantee.** Qualify an enforceable native
  namespace/serialization owner that covers every relevant mutation during the
  effect, with an explicit supported concurrency boundary. A cooperative mutex
  is insufficient against uncoordinated renames; file modes and a read-only
  mount in one process are not proof of exclusion from another writer. Stronger
  isolation may require runtime/host changes and separately authorized rollout.
- **Revise the contract explicitly.** A separately reviewed object-bound or
  staged-proposal workflow could have different guarantees, but is not the
  approved pathname-bound automatic write/edit/create behavior. Do not silently
  substitute it, call post-effect detection prevention, or mark AC3/AC4 passed.

The PAP security/runtime owner must specify who has exclusive control of the
worktree root's association, affected ancestor entries and destination from
physical validation through effect. The contract must cover competing project
writers and alternate aliases, replace/link races, recovery after interruption,
and supported filesystems and mount boundaries. Before enabling anything, use
inert competing-process tests that show the competing mutation is prevented or
that the original effect is denied before changing an unintended location. A PA
lease or journal lock alone orders participating actors, not such filesystem
operations. No enforceable owner with this invariant is established here.

### Active guard compatibility: source inventory is not runtime qualification

- PPA's shared classifier and Pi's tool-call and direct execute checks deny
  protected paths independently of policy membership. Pi's reader also checks
  candidate spellings and physical paths before acquisition, rechecks stability,
  and performs the complete local content scan before pagination. The current
  ordinary source reader intentionally supports some logical aliases; it does
  not itself establish the stricter authenticated worktree boundary for this
  feature. Reuse suitable mechanics, not ordinary read admission as a grant.
- Pi's guarded bash tool rechecks the original call, then filters local output
  before delivery or spill. The current safety classifier is not a native parser
  binding every Node env option to the child's trusted effective cwd. Feeding a
  manually preselected sealed descriptor to Node is not evidence of that parser,
  all-operand admission, correct guard composition or filtered publication.
- PAP-348 added first-party packaged security defaults on `develop`. PAP-351's
  maintained source regression and retirement runbook address known AgentKit
  selectors, not live discovery, reconciliation of already-loaded processes or
  host migration. Ordinary profiles retain extension discovery. PAP-351's
  repository integration does not establish a compatible active guard or prove
  retirement on the supported host. A PAP-side allow decision does not override
  another guard's denial.

The PAP/Pi runtime and host/profile owners must identify the actual maintained
and loaded guards on each supported route and demonstrate compatibility with the
native effect owner. If qualification targets a reconciled, PA-only host under
PAP-351 instead of r2's two-guard route, document the exact supported-route and
acceptance change for Sinh's decision. Do not disable an active guard, use a
protected explicit-only launch as a substitute for ordinary coverage, or assume
that another ticket's status proves migration.

**P1 disposition:** investigation recorded; no qualified mutation mechanism or
active-guard contract. PAP security/runtime must qualify both with the applicable
owners, or submit a distinct revised requirements and acceptance subject to Sinh.
P2 admission and P3 consumers remain dependent; effects remain disabled. This
finding does not rule out a separately qualified namespace owner or select a
narrower feature. The provisional estimate has no qualified implementation basis
yet; re-size after the contract and host boundary are decided.

### Mechanism references

Read during the reopening; documentation is not installed verification:

- [Linux memfd creation and lifetime](https://man7.org/linux/man-pages/man2/memfd_create.2.html)
- [Linux file-sealing semantics](https://man7.org/linux/man-pages/man2/F_ADD_SEALS.2const.html)
- [Linux rename and renameat2 semantics](https://man7.org/linux/man-pages/man2/rename.2.html)
- [Linux advisory flock semantics](https://man7.org/linux/man-pages/man2/flock.2.html)
- [Linux file lease semantics](https://man7.org/linux/man-pages/man2/F_SETLEASE.2const.html)
