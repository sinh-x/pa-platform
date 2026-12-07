# Named evidence workspaces (PPA)

Named workspaces locate existing private evidence. They do not produce or move artifacts, open folders, grant file access, or alter the PA deployment, ticket, or Treehouse lifecycle.

## Configuration contract for PAPC-119 (legacy locator)

The selected PAPC checkout supplies committed `config.yaml`. The examples below show only the new fields and are not a live mapping. Add assignments to the existing full repository records:

```yaml
evidence_workspaces:
  shared: { locator: projects/shared }
  independent: { locator: projects/independent }
repos:
  alpha: { path: /example/repos/alpha, evidenceWorkspace: shared }
  beta: { path: /example/repos/beta, evidenceWorkspace: shared }
  gamma: { path: /example/repos/gamma, evidenceWorkspace: independent }
  delta: { path: /example/repos/delta }
```

A workspace ID starts with a lowercase letter, contains lowercase ASCII letters, digits and hyphens, and is at most 64 characters. A locator is a slash-separated relative directory name: each component starts with an ASCII letter or digit, can contain ASCII letters, digits, dots, underscores and hyphens, and cannot end in a dot. Limits are 64 definitions, 16 locator components, 128 characters per component, and 512 per locator. Duplicate keys, undefined IDs, same/nested destinations under different IDs, and workspace fields supplied from the wrong config source are refused. A shared ID is an assignment, not cross-repository authority.

Only the operator-local PA `config.yaml` supplies the top-level `evidence_workspace_root` (an exact absolute path). It is not copied into repository records and has no default or inference. Use existing owner-private directories on a supported Linux filesystem; from the configured root down, directories must be readable and searchable by the owner without group/other access. Symlinks, unproven mount identity, and overlap with checkouts, Git metadata, or protected PA locations are refused. Changes in observed evidence during the check are not verified. The check does not create storage.

Pair the exact PAP and PAPC candidates and exercise the shared, distinct, and unassigned cases before adopting real assignments. Source fixture results do not replace packaged qualification or operator acceptance.

## Absolute definition for the native Pi lookup (PAP-396)

In selected, committed PAPC `config.yaml`, a definition may instead use exactly one `path` field:

```yaml
evidence_workspaces:
  shared: { path: /example/private/evidence }
```

Keep `repos.<repo>.evidenceWorkspace: shared` on each independently registered repository. A definition cannot mix `path` and `locator`. The path must be an exact absolute physical directory, owned by the runtime user and not accessible to group or other users. The directory verifier rejects aliases, unsafe mounts and overlap with other configured destinations, checkouts or protected PA locations. No operator-local root is needed for an absolute definition. This does not provision storage or grant access.

`pa_evidence_workspace` takes an empty object (`{}`). It derives the current Pi session and the canonical repository and physical worktree from native launch evidence. An exact linked selection must still match the ticket, Git branch/HEAD and live Treehouse lease. There is no input to select another target and no use of `.local/project-workspace.json`. Locator-only configurations do not produce a native path. Any subsequent file read still uses the regular file rules.

**Availability:** the selected PPA foreground host can deliver `{"status":"available","path":"/example/private/evidence"}` to the current model on a qualified OpenAI Chat Completions transport (`openai-completions`, over HTTPS or local loopback). This includes the `openai`/`openai-codex` provider IDs only when they use that transport; Codex Responses and other transports are not qualified. Other hosts or restricted sessions may return `{"status":"unavailable"}` or omit the tool. No CLI or environment flag can bypass admission.

The host places the path in one provider request after re-verifying the session, selected configuration and workspace. It does not put the path in Pi session history or the tool result on the terminal. For a path-bearing `read` in the corresponding model response, the host displays a private reference and resolves it only inside the existing guarded reader. Other path-bearing tool calls are withheld. Replies after lookup are buffered for projection rather than forwarding raw streaming fragments. Request a fresh lookup when the model needs the location again. The model provider is a recipient; this is not a guarantee about provider retention or a defense against deliberate re-encoding by the recipient.

Qualify the exact packaged runtime on synthetic values before adopting real PAPC paths. The packaged check should see the path in the admitted model request, an allowed index read, denial of a forbidden child, and no workspace canary in the terminal capture, logs, activity, later tool arguments or session export. An automated packaged result is separate from human UAT.

## Check a legacy locator assignment

From the physical canonical checkout root, run `ppa evidence-workspace check`. From the exact linked checkout root, use `ppa evidence-workspace check --ticket ID`, replacing `ID` with its exact ticket ID. The check matches the registered checkout, materialized branch and recorded HEAD, and existing Treehouse lease. It never selects or allocates another checkout.

The same redacted output applies on local and headless hosts: stdout and exit 0 for verified; stderr and exit 1 for unassigned or refused; stderr and exit 2 for unsupported syntax. There is no path-output or Open mode. A successful check is a point-in-time observation, not a file-access decision.

### Reconcile a legacy marker explicitly

If an opted-in repository has `.local/project-workspace.json` in the canonical or requesting checkout, or the check cannot establish its absence, the check refuses. Ask the project owner to review the old setup and reconcile it separately before retrying. PPA never reads the marker's contents, imports it as a mapping, changes it, or falls back to it. Unassigned repositories and existing project-owned legacy routes are unchanged.
