# Fish completions specific to the Pi adapter.
source (dirname (status filename))/pa-common.fish
__pa_complete_common ppa

complete -c ppa -n '__fish_seen_subcommand_from artifact; and test (count (commandline -opc)) -eq 2' -a 'render review' -d 'Artifact operation'
complete -c ppa -n '__fish_seen_subcommand_from artifact; and __fish_seen_subcommand_from review; and test (count (commandline -opc)) -eq 3' -a 'start status stop feedback' -d 'Owned review operation; prerequisites apply'
complete -c ppa -n '__fish_seen_subcommand_from artifact; and __fish_seen_subcommand_from review; and __fish_seen_subcommand_from start' -l manifest -r -d 'Absolute companion manifest'
complete -c ppa -n '__fish_seen_subcommand_from artifact; and __fish_seen_subcommand_from review; and __fish_seen_subcommand_from status stop feedback' -l session -r -d 'Opaque session ID (not a path or PID)'
complete -c ppa -n '__fish_seen_subcommand_from artifact; and __fish_seen_subcommand_from review; and __fish_seen_subcommand_from feedback' -l output -r -d 'Absolute feedback export target'
complete -c ppa -n '__fish_seen_subcommand_from artifact; and __fish_seen_subcommand_from review; and __fish_seen_subcommand_from feedback' -l timeout-ms -r -d 'Integer 0..30000 (default 1000)'
complete -c ppa -n __fish_use_subcommand -a profile -d 'Show what this runtime provides for a bare Builder'
complete -c ppa -n '__fish_seen_subcommand_from profile' -l json -d 'Output as JSON'
complete -c ppa -n __fish_use_subcommand -a pi -d 'Manage Pi package registration'
complete -c ppa -n '__fish_seen_subcommand_from pi; and not __fish_seen_subcommand_from setup status remove' -a 'setup status remove'
complete -c ppa -n '__fish_seen_subcommand_from pi; and __fish_seen_subcommand_from setup status remove' -l local -d 'Use project-local .pi settings'
complete -c ppa -f -n __pa_deploy_should_offer_options -a '--evaluate-deployment --team-model --agent-model --background --resume --autonomy --force' -d 'Deploy option'
complete -c ppa -f -n __pa_deploy_completing -l provider -d 'Pi provider override (openai/openai-codex)' -r -a 'openai openai-codex'
complete -c ppa -f -n __pa_deploy_completing -l model -d 'Model' -r -a 'gpt-6.1-sol openai/gpt-6.1-sol'
complete -c ppa -f -n __pa_deploy_completing -l team-model -d 'Deprecated model alias (PAP-147)' -r -a 'gpt-6.1-sol openai/gpt-6.1-sol'
complete -c ppa -f -n __pa_deploy_completing -l agent-model -d 'Unsupported per-agent model override (PAP-148)' -r
complete -c ppa -n __pa_deploy_completing -l background -d 'Run detached/headless'
complete -c ppa -n __pa_deploy_completing -l force -d 'Recover stale or malformed builder ownership evidence'
complete -c ppa -n __pa_deploy_completing -l ticket-worktree -d 'Select existing ticket worktree (non-builder; --ticket required)'
complete -c ppa -f -n __pa_deploy_completing -l repo -d 'Registered key or primary path; PPA omission may infer authenticated linked-worktree CWD' -r -a '(__pa_projects)'
complete -c ppa -f -n __pa_deploy_completing -l resume -d 'Resume from deployment ID' -r -a '(__pa_deployments)'
complete -c ppa -f -n __pa_deploy_completing -l autonomy -d 'Autonomy level' -r -a 'low medium high'
complete -c ppa -f -n '__fish_seen_subcommand_from deploy evaluate' -l evaluate-deployment -d 'Deployment to evaluate' -r -a '(__pa_deployments)'
complete -c ppa -n '__fish_seen_subcommand_from evaluate' -l background -d 'Run detached/headless'
complete -c ppa -f -n '__fish_seen_subcommand_from evaluate' -l provider -d 'Pi provider (openai/openai-codex)' -r -a 'openai openai-codex'
complete -c ppa -f -n '__fish_seen_subcommand_from evaluate' -l model -d 'Pi model (default gpt-6.1-sol)' -r -a 'gpt-6.1-sol openai/gpt-6.1-sol'
complete -c ppa -f -n '__fish_seen_subcommand_from evaluate' -l team-model -d 'Deprecated model alias (PAP-147)' -r

