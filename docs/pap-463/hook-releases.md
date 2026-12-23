# PAPC hook releases for tracked sessions

PA starts tracked sessions and supervises their hooks. PAPC supplies the tool
check. A release owner decides which PAPC release an installation may run.
This page is for that owner and for operators who move to these hooks.

**Status:** the code and isolated trials exist. No release is approved for
daily use, and no real AI host is qualified. See [qualification](qualification.md).

## What changes for an operator

| Before | Now |
| --- | --- |
| PA hooks were built into each launch | Hooks load only from the release that the installation selects |
| No setting named a hook source | The package names one authority directory at build time |
| A missing hook source was not possible | The session starts with native permissions and one warning |
| Codex startup display needed `PA_RUN_SESSION_START=1` | It is on when the release supports it. `PA_RUN_SESSION_START=0` turns it off |

**The default package selects no authority.** After an update to such a
package, tracked sessions run without the PA tool check, activity tracking and
context views. PA says so before the session starts. Select a release first if
you depend on those features.

The settings `PA_RUN_CONTEXT`, `PA_RUN_UTILITIES`, `PA_RUN_TOOLS`,
`PA_RUN_EDITORS` and `CLAUDE_CODE_ENABLE_TODO_TOOLS` keep their meaning. No
setting for one launch removes only the tool check. The full list is in
[inventory.json](inventory.json).

The Pi lifecycle rows list the handlers PA registers for tracked tasks and
views. Each utility has its own row for each event it handles. Optional
editors forward events chosen by the bundled vendor factories. The inventory
covers their build and launch switches and excludes vendor callbacks.

## How a release is selected

Three independent facts must agree at launch.

1. The installed package names the authority directory and its purpose. No
   argument, environment value, profile or project can change this.
2. The authority ledger selects one release and lists its approved digest,
   reviewed scope and any withdrawal.
3. The release record names each PAPC file and each PA file by SHA-256. PA
   checks the record, then its own files, then the PAPC files. Only then can a
   hook be imported.

A running session keeps the release it started with. A background session
hands that exact release to its supervisor once. Each tool check reads the
ledger again, so a withdrawal also reaches running sessions.

The authority directory and every parent must belong to root or the account
that starts PA. Other accounts must not be able to write there. These checks
detect mistakes and changes by other accounts. They cannot stop a program that
already runs as the same account.

## Set up an authority

Run these commands from a built PA checkout, as the account that starts PA.
Replace the example paths.

```sh
node scripts/release/hook-release.mjs init --authority /srv/pa-hooks --purpose installation
```

For Nix, build the package with that directory. The value is a string, not a
Nix path.

```nix
pa-platform.lib.mkPaPlatform system {
  hookInstallation = { authority = "/srv/pa-hooks"; purpose = "installation"; };
}
```

For a separate local copy of the built packages, run `locate` with
`--packages`, `--authority` and `--purpose`. A rebuild changes the PA files, so
it needs a new release record. Do not point a development checkout at a daily authority.

## Publish a release

1. **Compare the PAPC files** with the independent list in
   `nix/pap-463/papc-d02.json`.

   ```sh
   node scripts/release/hook-release.mjs compare --closure <PAPC folder>
   ```

   `mkPapcHooks system archive` makes the same comparison during a Nix build.
2. **Write the release record.** Name every installed PA packages folder that
   may use it. A Nix folder is `<output>/share/pa-platform/packages`.

   ```sh
   node scripts/release/hook-release.mjs candidate --closure <PAPC folder> \
     --packages <PA packages> --generation 2027-01-a --origin <source commit> --out record.json
   ```

   This grants nothing. It prints the record digest and the scope digest.
3. **Review and decide.** The release owner writes the decision by hand:

   ```json
   { "schema": "pa-hook-decision/v1", "decision": "approved", "purpose": "installation",
     "owner": "<release owner>", "record": "<record digest>", "capabilities": "<scope digest>" }
   ```

   Add `capabilities` only after a feature review. It is needed for the first
   release and whenever the scope changes. The scope covers the PAPC routes and
   everything each module imports or can reach. The tool computes it from the
   code, so a label cannot hide a new import.
4. **Publish, then activate.** Publishing copies the files into the authority.
   Only activation changes new launches.

   ```sh
   node scripts/release/hook-release.mjs publish --authority /srv/pa-hooks \
     --closure <PAPC folder> --record record.json --decision decision.json
   node scripts/release/hook-release.mjs activate --authority /srv/pa-hooks --generation 2027-01-a
   ```

A routine PAPC change with the same scope needs steps 1 to 4 but no PA build
and no new native hook definition. **A new PA build needs a new release record**,
because the PA files or their Nix path changed. Publish and activate that
record before you switch the package. One record can name both packages.

