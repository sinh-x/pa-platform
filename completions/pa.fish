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

complete -c pa -n __pa_run_needs_runtime -a agy -d 'Antigravity preview'
complete -c pa -n __pa_run_agy -l dry-run -d 'Preview the model and session'
complete -c pa -n __pa_run_agy -l help -d 'Show preview help'
complete -c pa -n __pa_run_agy -l headless -d 'Preview a background session'
complete -c pa -n __pa_run_agy -l team -x -a '(__pa_teams)' -d 'Select team settings'
complete -c pa -n __pa_run_agy -l mode -x -a '(__pa_run_modes)' -d 'Team mode (needs --team)'
complete -c pa -n __pa_run_agy -l ticket -x -a '(__pa_ticket_ids)' -d 'Ticket for the preview'
complete -c pa -n __pa_run_agy -l ticket-worktree -d 'Propose a ticket checkout (needs --ticket)'
complete -c pa -n __pa_run_agy -l objective -x -d 'Objective for the preview'
complete -c pa -n __pa_run_agy -l model -x -a 'neon carbon hydrogen helium' -d 'Model family or exact listed variant'
complete -c pa -n __pa_run_agy -l effort -x -a 'low medium high xhigh max' -d 'Requested reasoning effort'
complete -c pa -n __pa_run_agy -l result -x -a answer-only -d 'Expect an answer only'
