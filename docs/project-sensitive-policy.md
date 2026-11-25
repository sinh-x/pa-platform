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
returns its original historical result, not a claim that the result is still
current. A request ID cannot name a different intent; a stale version cannot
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
existing protected authority-path class. No environment or CLI store override is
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