## Withdraw, roll back and remove

| Goal | Command | Effect |
| --- | --- | --- |
| Return to an earlier release | `activate --generation <earlier>` | New launches use it. Running sessions keep theirs |
| Stop an unsafe release | `withdraw --generation <name>` | Running sessions that use it block checked tool calls. It cannot be selected again, even under a new name |
| Run without PAPC hooks | `activate --generation none` | New launches start with native permissions and a warning |
| Delete an old release | `retire --generation <name>` | Refused while the release is selected, or until every session that used it is proven to have ended |
| See the current state | `status` | Changes nothing |

Withdraw first, then activate the earlier release. There is no command to undo
a withdrawal. Correct the code and publish a new release.

A withdrawal stops tool checks but deletes nothing. The files stay until
`retire` succeeds.

### When `retire` refuses

Each session saves a reference file under `leases/`. A normal end removes it.
After a crash, `retire` removes it only with proof that the process ended:

* the computer has restarted since
* the process no longer exists
* its number now belongs to a process with another start time

Anything else keeps the release. Examples are an unreadable or damaged file,
missing process details, an unfinished background start and a session inside
another container or sandbox. A damaged file can belong to any release, so it
blocks every `retire`.

1. Run `status`. `sessions` counts the references that keep a release.
   `unconfirmed` names the files that PA could not match to a process.
2. End the sessions that still run. Run `retire` again from a normal shell of
   the account that starts PA, outside any sandbox.
3. Remove an unconfirmed file by hand only if you know that its session or
   background start has ended. PA cannot check this for you.

Keep the authority on a local disk of one computer. Another computer has its
own restart history, so `retire` would treat its sessions as ended.

### Keep the earlier PA package

The authority keeps the PAPC files. **It does not keep the PA package.** A
running session still reads PA hook files from the package it started with.
If they are gone, a host can run a tool without the PA check.

Nix often protects a package while a process mentions its path. PA does not
arrange this, so do not rely on it. Before you switch packages, keep the old
output with one of these:

* the earlier profile or system generation. Do not delete old generations yet
* your own link, for example
  `nix-store --realise <old output> --add-root <folder>/pa-before-update`

Remove it, and only then collect garbage, after every session that started from
the old package has ended. This includes background sessions. One release
record can name both packages, so `sessions: 0` for a release is enough only if
no newer package uses that release. PA never creates or removes these links.
A local copy needs the same care. Do not rebuild or delete it during a session.

To roll back PA itself, install the earlier package. A package from before this
change ignores the authority. Keep the authority until no session uses it.

## Move existing settings

* **Former startup opt-in.** Remove `PA_RUN_SESSION_START=1`. It has no extra
  effect now. Set it to `0` to wait for the first task.
* **Codex hook entries.** Keep one PA entry for `SessionStart` and one for
  `PreToolUse`. Codex can ask for review again when a store path or command
  changes. PA never edits or trusts these entries. Review them in `/hooks`.
  A PAPC-only release leaves the command unchanged.
* **Claude Code hook entries.** PA supplies them for each launch. Remove PA
  entries that you added to a saved Claude Code settings file.
* **Pi extensions.** PA adds its two extensions for each launch. Remove a saved
  copy of either from your Pi settings.
* **Repeated entries.** Check JSON hook files that you name:

  ```sh
  node scripts/release/hook-release.mjs duplicates --config ~/.codex/hooks.json
  ```

  This reads only those files. It cannot see TOML settings, managed settings or
  other layers. Treat a host as unqualified if a second registration cannot be
  ruled out.

Sessions that started before the update still need their package. End them
normally before you [remove it](#keep-the-earlier-pa-package).

## Warnings and what to do

| You see | Meaning | Next step |
| --- | --- | --- |
| Ask the PAPC installation owner | No release is selected, eligible or supported for this route | Run `status`, then activate an eligible release |
| Ask the PA integration owner | The authority, record or PA files could not be verified | Compare the installed package with the record. Publish a record for the current PA build |
| Ask the PA adapter owner | A PA adapter is missing or two registrations conflict | Correct the registration before a new launch |
| Only the tool check is unavailable | A PAPC file changed or is missing | Restore the exact file, or publish a checked release |
| A tool call is blocked in a running session | The check refused it, ran out of time or lost its release | Read the reason. If the release was withdrawn, end the session and start a new one |

An unsupported runtime version is not detected by a version list. Its missing
events reduce features or block calls. Check the version against the
[qualification record](qualification.md) before you rely on a hook.

## Optional AXI commands

`gh-axi`, `chrome-devtools-axi`, `quota-axi` and `lavish-axi` are separate
package choices. All four are off by default and none belongs to a hook
release. Selecting one does not approve a hook, and a hook release does not
select one.