# Pi-only redacted named evidence workspace check
complete -c ppa -n __fish_use_subcommand -a evidence-workspace -d 'Verify a named evidence workspace assignment'
complete -c ppa -n '__fish_seen_subcommand_from evidence-workspace; and not __fish_seen_subcommand_from check' -f -a check
complete -c ppa -n '__fish_seen_subcommand_from evidence-workspace; and __fish_seen_subcommand_from check' -f -l ticket -r -d 'Exact ticket for the current linked checkout'

# Pi-only observational protected-review contract preflight
complete -c ppa -n __fish_use_subcommand -a review -d 'Protected review preflight'
complete -c ppa -n '__fish_seen_subcommand_from review; and not __fish_seen_subcommand_from artifact document; and not __fish_seen_subcommand_from preflight' -a preflight -d 'Static checks only; grants no authority'
complete -c ppa -n '__fish_seen_subcommand_from review; and not __fish_seen_subcommand_from artifact document; and __fish_seen_subcommand_from preflight' -l ticket -r -d 'Exact ticket ID'
complete -c ppa -n '__fish_seen_subcommand_from review; and not __fish_seen_subcommand_from artifact document; and __fish_seen_subcommand_from preflight' -l objective-file -r -d 'Versioned JSON objective file'
complete -c ppa -n '__fish_seen_subcommand_from review; and not __fish_seen_subcommand_from artifact document; and __fish_seen_subcommand_from preflight' -l json -d 'JSON report'

# Pi-only terminal no-start and selected startup gate reconciliation; no shell apply
complete -c ppa -n '__fish_seen_subcommand_from pi; and not __fish_seen_subcommand_from setup status remove preflight smoke-tools teardown-smoke reconcile-child reconcile-terminal reconcile-terminal-settlement inspect-recovery ticket-worktree' -a reconcile-terminal -d 'Inspect exact native no-start evidence'
complete -c ppa -n '__fish_seen_subcommand_from pi; and not __fish_seen_subcommand_from setup status remove preflight smoke-tools teardown-smoke reconcile-child reconcile-terminal reconcile-terminal-settlement inspect-recovery ticket-worktree' -a reconcile-terminal-settlement -d 'Inspect exact native pre-dispatch closure evidence'
complete -c ppa -n '__fish_seen_subcommand_from pi; and __fish_seen_subcommand_from reconcile-terminal reconcile-terminal-settlement' -l repo -r -d 'Exact registered repository key'
complete -c ppa -n '__fish_seen_subcommand_from pi; and __fish_seen_subcommand_from reconcile-terminal reconcile-terminal-settlement' -l ticket -r -d 'Exact ticket ID'
complete -c ppa -n '__fish_seen_subcommand_from pi; and __fish_seen_subcommand_from reconcile-terminal reconcile-terminal-settlement' -l deployment-id -r -d 'Exact terminal deployment ID'
complete -c ppa -n '__fish_seen_subcommand_from pi; and __fish_seen_subcommand_from reconcile-terminal reconcile-terminal-settlement' -l apply -d 'Native operator confirmation only; no shell apply'
complete -c ppa -n '__fish_seen_subcommand_from pi; and __fish_seen_subcommand_from reconcile-terminal reconcile-terminal-settlement' -l json -d 'Versioned non-secret result'
# Pi-only terminal child reconciliation; apply uses native in-session dispatch
complete -c ppa -n '__fish_seen_subcommand_from pi; and not __fish_seen_subcommand_from setup status remove preflight smoke-tools teardown-smoke reconcile-child reconcile-terminal reconcile-terminal-settlement inspect-recovery ticket-worktree' -a reconcile-child -d 'Inspect retained terminal child facts'
complete -c ppa -n '__fish_seen_subcommand_from pi; and __fish_seen_subcommand_from reconcile-child' -l parent-id -r -d 'Exact parent deployment ID'
complete -c ppa -n '__fish_seen_subcommand_from pi; and __fish_seen_subcommand_from reconcile-child' -l child-id -r -d 'Exact direct child deployment ID'
complete -c ppa -n '__fish_seen_subcommand_from pi; and __fish_seen_subcommand_from reconcile-child' -l ticket -r -d 'Exact ticket ID'
complete -c ppa -n '__fish_seen_subcommand_from pi; and __fish_seen_subcommand_from reconcile-child' -l apply -d 'Native foreground confirmation required; no shell apply'
complete -c ppa -n '__fish_seen_subcommand_from pi; and __fish_seen_subcommand_from reconcile-child' -l json -d 'Versioned redacted result'

