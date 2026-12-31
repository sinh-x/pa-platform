# Shared Fish completion helpers and command registrations for PA adapters.
set -g __pa_completion_dir (dirname (status filename))

function __pa_completion_command
    set -l words (commandline -opc)
    set -l name (path basename -- "$words[1]")
    contains -- "$name" ppa cpa pa; or return 1
    printf '%s\n' "$name"
end


function __pa_run_completion_command
    set -l binary (__pa_completion_command); or return
    command -q "$binary"; or return
    command $binary $argv
end

function __pa_config_value --argument-names key
    set -l config_dir ~/.config/sinh-x/pa-platform
    if set -q PA_PLATFORM_CONFIG
        set config_dir "$PA_PLATFORM_CONFIG"
    end

    set -l config_file "$config_dir/config.yaml"
    if test -f "$config_file"
        string match -r "^\\s*$key:\\s*.+\$" < "$config_file" | string replace -r "^\\s*$key:\\s*" '' | string trim -c ' "' | string replace -r '^~(?=/|$)' "$HOME"
    end
end

function __pa_team_dirs
    set -l dirs
    if set -q PA_PLATFORM_TEAMS; and test -d "$PA_PLATFORM_TEAMS"
        set -a dirs "$PA_PLATFORM_TEAMS"
    end

    set -l configured_teams (__pa_config_value teams_dir)
    if test -d "$configured_teams"
        set -a dirs "$configured_teams"
    end

    set -l configured_home (__pa_config_value config_dir)
    if test -d "$configured_home/teams"
        set -a dirs "$configured_home/teams"
    end

    if set -q PA_PLATFORM_HOME; and test -d "$PA_PLATFORM_HOME/teams"
        set -a dirs "$PA_PLATFORM_HOME/teams"
    end

    set -l source_teams $__pa_completion_dir/../teams
    if test -d "$source_teams"
        set -a dirs "$source_teams"
    end

    set -l installed_teams $__pa_completion_dir/../../pa-platform/teams
    if test -d "$installed_teams"
        set -a dirs "$installed_teams"
    end

    if test -d ~/.config/sinh-x/pa-platform/teams
        set -a dirs ~/.config/sinh-x/pa-platform/teams
    end

    printf '%s\n' $dirs
end

