# Read-only ticket guidance

Use this guide when the user asks how to inspect a PA ticket. Return the example
for the verified runtime and explain that it reads the named ticket without
changing it. Keep the `<ID>` placeholder in the example; do not substitute
unverified input. If the runtime or selected reference cannot be verified,
report what is unavailable and stop this
guidance route.

Stop at the explanation. A separate request to perform a read follows the
session's existing ticket access rules. This guide supplies neither a command
invocation nor permission to perform one. The broader `pa-ticket-workflow`
skill remains separate.

## Pi

`ppa ticket show <ID>`

## Claude Code

`cpa ticket show <ID>`

## Codex

`pa ticket show <ID>`
