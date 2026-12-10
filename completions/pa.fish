# Fish completions for the runtime-selecting PA entrance.
source (dirname (status filename))/pa-common.fish
__pa_complete_common pa

complete -c pa -n __pa_deploy_completing -l runtime -x -a 'pi claudecode' -d 'Runtime adapter'
complete -c pa -n __pa_deploy_completing -l provider -x -a 'openai openai-codex anthropic' -d 'Provider (runtime-dependent)'
complete -c pa -n __pa_deploy_completing -l model -r -d 'Model (runtime-dependent)'
complete -c pa -n __pa_deploy_completing -l ticket-worktree -d 'Select existing ticket worktree (non-Builder; --ticket required)'
