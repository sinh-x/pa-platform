# Fish completions for the runtime-selecting PA entrance.
source (dirname (status filename))/pa-common.fish
__pa_complete_common pa

complete -c pa -n __pa_deploy_completing -l runtime -x -a 'pi claudecode' -d 'Runtime adapter'
complete -c pa -n __pa_deploy_completing -l provider -x -a 'openai openai-codex anthropic' -d 'Provider (runtime-dependent)'
complete -c pa -n __pa_deploy_completing -l model -r -d 'Model (runtime-dependent)'
complete -c pa -n __pa_deploy_completing -l ticket-worktree -d 'Select existing ticket worktree (non-Builder; --ticket required)'
complete -c pa -n __fish_use_subcommand -a run -d 'Start a tracked session (Claude Code; no admission or tool gates)'
complete -c pa -n '__fish_seen_subcommand_from run' -l team -x -d 'Share this team'"'"'s instructions and skills'
complete -c pa -n '__fish_seen_subcommand_from run' -l mode -x -d 'Team mode'
complete -c pa -n '__fish_seen_subcommand_from run' -l ticket -x -d 'Link the session to a ticket'
complete -c pa -n '__fish_seen_subcommand_from run' -l objective -x -d 'What this session is for'
complete -c pa -n '__fish_seen_subcommand_from run' -l model -x -d 'Claude model'
complete -c pa -n '__fish_seen_subcommand_from run' -l dry-run -d 'Show the command; start and record nothing'
