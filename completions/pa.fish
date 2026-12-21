# Fish completions for the runtime-selecting PA entrance.
source (dirname (status filename))/pa-common.fish
__pa_complete_common pa
complete -c pa -n __fish_use_subcommand -a sync -d 'Preview shared Claude Code and Pi skill links'
complete -c pa -f -n '__fish_seen_subcommand_from sync' -l apply -d 'Create missing skill links without replacing existing entries'
complete -c pa -f -n '__fish_seen_subcommand_from sync' -l help -d 'Show skill sync help'

complete -c pa -n __pa_deploy_completing -l runtime -x -a 'pi claudecode' -d 'Runtime adapter'
complete -c pa -n __pa_deploy_completing -l provider -x -a 'openai openai-codex anthropic' -d 'Provider (runtime-dependent)'
complete -c pa -n __pa_deploy_completing -l model -r -d 'Model (runtime-dependent)'
complete -c pa -n __pa_deploy_completing -l ticket-worktree -d 'Select existing ticket worktree (non-Builder; --ticket required)'
complete -c pa -n __pa_run_needs_runtime -a claude -d 'Claude Code (default)'
complete -c pa -n __pa_run_needs_runtime -a pi -d 'Pi'
complete -c pa -n '__pa_run_active; and __pa_run_model_query is-pi' -l provider -x -a 'openai openai-codex anthropic deepseek' -d 'Model provider (Pi only)'
complete -c pa -n __pa_run_needs_runtime -a codex -d 'Native Codex with Auto-review'
complete -c pa -n '__pa_run_active; and __pa_run_codex' -l auto -d 'Auto-review (already enabled)'
