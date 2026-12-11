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
complete -c cpa -n __fish_use_subcommand -a run -d 'Start a tracked Claude Code session (no admission or tool gates)'
complete -c cpa -n '__fish_seen_subcommand_from run' -l team -x -d 'Share this team'"'"'s instructions and skills'
complete -c cpa -n '__fish_seen_subcommand_from run' -l mode -x -d 'Team mode'
complete -c cpa -n '__fish_seen_subcommand_from run' -l ticket -x -d 'Link the session to a ticket'
complete -c cpa -n '__fish_seen_subcommand_from run' -l objective -x -d 'What this session is for'
complete -c cpa -n '__fish_seen_subcommand_from run' -l model -x -d 'Claude model'
complete -c cpa -n '__fish_seen_subcommand_from run' -l dry-run -d 'Show the command; start and record nothing'