# Pi-only read-only retained ticket recovery diagnosis; no apply route
complete -c ppa -n '__fish_seen_subcommand_from pi; and not __fish_seen_subcommand_from setup status remove preflight smoke-tools teardown-smoke reconcile-child reconcile-terminal reconcile-terminal-settlement inspect-recovery ticket-worktree' -a inspect-recovery -d 'Diagnose exact retained ticket claims; no recovery effects'
complete -c ppa -n '__fish_seen_subcommand_from pi; and __fish_seen_subcommand_from inspect-recovery' -l repo -r -d 'Exact registered repository key'
complete -c ppa -n '__fish_seen_subcommand_from pi; and __fish_seen_subcommand_from inspect-recovery' -l ticket -r -d 'Exact ticket ID'
complete -c ppa -n '__fish_seen_subcommand_from pi; and __fish_seen_subcommand_from inspect-recovery' -l deployment-id -r -d 'Exact terminal deployment ID'
complete -c ppa -n '__fish_seen_subcommand_from pi; and __fish_seen_subcommand_from inspect-recovery' -l json -d 'Versioned non-secret diagnosis'

# Pi-only existing ticket-worktree recovery workflow
complete -c ppa -n '__fish_seen_subcommand_from pi; and not __fish_seen_subcommand_from setup status remove preflight smoke-tools teardown-smoke reconcile-child reconcile-terminal reconcile-terminal-settlement inspect-recovery ticket-worktree' -a ticket-worktree -d 'Inspect HEAD and retained execution claims'
complete -c ppa -n '__fish_seen_subcommand_from pi; and __fish_seen_subcommand_from ticket-worktree; and not __fish_seen_subcommand_from inspect refresh-head' -a 'inspect refresh-head'
complete -c ppa -n '__fish_seen_subcommand_from pi; and __fish_seen_subcommand_from ticket-worktree' -l repo -r -d 'Exact registered repository key'
complete -c ppa -n '__fish_seen_subcommand_from pi; and __fish_seen_subcommand_from ticket-worktree' -l ticket -r -d 'Exact ticket ID'
complete -c ppa -n '__fish_seen_subcommand_from pi; and __fish_seen_subcommand_from ticket-worktree; and __fish_seen_subcommand_from refresh-head' -l expected-observation -r -d 'Exact inspect digest; ticket metadata only'
complete -c ppa -n '__fish_seen_subcommand_from pi; and __fish_seen_subcommand_from ticket-worktree' -l json -d 'Versioned non-secret result'

# Pi-only native Manager status; no runtime or capacity effects
complete -c ppa -n '__fish_seen_subcommand_from pi; and not __fish_seen_subcommand_from setup status remove preflight smoke-tools teardown-smoke reconcile-child reconcile-terminal reconcile-terminal-settlement inspect-recovery ticket-worktree builder-manager' -a builder-manager -d 'Inspect Builder Manager coordination'
complete -c ppa -n '__fish_seen_subcommand_from builder-manager; and not __fish_seen_subcommand_from status startup' -f -a 'status startup'
complete -c ppa -n '__fish_seen_subcommand_from builder-manager; and __fish_seen_subcommand_from startup' -l deployment -r -d 'Original deployment ID'
complete -c ppa -n '__fish_seen_subcommand_from builder-manager; and __fish_seen_subcommand_from startup' -l json -d 'Versioned redacted startup evidence'
complete -c ppa -n '__fish_seen_subcommand_from builder-manager; and __fish_seen_subcommand_from status' -l repo -r -d 'Exact registered repository key'
complete -c ppa -n '__fish_seen_subcommand_from builder-manager; and __fish_seen_subcommand_from status' -l ticket -r -d 'Exact ticket ID'
complete -c ppa -n '__fish_seen_subcommand_from builder-manager; and __fish_seen_subcommand_from status' -l json -d 'Versioned redacted status'

# Pi/PPA-only canonical template drafts; no output writer
complete -c ppa -n __fish_use_subcommand -a template -d 'Selected canonical template drafts'
complete -c ppa -n '__fish_seen_subcommand_from template; and not __fish_seen_subcommand_from list show render validate' -a 'list show render validate'
complete -c ppa -n '__fish_seen_subcommand_from template' -l version -r -d 'Exact selected template revision'
complete -c ppa -n '__fish_seen_subcommand_from template' -l format -r -a 'json markdown'