function __pa_teams
    set -l dirs (__pa_team_dirs)

    for dir in $dirs
        for file in $dir/*.yaml
            if test -f "$file"
                basename "$file" .yaml
            end
        end
    end | sort -u
end

function __pa_deploy_team_candidates
    set -l dirs (__pa_team_dirs)
    for dir in $dirs
        for file in $dir/*.yaml
            if test -f "$file"
                basename "$file" .yaml
            end
        end
    end | sort -u
end

function __pa_team_file
    set -l team_name $argv[1]
    test -z "$team_name"; and return

    set -l dirs (__pa_team_dirs)
    for dir in $dirs
        set -l file "$dir/$team_name.yaml"
        if test -f "$file"
            printf '%s\n' "$file"
            return
        end
    end
end

function __pa_modes
    set -l team_name (__pa_deploy_team_name)
    test -z "$team_name"; and return

    set -l team_file (__pa_team_file "$team_name")
    if test -n "$team_file"
        set -l modes (string match -r '^\s+-\s+id:\s*.+$' < "$team_file" | string replace -r '^\s+-\s+id:\s*' '' | string trim -c ' "')
        if test (count $modes) -gt 0
            printf '%s\n' $modes
            return
        end
    end

    set -l binary (__pa_completion_command)
    if test -n "$binary"; and command -q "$binary"
        set -l modes (command $binary deploy "$team_name" --list-modes 2>/dev/null | awk 'NR>1 && $1 != "" {id=$1; $1=""; sub(/^[[:space:]]+/, ""); print id "\t" $0}')
        if test (count $modes) -gt 0
            printf '%s\n' $modes
            return
        end
    end
end

function __pa_projects
    __pa_run_completion_command repos list 2>/dev/null | awk 'NR>2 && NF>0 {print $1}'
end

function __pa_deployments
    __pa_run_completion_command registry list --limit 100 2>/dev/null | awk 'NR>2 && $1 ~ /^d-/ {
        id = substr($0, 1, 12);
        team = substr($0, 14, 22);
        status = substr($0, 37, 10);
        summary = substr($0, 90);
        gsub(/^[[:space:]]+|[[:space:]]+$/, "", id);
        gsub(/^[[:space:]]+|[[:space:]]+$/, "", team);
        gsub(/^[[:space:]]+|[[:space:]]+$/, "", status);
        gsub(/^[[:space:]]+|[[:space:]]+$/, "", summary);
        if (summary == "") summary = "(no summary)";
        print id "\t" team " - " status " - " summary;
    }'
end

function __pa_ticket_ids
    __pa_run_completion_command ticket list 2>/dev/null | awk '/^[A-Z][A-Z0-9]*-[0-9]+[[:space:]]/ {
        id = $1;
        $1 = $2 = $3 = $4 = "";
        sub(/^[[:space:]]+/, "");
        if ($0 == "") $0 = "Ticket";
        print id "\t" $0;
    }'
end

# The CLI takes a direct ID or a subticket parent before any other arguments.
# -opc gives completed process tokens, excluding the token being completed.
function __pa_ticket_needs_id
    set -l words (commandline -opc)
    test "$words[2]" = ticket; or return 1
    switch (count $words)
        case 3
            contains -- "$words[3]" show update attach comment move delete archive unarchive; or return 1
        case 4
            test "$words[3]" = subticket; and contains -- "$words[4]" create update complete list; or return 1
        case '*'
            return 1
    end

    # An empty cursor is an ID slot; otherwise use Fish's unquoted token.
    set -l prefix (commandline -ct)
    test -z "$prefix"; and return 0
    set -l token (commandline -ot)
    not string match -q -- '-*' "$token"
end

function __pa_ticket_update_has_id
    set -l words (commandline -opc)
    test "$words[2]" = ticket; and test "$words[3]" = update; and string match -rq '^[A-Z][A-Z0-9]*-[0-9]+$' -- "$words[4]"
end

function __pa_bulletin_ids
    __pa_run_completion_command bulletin list 2>/dev/null | string match -rg 'B-[0-9]+'
end

function __pa_trash_ids
    __pa_run_completion_command trash list 2>/dev/null | string match -rg '^T-[0-9]+'
end

function __pa_timer_names
    systemctl --user list-timers 'pa-*' --no-legend 2>/dev/null | string match -r 'pa-\S+\.timer' | string replace -r '^pa-' '' | string replace -r '\.timer$' '' | sort -u
end

function __pa_assignees
    printf '%s\n' (__pa_teams) sinh builder/team-manager | sort -u
end

function __pa_completing_option_value
    set -l option $argv[1]
    set -l tokens (commandline -opc)
    test (count $tokens) -gt 0; or return 1
    test "$tokens[-1]" = "$option"
end

function __pa_deploy_option_expects_value
    switch $argv[1]
        case --mode --objective --objective-file --evaluate-deployment --provider --model --team-model --agent-model --repo --ticket --timeout --resume --autonomy --runtime
            return 0
    end

    return 1
end

function __pa_deploy_is_context
    set -l tokens (commandline -opc)
    test (count $tokens) -ge 2; or return 1
    test "$tokens[2]" = deploy
end

function __pa_deploy_team_name
    __pa_deploy_is_context; or return 1

    set -l tokens (commandline -opc)
    set -l expecting_value false

    for token in $tokens[3..-1]
        if test "$expecting_value" = true
            set expecting_value false
            continue
        end

        if string match -q -- '-*' $token
            if __pa_deploy_option_expects_value "$token"
                set expecting_value true
            end
            continue
        end

        printf '%s\n' "$token"
        return 0
    end

    return 1
end

function __pa_deploy_provider_name
    __pa_deploy_is_context; or return 1

    set -l tokens (commandline -opc)
    set -l expecting_provider false

    for token in $tokens[3..-1]
        if test "$expecting_provider" = true
            printf '%s\n' "$token"
            return 0
        end

        if test "$token" = "--provider"
            set expecting_provider true
            continue
        end

        if string match -q -- '-*' $token
            if __pa_deploy_option_expects_value "$token"
                continue
            end
        end
    end

    return 1
end

function __pa_deploy_has_team
    set -l team_name (__pa_deploy_team_name)
    test -n "$team_name"; or return 1
    contains -- "$team_name" (__pa_deploy_team_candidates)
end

function __pa_deploy_completing_option_value
    __pa_deploy_is_context; or return 1

    set -l tokens (commandline -opc)
    test (count $tokens) -gt 0; or return 1
    __pa_deploy_option_expects_value "$tokens[-1]"
end

function __pa_deploy_needs_team
    __pa_deploy_is_context; or return 1
    __pa_deploy_completing_option_value; and return 1
    __pa_deploy_has_team; and return 1
    return 0
end

function __pa_deploy_should_offer_options
    __pa_deploy_is_context; or return 1
    __pa_deploy_has_team; or return 1
    __pa_deploy_completing_option_value; and return 1
    return 0
end

function __pa_deploy_completing
    __pa_deploy_is_context
end

# Only the actual general-server start/restart paths accept this opt-in.
# Do not offer it for stop/status.
function __pa_serve_can_start
    set -l words (commandline -opc)
    if test "$words[2]" = restart
        return 0
    end
    test "$words[2]" = serve; and not contains -- "$words[3]" stop status
end


# `run` (PAP-419): the thin tracked launch. Options stop after `--`, where the
# runtime's own arguments begin.
function __pa_run_active
    set -l tokens (commandline -opc)
    test (count $tokens) -ge 2; or return 1
    test "$tokens[2]" = run; or return 1
    contains -- -- $tokens[3..-1]; and return 1
    return 0
end

function __pa_run_agy
    __pa_run_active; or return 1
    set -l tokens (commandline -opc)
    test (path basename -- "$tokens[1]") = pa; and test "$tokens[3]" = agy
end

function __pa_run_legacy
    __pa_run_active; and not __pa_run_agy
end

function __pa_run_codex
    set -l tokens (commandline -opc)
    test (path basename -- "$tokens[1]") = pa; and test "$tokens[3]" = codex
end

function __pa_run_model_query --argument-names query
    set -l tokens (commandline -opc)
    set -l selector ''
    switch (path basename -- "$tokens[1]")
        case ppa
            set selector pi
        case cpa
            set selector claude
        case pa
            if set -q tokens[3]; and not string match -q -- '-*' "$tokens[3]"
                set selector "$tokens[3]"
            end
    end
    set -l provider ''
    set -l expecting ''
    for arg in $tokens[3..-1]
        if test -n "$expecting"
            test "$expecting" = --provider; and set provider "$arg"
            set expecting ''
        else
            switch "$arg"
                case '--provider=*'
                    set provider (string replace -- '--provider=' '' "$arg")
                case --provider --team --mode --ticket --objective --model --effort
                    set expecting "$arg"
            end
        end
    end
    command pa-run-model-candidates "$query" "$selector" "$provider" 2>/dev/null
end

function __pa_run_team
    set -l tokens (commandline -opc)
    set -l total (count $tokens)
    for index in (seq $total)
        if test "$tokens[$index]" = --team; and test $index -lt $total
            printf '%s\n' $tokens[(math $index + 1)]
            return
        end
        if string match -q -- '--team=*' "$tokens[$index]"
            string replace -- '--team=' '' "$tokens[$index]"
            return
        end
    end
end

function __pa_run_modes
    set -l team_file (__pa_team_file (__pa_run_team))
    test -n "$team_file"; or return
    string match -r '^\s+-\s+id:\s*.+$' < "$team_file" | string replace -r '^\s+-\s+id:\s*' '' | string trim -c ' "'
end

# `pa run` takes an optional runtime word directly after `run`.
function __pa_run_needs_runtime
    set -l tokens (commandline -opc)
    test (count $tokens) -eq 2; and test "$tokens[2]" = run
end

function __pa_complete_common --argument-names binary
    complete -c "$binary" -f

    set -l run_description 'Start a tracked session (default team: rogue-one)'
    if test "$binary" = pa
        set run_description 'Start a tracked session (Pi, Claude Code and Codex default to rogue-one)'
    end
    complete -c "$binary" -n __fish_use_subcommand -a run -d "$run_description"
    complete -c "$binary" -n __pa_run_legacy -l team -x -a '(__pa_teams)' -d 'Select a team (default: rogue-one)'
    complete -c "$binary" -n __pa_run_legacy -l mode -x -a '(__pa_run_modes)' -d 'Team mode (needs --team)'
    complete -c "$binary" -n __pa_run_legacy -l ticket -x -a '(__pa_ticket_ids)' -d 'Link the session to a ticket'
    complete -c "$binary" -n __pa_run_legacy -l ticket-worktree -d 'Start in the ticket Treehouse worktree (requires --ticket)'
    complete -c "$binary" -n __pa_run_legacy -l headless -d 'Start without a terminal and return at once'
    complete -c "$binary" -n __pa_run_legacy -l objective -x -d 'What this session is for'
    complete -c "$binary" -n __pa_run_legacy -l model -x -a '(__pa_run_model_query models)' -d 'Native model ID or configured alias'
    complete -c "$binary" -n __pa_run_legacy -l effort -x -a 'low medium high xhigh max' -d 'Override reasoning effort for this tracked run'
    complete -c "$binary" -n __pa_run_legacy -l dry-run -d 'Show the command; start and record nothing'
    complete -c "$binary" -n __pa_run_legacy -l help -d 'Show help'

    complete -c "$binary" -n __fish_use_subcommand -a artifact -d 'Render companions; owned review requires selected managed runtime'
    complete -c "$binary" -n '__fish_seen_subcommand_from artifact; and test (count (commandline -opc)) -eq 2' -a 'render' -d 'Artifact operation'
    complete -c "$binary" -n '__fish_seen_subcommand_from artifact; and __fish_seen_subcommand_from render' -l source -r -d 'Absolute UTF-8 Markdown source'
    complete -c "$binary" -n '__fish_seen_subcommand_from artifact; and __fish_seen_subcommand_from render' -l output-dir -r -d 'Previously absent authorized companion directory'
    complete -c "$binary" -n '__fish_seen_subcommand_from artifact' -l json -d 'Required v1 JSON success envelope'
    complete -c "$binary" -n '__fish_seen_subcommand_from artifact' -l help -d 'Side-effect-free prerequisites and interface help'

    complete -c "$binary" -n __fish_use_subcommand -a repos -d 'Manage repositories'
    complete -c "$binary" -n __fish_use_subcommand -a repository -d 'Inspect or safely quarantine repository ownership evidence'
    complete -c "$binary" -n __fish_use_subcommand -a status -d 'Show deployment status'
    complete -c "$binary" -n __fish_use_subcommand -a deploy -d 'Deploy an agent team'
    complete -c "$binary" -n __fish_use_subcommand -a evaluate -d 'Evaluate a completed deployment'
    complete -c "$binary" -n __fish_use_subcommand -a serve -d 'Start API server through adapter hook'
    complete -c "$binary" -n __fish_use_subcommand -a stop -d 'Stop API server through adapter hook'
    complete -c "$binary" -n __fish_use_subcommand -a restart -d 'Restart API server through adapter hook'
    complete -c "$binary" -n __fish_use_subcommand -a serve-status -d 'Show API server status through adapter hook'
    complete -c "$binary" -n '__fish_seen_subcommand_from serve; and not __fish_seen_subcommand_from stop restart status' -a 'stop restart status' -d 'Serve action'
    complete -c "$binary" -n __fish_use_subcommand -a schedule -d 'Schedule a systemd timer'
    complete -c "$binary" -n __fish_use_subcommand -a timers -d 'List PA systemd timers'
    complete -c "$binary" -n __fish_use_subcommand -a remove-timer -d 'Remove a systemd timer'
    complete -c "$binary" -n __fish_use_subcommand -a board -d 'Show kanban board'
    complete -c "$binary" -n __fish_use_subcommand -a teams -d 'List teams'
    complete -c "$binary" -n __fish_use_subcommand -a registry -d 'Manage deployment registry'
    complete -c "$binary" -n __fish_use_subcommand -a ticket -d 'Manage tickets'
    complete -c "$binary" -n __fish_use_subcommand -a bulletin -d 'Manage bulletins'
    complete -c "$binary" -n __fish_use_subcommand -a facts -d 'Check or refresh Daily Facts, or rebuild the offline dashboard'
    complete -c "$binary" -n '__fish_seen_subcommand_from facts' -a 'scan dashboard ensure status'
    complete -c "$binary" -n '__fish_seen_subcommand_from facts; and __fish_seen_subcommand_from scan' -l date -x -d 'ICT calendar date (YYYY-MM-DD)'
    complete -c "$binary" -n '__fish_seen_subcommand_from facts; and __fish_seen_subcommand_from scan' -l json -d 'Print saved facts as JSON'
    complete -c "$binary" -n '__fish_seen_subcommand_from facts; and __fish_seen_subcommand_from ensure status' -l date -x -d 'Required ICT calendar date (YYYY-MM-DD)'
    complete -c "$binary" -n '__fish_seen_subcommand_from facts; and __fish_seen_subcommand_from ensure status' -l json -d 'Print one compact status record'
    complete -c "$binary" -n '__fish_seen_subcommand_from facts; and __fish_seen_subcommand_from ensure' -l reconcile-only -d 'Check current durability after the prior writer exits'
    complete -c "$binary" -n __fish_use_subcommand -a usage -d 'Daily AI usage from saved sessions and authorized metadata'
    complete -c "$binary" -n '__fish_seen_subcommand_from usage; and not __fish_seen_subcommand_from daily' -a daily -d 'Usage per day, runtime and model'
    complete -c "$binary" -n '__fish_seen_subcommand_from usage' -l since -x -d 'First day (YYYY-MM-DD)'
    complete -c "$binary" -n '__fish_seen_subcommand_from usage' -l until -x -d 'Last day (YYYY-MM-DD)'
    complete -c "$binary" -n '__fish_seen_subcommand_from usage' -l timezone -x -d 'IANA timezone that defines each day'
    complete -c "$binary" -n '__fish_seen_subcommand_from usage' -l runtime -x -a 'pi claudecode codex agy all' -d 'Which sessions to read'
    complete -c "$binary" -n '__fish_seen_subcommand_from usage' -l pi-session-dir -r -a '(__fish_complete_directories)' -d 'Pi sessions folder'
    complete -c "$binary" -n '__fish_seen_subcommand_from usage' -l claude-projects-dir -r -a '(__fish_complete_directories)' -d 'Claude Code projects folder'
    complete -c "$binary" -n '__fish_seen_subcommand_from usage' -l codex-session-dir -r -a '(__fish_complete_directories)' -d 'Codex sessions folder'
    complete -c "$binary" -n '__fish_seen_subcommand_from usage' -l agy-usage-file -r -F -d 'Authorized Antigravity usage metadata'
    complete -c "$binary" -n __fish_use_subcommand -a delegate -d 'Builder Manager: print the command that starts the child Implement session'
    complete -c "$binary" -n __fish_use_subcommand -a builder-writer -d 'Builder Manager: claim, release or inspect the ticket checkout writer lease'
    complete -c "$binary" -n '__fish_seen_subcommand_from delegate' -l objective -x -d 'Objective for the tracked child session'
    complete -c "$binary" -n '__fish_seen_subcommand_from delegate' -l runtime -x -a 'pi claudecode codex' -d 'Runtime for the child'
    complete -c "$binary" -n '__fish_seen_subcommand_from delegate' -l headless -d 'Print the background command (tracked) or start without a terminal, where supported'
    complete -c "$binary" -n '__fish_seen_subcommand_from delegate builder-writer' -l json -d 'Output as JSON'
    complete -c "$binary" -n '__fish_seen_subcommand_from builder-writer; and not __fish_seen_subcommand_from claim release status' -a 'claim release status'
    complete -c "$binary" -n __fish_use_subcommand -a health -d 'Generate health report'
    complete -c "$binary" -n __fish_use_subcommand -a trash -d 'Manage trash'
    complete -c "$binary" -n __fish_use_subcommand -a codectx -d 'Analyze and query code context'
    complete -c "$binary" -n __fish_use_subcommand -a signal -d 'Collect Signal Note to Self messages'

    complete -c "$binary" -n '__fish_seen_subcommand_from repos; and not __fish_seen_subcommand_from list' -a list -d 'List repositories'
    complete -c "$binary" -n '__fish_seen_subcommand_from repository; and not __fish_seen_subcommand_from inspect quarantine' -a 'inspect quarantine' -d 'Repository ownership action'
    complete -c "$binary" -f -n '__fish_seen_subcommand_from repository; and __fish_seen_subcommand_from inspect quarantine' -l repo -d 'Registered repository key or exact configured path' -r -a '(__pa_projects)'
    complete -c "$binary" -n '__fish_seen_subcommand_from repository; and __fish_seen_subcommand_from quarantine' -l expected-evidence -d 'Expected evidence identity from repository inspect' -r

    complete -c "$binary" -n __pa_deploy_needs_team -a '(__pa_deploy_team_candidates)' -d 'Team name'
    complete -c "$binary" -f -n __pa_deploy_should_offer_options -a '--mode --objective --objective-file --list-modes --validate --provider --model --dry-run --repo --ticket --timeout' -d 'Deploy option'
    complete -c "$binary" -f -n __pa_deploy_completing -l mode -d 'Deploy mode' -r -a '(__pa_modes)'
    complete -c "$binary" -n __pa_deploy_completing -l objective -d 'Deployment objective' -r
    complete -c "$binary" -n __pa_deploy_completing -l objective-file -d 'Objective from file' -r
    complete -c "$binary" -n __pa_deploy_completing -l list-modes -d 'List available deploy modes'
    complete -c "$binary" -n __pa_deploy_completing -l validate -d 'Validate team config'
    complete -c "$binary" -n __pa_deploy_completing -l dry-run -d 'Generate primer without invoking runtime'
    complete -c "$binary" -f -n __pa_deploy_completing -l ticket -d 'Ticket ID' -r -a '(__pa_ticket_ids)'
    complete -c "$binary" -n __pa_deploy_completing -l timeout -d 'Timeout seconds' -r
    complete -c "$binary" -f -n '__fish_seen_subcommand_from evaluate; and string match -q "d-*" -- (commandline -ct)' -a '(__pa_deployments)' -d 'Deployment to evaluate'
    complete -c "$binary" -n '__fish_seen_subcommand_from evaluate' -l dry-run -d 'Generate evaluator primer without invoking runtime'
    complete -c "$binary" -n '__fish_seen_subcommand_from evaluate' -l record -d 'Store evaluator result'
    complete -c "$binary" -f -n '__fish_seen_subcommand_from evaluate' -l evaluator-deployment -d 'Evaluator deployment ID' -r -a '(__pa_deployments)'
    complete -c "$binary" -r -n '__fish_seen_subcommand_from evaluate' -l report-path -d 'Evaluator report path'
    complete -c "$binary" -n '__fish_seen_subcommand_from evaluate' -l overall -d 'Overall evaluator score' -r
    complete -c "$binary" -n '__fish_seen_subcommand_from evaluate' -l human-agency -d 'Human Agency score' -r
    complete -c "$binary" -f -n '__fish_seen_subcommand_from evaluate' -l ticket -d 'Ticket ID' -r -a '(__pa_ticket_ids)'
    complete -c "$binary" -f -n '__fish_seen_subcommand_from evaluate' -l repo -d 'Registered repository key or exact configured path' -r -a '(__pa_projects)'
    complete -c "$binary" -n '__fish_seen_subcommand_from evaluate' -l timeout -d 'Timeout seconds' -r


    complete -c "$binary" -n '__fish_seen_subcommand_from status; and not __fish_seen_subcommand_from artifact facts; and string match -q "d-*" -- (commandline -ct)' -a '(__pa_deployments)' -d 'Deployment'
    complete -c "$binary" -n '__fish_seen_subcommand_from status; and not __fish_seen_subcommand_from artifact facts' -l running -d 'Only running deployments'
    complete -c "$binary" -n '__fish_seen_subcommand_from status; and not __fish_seen_subcommand_from artifact facts' -l today -d 'Only today deployments'
    complete -c "$binary" -n '__fish_seen_subcommand_from status; and not __fish_seen_subcommand_from artifact facts' -l team -d 'Filter by team' -r -a '(__pa_teams)'
    complete -c "$binary" -n '__fish_seen_subcommand_from status; and not __fish_seen_subcommand_from artifact facts' -l recent -d 'Limit recent deployments' -r
    complete -c "$binary" -n '__fish_seen_subcommand_from status; and not __fish_seen_subcommand_from artifact facts' -l wait -d 'Check whether deployment is terminal'
    complete -c "$binary" -n '__fish_seen_subcommand_from status; and not __fish_seen_subcommand_from artifact facts' -l report -d 'Show work report for deployment'
    complete -c "$binary" -n '__fish_seen_subcommand_from status; and not __fish_seen_subcommand_from artifact facts' -l artifacts -d 'List deployment artifact files'
    complete -c "$binary" -n '__fish_seen_subcommand_from status; and not __fish_seen_subcommand_from artifact facts' -l activity -d 'Show deployment activity timeline'

    complete -c "$binary" -n '__fish_seen_subcommand_from schedule; and test (count (commandline -opc)) -eq 2' -a '(__pa_teams) daily:plan daily:progress daily:end signal:collect facts:scan' -d 'Schedule spec'
    complete -c "$binary" -f -n '__fish_seen_subcommand_from schedule; and test (count (commandline -opc)) -eq 3' -a 'hourly daily weekly monthly' -d 'Repeat interval'
    complete -c "$binary" -f -n '__fish_seen_subcommand_from schedule' -l repeat -d 'Repeat interval' -r -a 'hourly daily weekly monthly'
    complete -c "$binary" -n '__fish_seen_subcommand_from schedule' -l time -d 'Time HH:MM' -r
    complete -c "$binary" -n '__fish_seen_subcommand_from schedule' -l command -d 'Command written to systemd unit' -r
    complete -c "$binary" -n '__fish_seen_subcommand_from schedule' -l dry-run -d 'Preview systemd units without writing'
    complete -c "$binary" -n '__fish_seen_subcommand_from remove-timer' -a '(__pa_timer_names)' -d 'Timer name'
    complete -c "$binary" -n '__fish_seen_subcommand_from remove-timer' -l dry-run -d 'Preview removal'
    complete -c "$binary" -n '__fish_seen_subcommand_from remove-timer' -l yes -d 'Confirm removal'

    complete -c "$binary" -n '__fish_seen_subcommand_from board' -l project -d 'Filter by project' -r
    complete -c "$binary" -n '__fish_seen_subcommand_from board; and __pa_completing_option_value --project' -a '(__pa_projects)'
    complete -c "$binary" -n '__fish_seen_subcommand_from board' -l assignee -d 'Filter by assignee' -r -a '(__pa_assignees)'
    complete -c "$binary" -n '__fish_seen_subcommand_from board' -l all -d 'Accepted for compatibility'
    complete -c "$binary" -n '__fish_seen_subcommand_from board' -l include-archived -d 'Include archived tickets'

    complete -c "$binary" -n '__fish_seen_subcommand_from teams; and not __fish_seen_subcommand_from (__pa_teams)' -a '(__pa_teams)' -d 'Team name'
    complete -c "$binary" -n '__fish_seen_subcommand_from teams' -l all -d 'Include backlog and archived tickets'

    complete -c "$binary" -n '__fish_seen_subcommand_from registry; and not __fish_seen_subcommand_from list show complete update amend search analytics clean sweep' -a 'list show complete update amend search analytics clean sweep'
    complete -c "$binary" -n '__fish_seen_subcommand_from registry; and __fish_seen_subcommand_from show complete update amend' -a '(__pa_deployments)' -d 'Deployment ID'
    complete -c "$binary" -n '__fish_seen_subcommand_from registry; and __fish_seen_subcommand_from list' -l team -d 'Filter by team' -r -a '(__pa_teams)'
    complete -c "$binary" -f -n '__fish_seen_subcommand_from registry; and __fish_seen_subcommand_from list' -l status -d 'Filter by status' -r -a 'running success partial failed crashed dead unknown'
    complete -c "$binary" -f -n '__fish_seen_subcommand_from registry; and __fish_seen_subcommand_from list' -l ticket -d 'Filter by projected current ticket' -r -a '(__pa_ticket_ids)'
    complete -c "$binary" -n '__fish_seen_subcommand_from registry; and __fish_seen_subcommand_from list' -l since -d 'Filter since date' -r
    complete -c "$binary" -n '__fish_seen_subcommand_from registry; and __fish_seen_subcommand_from list search' -l limit -d 'Limit results' -r
    complete -c "$binary" -f -n '__fish_seen_subcommand_from registry; and __fish_seen_subcommand_from complete update' -l status -d 'Completion status' -r -a 'success partial failed'
    complete -c "$binary" -n '__fish_seen_subcommand_from registry; and __fish_seen_subcommand_from complete update amend' -l summary -d 'Summary text' -r
    complete -c "$binary" -n '__fish_seen_subcommand_from registry; and __fish_seen_subcommand_from complete update amend' -l log-file -d 'Session log path' -r
    complete -c "$binary" -f -n '__fish_seen_subcommand_from registry; and __fish_seen_subcommand_from complete update' -l rating-source -d 'Rating source' -r -a 'agent system user'
    complete -c "$binary" -n '__fish_seen_subcommand_from registry; and __fish_seen_subcommand_from complete update' -l rating-overall -d 'Overall rating 0-5' -r
    complete -c "$binary" -n '__fish_seen_subcommand_from registry; and __fish_seen_subcommand_from complete update' -l rating-productivity -d 'Productivity rating 0-5' -r
    complete -c "$binary" -n '__fish_seen_subcommand_from registry; and __fish_seen_subcommand_from complete update' -l rating-quality -d 'Quality rating 0-5' -r
    complete -c "$binary" -n '__fish_seen_subcommand_from registry; and __fish_seen_subcommand_from complete update' -l rating-efficiency -d 'Efficiency rating 0-5' -r
    complete -c "$binary" -n '__fish_seen_subcommand_from registry; and __fish_seen_subcommand_from complete update' -l rating-insight -d 'Insight rating 0-5' -r
    complete -c "$binary" -n '__fish_seen_subcommand_from registry; and __fish_seen_subcommand_from complete' -l fallback -d 'Fallback completion marker'
    complete -c "$binary" -n '__fish_seen_subcommand_from registry; and __fish_seen_subcommand_from update' -l note -d 'Free-text update note' -r
    complete -c "$binary" -f -n '__fish_seen_subcommand_from registry; and __fish_seen_subcommand_from update' -l ticket -d 'Associate same-project ticket' -r -a '(__pa_ticket_ids)'
    complete -c "$binary" -f -n '__fish_seen_subcommand_from registry; and __fish_seen_subcommand_from update' -l expected-ticket -d 'Expected current ticket or none' -r -a 'none (__pa_ticket_ids)'
    complete -c "$binary" -n '__fish_seen_subcommand_from registry; and __fish_seen_subcommand_from update' -l actor -d 'Ticket association audit actor' -r
    complete -c "$binary" -n '__fish_seen_subcommand_from registry; and __fish_seen_subcommand_from update' -l reason -d 'Ticket association reason' -r
    complete -c "$binary" -f -n '__fish_seen_subcommand_from registry; and __fish_seen_subcommand_from analytics' -l view -d 'Analytics view' -r -a 'daily teams ratings'
    complete -c "$binary" -n '__fish_seen_subcommand_from registry; and __fish_seen_subcommand_from analytics' -l team -d 'Filter by team' -r -a '(__pa_teams)'
    complete -c "$binary" -n '__fish_seen_subcommand_from registry; and __fish_seen_subcommand_from analytics' -l since -d 'Filter since date' -r
    complete -c "$binary" -n '__fish_seen_subcommand_from registry; and __fish_seen_subcommand_from clean' -l threshold -d 'Orphan threshold hours' -r
    complete -c "$binary" -n '__fish_seen_subcommand_from registry; and __fish_seen_subcommand_from clean' -l dry-run -d 'Preview only'
    complete -c "$binary" -n '__fish_seen_subcommand_from registry; and __fish_seen_subcommand_from clean' -l mark-dead -d 'Mark orphans as crashed'
    complete -c "$binary" -n '__fish_seen_subcommand_from registry; and __fish_seen_subcommand_from sweep' -l dry-run -d 'Preview only'
    complete -c "$binary" -n '__fish_seen_subcommand_from registry; and __fish_seen_subcommand_from sweep' -l fix -d 'Write fallback markers'

    complete -c "$binary" -n '__fish_seen_subcommand_from ticket; and not __fish_seen_subcommand_from create update list show attach comment move delete check-refs subticket archive unarchive document' -a 'create update list show attach comment move delete check-refs subticket archive unarchive'
    complete -c "$binary" -f -n __pa_ticket_needs_id -a '(__pa_ticket_ids)'
    complete -c "$binary" -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from create' -l project -d 'Project' -r -a '(__pa_projects)'
    complete -c "$binary" -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from create' -l title -d 'Title' -r
    complete -c "$binary" -f -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from create list' -l type -d 'Ticket type' -r -a 'feature bug task review-request work-report fyi idea question'
    complete -c "$binary" -f -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from create list update' -l priority -d 'Priority' -r -a 'critical high medium low'
    complete -c "$binary" -f -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from create update' -l estimate -d 'Estimate' -r -a 'XS S M L XL'
    complete -c "$binary" -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from create list update' -l assignee -d 'Assignee' -r -a '(__pa_assignees)'
    complete -c "$binary" -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from create' -l summary -d 'Summary' -r
    complete -c "$binary" -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from create' -l description -d 'Description' -r
    complete -c "$binary" -f -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from create list update' -l status -d 'Status' -r -a 'idea requirement-review pending-approval pending-implementation implementing review-uat done rejected cancelled'
    complete -c "$binary" -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from create list update' -l tags -d 'Tags' -r
    complete -c "$binary" -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from list' -l project -d 'Project' -r
    complete -c "$binary" -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from list; and __pa_completing_option_value --project' -a '(__pa_projects)'
    complete -c "$binary" -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from list' -l search -d 'Search text' -r
    complete -c "$binary" -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from list' -l exclude-tags -d 'Excluded tags' -r
    complete -c "$binary" -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from list' -l all -d 'Include terminal, archived, and backlog tickets while retaining explicit filters'
    complete -c "$binary" -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from list' -l archived -d 'Only archived tickets'
    complete -c "$binary" -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from list show' -l json -d 'Output JSON'
    complete -c "$binary" -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from update create comment move delete attach' -l actor -d 'Actor' -r
    complete -c "$binary" -f -n __pa_ticket_update_has_id -l blocked-by -d 'Blocking ticket IDs' -r -a '(__pa_ticket_ids)'
    complete -c "$binary" -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from update' -l doc-ref -d 'Add doc reference' -r
    complete -c "$binary" -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from update' -l doc-ref-primary -d 'Make doc-ref primary'
    complete -c "$binary" -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from update' -l remove-doc-ref -d 'Remove doc reference' -r
    complete -c "$binary" -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from update' -l linked-branch -d 'Plan or authenticate branch repo|branch' -r
    complete -c "$binary" -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from update' -l linked-commit -d 'Link commit repo|sha|message|author|timestamp' -r
    complete -c "$binary" -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from update' -l remove-linked-branch -d 'Remove linked branch' -r
    complete -c "$binary" -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from update' -l remove-linked-commit -d 'Remove linked commit' -r
    complete -c "$binary" -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from update' -l force -d 'Suppress doc-ref warnings'
    complete -c "$binary" -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from update' -l title -d 'Update ticket title' -r
    complete -c "$binary" -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from update' -l summary -d 'Update ticket summary' -r
    complete -c "$binary" -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from update' -l description -d 'Update ticket description' -r
    complete -c "$binary" -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from update' -l archive -d 'Archive ticket (terminal status only)'
    complete -c "$binary" -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from attach' -l file -d 'File or doc-ref path' -r
    complete -c "$binary" -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from comment' -l author -d 'Comment author' -r -a '(__pa_assignees)'
    complete -c "$binary" -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from comment' -l content -d 'Comment content' -r
    complete -c "$binary" -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from comment' -l content-file -d 'Content from file' -r
    complete -c "$binary" -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from move check-refs' -l project -d 'Target project' -r -a '(__pa_projects)'
    complete -c "$binary" -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from delete' -l force -d 'Hard delete'
    complete -c "$binary" -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from delete' -l yes -d 'Confirm hard delete'
    complete -c "$binary" -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from subticket; and not __fish_seen_subcommand_from create update complete list' -a 'create update complete list'
    complete -c "$binary" -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from subticket create' -l title -d 'Subticket title' -r
    complete -c "$binary" -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from subticket create' -l summary -d 'Subticket summary' -r
    complete -c "$binary" -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from subticket create' -l assignee -d 'Assignee' -r -a '(__pa_assignees)'
    complete -c "$binary" -f -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from subticket create' -l priority -d 'Priority' -r -a 'critical high medium low'
    complete -c "$binary" -f -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from subticket create' -l estimate -d 'Estimate' -r -a 'XS S M L XL'

    complete -c "$binary" -n '__fish_seen_subcommand_from bulletin; and not __fish_seen_subcommand_from list create resolve' -a 'list create resolve'
    complete -c "$binary" -n '__fish_seen_subcommand_from bulletin; and __fish_seen_subcommand_from resolve' -a '(__pa_bulletin_ids)' -d 'Bulletin ID'
    complete -c "$binary" -n '__fish_seen_subcommand_from bulletin; and __fish_seen_subcommand_from create' -l title -d 'Title' -r
    complete -c "$binary" -n '__fish_seen_subcommand_from bulletin; and __fish_seen_subcommand_from create' -l block -d 'Block target' -r -a 'all (__pa_teams)'
    complete -c "$binary" -n '__fish_seen_subcommand_from bulletin; and __fish_seen_subcommand_from create' -l except -d 'Excluded teams' -r -a '(__pa_teams)'
    complete -c "$binary" -n '__fish_seen_subcommand_from bulletin; and __fish_seen_subcommand_from create' -l message -d 'Message' -r

    complete -c "$binary" -n '__fish_seen_subcommand_from health' -l json -d 'Output JSON'
    complete -c "$binary" -n '__fish_seen_subcommand_from health' -l save -d 'Save snapshot'
    complete -c "$binary" -n '__fish_seen_subcommand_from health' -l primer-summary -d 'Compact primer summary'
    complete -c "$binary" -n '__fish_seen_subcommand_from health' -l history -d 'Show health snapshot history'
    complete -c "$binary" -n '__fish_seen_subcommand_from health' -l days -d 'Window days' -r
    complete -c "$binary" -n '__fish_seen_subcommand_from health' -l since -d 'Window since date' -r

    complete -c "$binary" -n '__fish_seen_subcommand_from trash; and not __fish_seen_subcommand_from list move show restore purge' -a 'list move show restore purge'
    complete -c "$binary" -n '__fish_seen_subcommand_from trash; and __fish_seen_subcommand_from show restore' -a '(__pa_trash_ids)' -d 'Trash ID'
    complete -c "$binary" -f -n '__fish_seen_subcommand_from trash; and __fish_seen_subcommand_from list' -l status -d 'Status' -r -a 'trashed restored purged'
    complete -c "$binary" -f -n '__fish_seen_subcommand_from trash; and __fish_seen_subcommand_from list move' -l type -d 'File type' -r -a 'skill team objective mode other'
    complete -c "$binary" -n '__fish_seen_subcommand_from trash; and __fish_seen_subcommand_from list' -l search -d 'Search text' -r
    complete -c "$binary" -n '__fish_seen_subcommand_from trash; and __fish_seen_subcommand_from move' -l reason -d 'Reason' -r
    complete -c "$binary" -n '__fish_seen_subcommand_from trash; and __fish_seen_subcommand_from move' -l actor -d 'Actor' -r
    complete -c "$binary" -n '__fish_seen_subcommand_from trash; and __fish_seen_subcommand_from move' -l yes -d 'Confirm trash move'
    complete -c "$binary" -n '__fish_seen_subcommand_from trash; and __fish_seen_subcommand_from restore' -l force -d 'Overwrite existing destination'
    complete -c "$binary" -n '__fish_seen_subcommand_from trash; and __fish_seen_subcommand_from purge' -l days -d 'Minimum age days' -r
    complete -c "$binary" -n '__fish_seen_subcommand_from trash; and __fish_seen_subcommand_from purge' -l dry-run -d 'Preview purge'

    complete -c "$binary" -n '__fish_seen_subcommand_from codectx; and not __fish_seen_subcommand_from analyze refresh summary status query exists' -a 'analyze refresh summary status query exists'
    complete -c "$binary" -n '__fish_seen_subcommand_from codectx; and __fish_seen_subcommand_from query' -a 'exports file function fn class' -d 'Query type'

    complete -c "$binary" -n '__fish_seen_subcommand_from signal; and not __fish_seen_subcommand_from collect' -a collect -d 'Collect Note to Self messages'
    complete -c "$binary" -n '__fish_seen_subcommand_from signal; and __fish_seen_subcommand_from collect' -l dry-run -d 'Preview without writing'
    complete -c "$binary" -n '__fish_seen_subcommand_from signal; and __fish_seen_subcommand_from collect' -l skip-route -d 'Extract raw notes only'
    complete -c "$binary" -n '__fish_seen_subcommand_from signal; and __fish_seen_subcommand_from collect' -l reprocess -d 'Re-route existing raw notes'
    complete -c "$binary" -n '__fish_seen_subcommand_from signal; and __fish_seen_subcommand_from collect' -l conversation-id -d 'Override conversation ID' -r

    complete -c "$binary" -n __fish_use_subcommand -a context -d 'Show read-only deployment context'
    complete -c "$binary" -n '__fish_seen_subcommand_from context' -l deployment -r -a '(__pa_deployments)' -d 'Deployment ID'
    complete -c "$binary" -n '__fish_seen_subcommand_from context' -l view -x -a 'context ticket git' -d 'Context view'
    complete -c "$binary" -n '__fish_seen_subcommand_from context' -l local -d 'Read Git context for the current directory'
    complete -c "$binary" -n '__fish_seen_subcommand_from context' -l json -d 'Output JSON'
    if test "$binary" != ppa
    complete -c "$binary" -f -n __pa_deploy_completing -l repo -d 'Registered key or primary path' -r -a '(__pa_projects)'
    end
end
