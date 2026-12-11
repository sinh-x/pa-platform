# Share PA skills with Claude Code and Pi

`pa sync` previews links for the skills listed in `skills/default-selection.yaml` in the selected PA configuration (usually the PAPC checkout). `pa sync --apply` creates the missing links to `skills/global/<name>` in that same checkout. There's no copy to drift: editing the shared skill affects what both runtimes load next time they read it.

```sh
pa sync          # preview; no profile files are changed
pa sync --apply  # create missing links after reviewing the preview
```

The default destinations are `~/.claude/skills` and `~/.pi/agent/skills`. The command honors `CLAUDE_CONFIG_DIR` and `PI_CODING_AGENT_DIR` when you select alternate profiles. Neither command changes hooks or permission settings, loads Claude plugins, nor modifies what a protected PA deployment receives.

A same-named personal skill or stale link stops the command before any links are created. Review the existing entry before moving it aside; PA does not remove or overwrite it. Other skills, including Claude's `synced` folder, are left alone. Re-running the command with the same source and destinations keeps existing correct links. Removing a name from the selection does not prune an existing link.

Start a fresh local Claude Code or Pi session after applying. In Pi, `/reload` can also refresh skill discovery. Keep the PAPC checkout at the linked location; moving it will leave dangling links, which the next preview reports as conflicts.