# Pi-only JSON workflow reads; decisions are written only by authenticated native dialogs
complete -c ppa -n __fish_use_subcommand -a 'workflow decision' -d 'Structured workflow read surfaces'
complete -c ppa -n '__fish_seen_subcommand_from workflow; and not __fish_seen_subcommand_from list show validate preflight status next' -a 'list show validate preflight status next'
complete -c ppa -n '__fish_seen_subcommand_from decision; and not __fish_seen_subcommand_from show verify' -a 'show verify'
complete -c ppa -n '__fish_seen_subcommand_from workflow decision' -l ticket -r -d 'Exact ticket ID'
complete -c ppa -n '__fish_seen_subcommand_from workflow decision' -l id -r -d 'Exact workflow or decision ID'
complete -c ppa -n '__fish_seen_subcommand_from workflow; and __fish_seen_subcommand_from validate' -l definition-file -r -d 'Bounded local JSON for static inspection only'
complete -c ppa -n '__fish_seen_subcommand_from workflow decision' -l json -d 'Stable JSON projection'

# Pi-only fresh read-only local session inventory and explicit local dashboard
complete -c ppa -n __fish_use_subcommand -a sessions -d 'Verified-open Pi processes and scoped HerdR locations'
complete -c ppa -n '__fish_seen_subcommand_from sessions; and not __fish_seen_subcommand_from dashboard' -a dashboard -d 'Explicit foreground loopback dashboard; local-process trust'
complete -c ppa -n '__fish_seen_subcommand_from sessions; and not __fish_seen_subcommand_from dashboard' -l all -d 'Include nonverified candidate diagnostics'
complete -c ppa -n '__fish_seen_subcommand_from sessions; and not __fish_seen_subcommand_from dashboard' -l json -d 'One ppa-sessions/v1 document'
complete -c ppa -n '__fish_seen_subcommand_from sessions; and not __fish_seen_subcommand_from dashboard' -l deployment -r -d 'Exact deployment ID'
complete -c ppa -n '__fish_seen_subcommand_from sessions; and not __fish_seen_subcommand_from dashboard' -l ticket -r -d 'Exact current ticket ID'
complete -c ppa -n '__fish_seen_subcommand_from sessions; and not __fish_seen_subcommand_from dashboard' -l repo -r -d 'Exact canonical repository key'
complete -c ppa -n '__fish_seen_subcommand_from sessions; and not __fish_seen_subcommand_from dashboard' -l help -d 'Show inventory scope and options'
complete -c ppa -n '__fish_seen_subcommand_from sessions; and __fish_seen_subcommand_from dashboard' -l port -r -d 'Required explicit loopback port (1–65535)'
complete -c ppa -n '__fish_seen_subcommand_from sessions; and __fish_seen_subcommand_from dashboard' -l help -d 'Show dashboard trust boundary without listening'

# Exact ticket document link command matching
function __pa_document_path
    set -l words (commandline -opc)
    test (count $words) -eq (math 1 + (count $argv)); or return 1
    test (string join / -- $words[2..-1]) = (string join / -- $argv)
end
complete -c ppa -n '__pa_document_path ticket' -a document -d 'Inspect or edit ordinary ticket links'
complete -c ppa -f -n '__pa_document_path ticket document' -l request -r -d 'One pa-ticket-reference/v1 JSON request'
complete -c ppa -n '__pa_document_path ticket document' -l help -d 'Show ordinary ticket link grammar'

# Shared advisory operation contract; domain failures are data
complete -c ppa -n __fish_use_subcommand -a operation -d 'Factual capabilities and bounded checks'
complete -c ppa -n '__fish_seen_subcommand_from operation; and not __fish_seen_subcommand_from capabilities run' -a 'capabilities run'
complete -c ppa -n '__fish_seen_subcommand_from operation' -l format -r -a pa-operation-result/v1
complete -c ppa -n '__fish_seen_subcommand_from operation; and __fish_seen_subcommand_from run' -l command -r -d 'Safe bounded shell command'
complete -c ppa -n '__fish_seen_subcommand_from operation; and __fish_seen_subcommand_from run' -l timeout -r -d 'Per-operation seconds (max 14400)'
complete -c ppa -n __pa_run_active -l provider -x -a 'openai openai-codex anthropic deepseek' -d 'Model provider'

complete -c ppa -n __fish_use_subcommand -a worktree -d 'Inspect or return ticket worktrees'
complete -c ppa -f -n '__fish_seen_subcommand_from worktree; and test (count (commandline -opc)) -eq 2' -a 'list return'
complete -c ppa -f -n '__fish_seen_subcommand_from worktree; and __fish_seen_subcommand_from return; and test (count (commandline -opc)) -eq 3' -l slot -r -d 'Physical slot number'
complete -c ppa -f -n '__fish_seen_subcommand_from worktree; and __fish_seen_subcommand_from return; and test (count (commandline -opc)) -eq 3' -l all-done -d 'Confirm eligible Done worktrees individually'
