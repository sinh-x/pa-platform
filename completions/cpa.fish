# Fish completions specific to the Claude Code adapter.
source (dirname (status filename))/pa-common.fish
__pa_complete_common cpa

complete -c cpa -n __fish_use_subcommand -a profile -d 'Show Claude Code runtime capabilities'
complete -c cpa -n '__fish_seen_subcommand_from profile' -l json -d 'Output JSON'
complete -c cpa -n __fish_use_subcommand -a trust -d 'Check or explicitly update directory trust'
complete -c cpa -n '__fish_seen_subcommand_from trust; and not __fish_seen_subcommand_from apply' -l check -d 'Check directory trust without writing'
complete -c cpa -n '__fish_seen_subcommand_from trust; and not __fish_seen_subcommand_from apply' -a apply -d 'Preview and update directory trust'
complete -c cpa -n '__fish_seen_subcommand_from trust; and __fish_seen_subcommand_from apply' -l yes -d 'Confirm without prompting'
complete -c cpa -n __pa_deploy_completing -l provider -x -a anthropic -d 'Claude Code provider'
complete -c cpa -n __pa_deploy_completing -l model -r -d 'Claude model'
complete -c cpa -n __pa_deploy_completing -l ticket-worktree -d 'Select existing ticket worktree (non-Builder; --ticket required)'

if test "$PA_TRACK_ONLY" = 1; and set -q PA_CPA_SESSION_ID PA_TASK_SOCKET
    complete -c cpa -n __fish_use_subcommand -a task -d 'Manage PA task history'
    complete -c cpa -n '__fish_seen_subcommand_from task; and not __fish_seen_subcommand_from cancel' -a cancel -d 'Cancel a PA task by ID without changing the native task'
end
