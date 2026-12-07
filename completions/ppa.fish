# Fish completions for ppa (pi-pa adapter)

set -g __ppa_completion_dir (dirname (status filename))

function __ppa_config_value --argument-names key
    set -l config_dir ~/.config/sinh-x/pa-platform
    if set -q PA_PLATFORM_CONFIG
        set config_dir "$PA_PLATFORM_CONFIG"
    end

    set -l config_file "$config_dir/config.yaml"
    if test -f "$config_file"
        string match -r "^\\s*$key:\\s*.+\$" < "$config_file" | string replace -r "^\\s*$key:\\s*" '' | string trim -c ' "' | string replace -r '^~(?=/|$)' "$HOME"
    end
end

function __ppa_team_dirs
    set -l dirs
    if set -q PA_PLATFORM_TEAMS; and test -d "$PA_PLATFORM_TEAMS"
        set -a dirs "$PA_PLATFORM_TEAMS"
    end

    set -l configured_teams (__ppa_config_value teams_dir)
    if test -d "$configured_teams"
        set -a dirs "$configured_teams"
    end

    set -l configured_home (__ppa_config_value config_dir)
    if test -d "$configured_home/teams"
        set -a dirs "$configured_home/teams"
    end

    if set -q PA_PLATFORM_HOME; and test -d "$PA_PLATFORM_HOME/teams"
        set -a dirs "$PA_PLATFORM_HOME/teams"
    end

    set -l source_teams $__ppa_completion_dir/../teams
    if test -d "$source_teams"
        set -a dirs "$source_teams"
    end

    set -l installed_teams $__ppa_completion_dir/../../pa-platform/teams
    if test -d "$installed_teams"
        set -a dirs "$installed_teams"
    end

    if test -d ~/.config/sinh-x/pa-platform/teams
        set -a dirs ~/.config/sinh-x/pa-platform/teams
    end

    printf '%s\n' $dirs
end

function __ppa_teams
    set -l dirs (__ppa_team_dirs)

    for dir in $dirs
        for file in $dir/*.yaml
            if test -f "$file"
                basename "$file" .yaml
            end
        end
    end | sort -u
end

function __ppa_deploy_team_candidates
    set -l dirs (__ppa_team_dirs)
    for dir in $dirs
        for file in $dir/*.yaml
            if test -f "$file"
                basename "$file" .yaml
            end
        end
    end | sort -u
end

function __ppa_team_file
    set -l team_name $argv[1]
    test -z "$team_name"; and return

    set -l dirs (__ppa_team_dirs)
    for dir in $dirs
        set -l file "$dir/$team_name.yaml"
        if test -f "$file"
            printf '%s\n' "$file"
            return
        end
    end
end

function __ppa_modes
    set -l team_name (__ppa_deploy_team_name)
    test -z "$team_name"; and return

    set -l team_file (__ppa_team_file "$team_name")
    if test -n "$team_file"
        set -l modes (string match -r '^\s+-\s+id:\s*.+$' < "$team_file" | string replace -r '^\s+-\s+id:\s*' '' | string trim -c ' "')
        if test (count $modes) -gt 0
            printf '%s\n' $modes
            return
        end
    end

    if command -q ppa
        set -l modes (ppa deploy "$team_name" --list-modes 2>/dev/null | awk 'NR>1 && $1 != "" {id=$1; $1=""; sub(/^[[:space:]]+/, ""); print id "\t" $0}')
        if test (count $modes) -gt 0
            printf '%s\n' $modes
            return
        end
    end
end

function __ppa_projects
    ppa repos list 2>/dev/null | awk 'NR>2 && NF>0 {print $1}'
end

function __ppa_deployments
    command -q ppa; or return

    ppa registry list --limit 100 2>/dev/null | awk 'NR>2 && $1 ~ /^d-/ {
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

function __ppa_ticket_ids
    command -q ppa; or return

    ppa ticket list 2>/dev/null | awk '/^[A-Z][A-Z0-9]*-[0-9]+[[:space:]]/ {
        id = $1;
        $1 = $2 = $3 = $4 = "";
        sub(/^[[:space:]]+/, "");
        if ($0 == "") $0 = "Ticket";
        print id "\t" $0;
    }'
end

# The CLI takes a direct ID or a subticket parent before any other arguments.
# -opc gives completed process tokens, excluding the token being completed.
function __ppa_ticket_needs_id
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

function __ppa_ticket_update_has_id
    set -l words (commandline -opc)
    test "$words[2]" = ticket; and test "$words[3]" = update; and string match -rq '^[A-Z][A-Z0-9]*-[0-9]+$' -- "$words[4]"
end

function __ppa_bulletin_ids
    ppa bulletin list 2>/dev/null | string match -rg 'B-[0-9]+'
end

function __ppa_trash_ids
    ppa trash list 2>/dev/null | string match -rg '^T-[0-9]+'
end

function __ppa_timer_names
    systemctl --user list-timers 'pa-*' --no-legend 2>/dev/null | string match -r 'pa-\S+\.timer' | string replace -r '^pa-' '' | string replace -r '\.timer$' '' | sort -u
end

function __ppa_assignees
    printf '%s\n' (__ppa_teams) sinh builder/team-manager | sort -u
end

function __ppa_completing_option_value
    set -l option $argv[1]
    set -l tokens (commandline -opc)
    test (count $tokens) -gt 0; or return 1
    test "$tokens[-1]" = "$option"
end

function __ppa_deploy_option_expects_value
    switch $argv[1]
        case --mode --objective --objective-file --evaluate-deployment --provider --model --team-model --agent-model --repo --ticket --timeout --resume --autonomy
            return 0
    end

    return 1
end

function __ppa_deploy_is_context
    set -l tokens (commandline -opc)
    test (count $tokens) -ge 2; or return 1
    test "$tokens[2]" = deploy
end

function __ppa_deploy_team_name
    __ppa_deploy_is_context; or return 1

    set -l tokens (commandline -opc)
    set -l expecting_value false

    for token in $tokens[3..-1]
        if test "$expecting_value" = true
            set expecting_value false
            continue
        end

        if string match -q -- '-*' $token
            if __ppa_deploy_option_expects_value "$token"
                set expecting_value true
            end
            continue
        end

        printf '%s\n' "$token"
        return 0
    end

    return 1
end

function __ppa_deploy_provider_name
    __ppa_deploy_is_context; or return 1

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
            if __ppa_deploy_option_expects_value "$token"
                continue
            end
        end
    end

    return 1
end

function __ppa_models_for_provider
    set -l provider (__ppa_deploy_provider_name)
    test -z "$provider"; and set provider opencode-go

    switch $provider
        case minimax
            printf '%s\n' \
                minimax/MiniMax-M2 \
                minimax/MiniMax-M2.1 \
                minimax/MiniMax-M2.5 \
                minimax/MiniMax-M2.5-highspeed \
                minimax/MiniMax-M2.7 \
                minimax/MiniMax-M2.7-highspeed \
                minimax-coding-plan/MiniMax-M2 \
                minimax-coding-plan/MiniMax-M2.1 \
                minimax-coding-plan/MiniMax-M2.5 \
                minimax-coding-plan/MiniMax-M2.5-highspeed \
                minimax-coding-plan/MiniMax-M2.7 \
                minimax-coding-plan/MiniMax-M2.7-highspeed
        case openai
            printf '%s\n' \
                openai/gpt-5.2 \
                openai/gpt-5.3-codex \
                openai/gpt-5.3-codex-spark \
                openai/gpt-5.4 \
                openai/gpt-5.4-fast \
                openai/gpt-5.4-mini \
                openai/gpt-5.4-mini-fast \
                openai/gpt-5.5 \
                openai/gpt-5.5-fast \
                openai/gpt-5.5-pro
        case deepseek
            printf '%s\n' \
                deepseek/deepseek-chat \
                deepseek/deepseek-reasoner \
                deepseek/deepseek-v4-flash \
                deepseek/deepseek-v4-pro
        case ollama-cloud
            printf '%s\n' \
                ollama-cloud/cogito-2.1:671b \
                ollama-cloud/deepseek-v3.1:671b \
                ollama-cloud/deepseek-v3.2 \
                ollama-cloud/deepseek-v4-flash \
                ollama-cloud/deepseek-v4-pro \
                ollama-cloud/devstral-2:123b \
                ollama-cloud/devstral-small-2:24b \
                ollama-cloud/gemini-3-flash-preview \
                ollama-cloud/gemma3:12b \
                ollama-cloud/gemma3:27b \
                ollama-cloud/gemma3:4b \
                ollama-cloud/gemma4:31b \
                ollama-cloud/glm-4.6 \
                ollama-cloud/glm-4.7 \
                ollama-cloud/glm-5 \
                ollama-cloud/glm-5.1 \
                ollama-cloud/gpt-oss:120b \
                ollama-cloud/gpt-oss:20b \
                ollama-cloud/kimi-k2-thinking \
                ollama-cloud/kimi-k2:1t \
                ollama-cloud/kimi-k2.5 \
                ollama-cloud/kimi-k2.6 \
                ollama-cloud/minimax-m2 \
                ollama-cloud/minimax-m2.1 \
                ollama-cloud/minimax-m2.5 \
                ollama-cloud/minimax-m2.7 \
                ollama-cloud/ministral-3:14b \
                ollama-cloud/ministral-3:3b \
                ollama-cloud/ministral-3:8b \
                ollama-cloud/mistral-large-3:675b \
                ollama-cloud/nemotron-3-nano:30b \
                ollama-cloud/nemotron-3-super \
                ollama-cloud/qwen3-coder-next \
                ollama-cloud/qwen3-coder:480b \
                ollama-cloud/qwen3-next:80b \
                ollama-cloud/qwen3-vl:235b \
                ollama-cloud/qwen3-vl:235b-instruct \
                ollama-cloud/qwen3.5:397b \
                ollama-cloud/rnj-1:8b
        case 'opencode-go' '*'
            printf '%s\n' \
                opencode-go/deepseek-v4-flash \
                opencode-go/deepseek-v4-pro \
                opencode-go/glm-5 \
                opencode-go/glm-5.1 \
                opencode-go/kimi-k2.5 \
                opencode-go/kimi-k2.6 \
                opencode-go/mimo-v2.5 \
                opencode-go/mimo-v2.5-pro \
                opencode-go/minimax-m2.5 \
                opencode-go/minimax-m2.7 \
                opencode-go/qwen3.5-plus \
                opencode-go/qwen3.6-plus
    end
end

function __ppa_deploy_has_team
    set -l team_name (__ppa_deploy_team_name)
    test -n "$team_name"; or return 1
    contains -- "$team_name" (__ppa_deploy_team_candidates)
end

function __ppa_deploy_completing_option_value
    __ppa_deploy_is_context; or return 1

    set -l tokens (commandline -opc)
    test (count $tokens) -gt 0; or return 1
    __ppa_deploy_option_expects_value "$tokens[-1]"
end

function __ppa_deploy_needs_team
    __ppa_deploy_is_context; or return 1
    __ppa_deploy_completing_option_value; and return 1
    __ppa_deploy_has_team; and return 1
    return 0
end

function __ppa_deploy_should_offer_options
    __ppa_deploy_is_context; or return 1
    __ppa_deploy_has_team; or return 1
    __ppa_deploy_completing_option_value; and return 1
    return 0
end

function __ppa_deploy_completing
    __ppa_deploy_is_context
end

# Only the actual general-server start/restart paths accept this opt-in.
# Do not offer it for stop/status or the Pi-only document review listener.
function __ppa_serve_can_start
    set -l words (commandline -opc)
    if test "$words[2]" = restart
        return 0
    end
    test "$words[2]" = serve; and not contains -- "$words[3]" stop status
end

complete -c ppa -f

complete -c ppa -n __fish_use_subcommand -a artifact -d 'Render companions; owned review requires selected managed runtime'
complete -c ppa -n '__fish_seen_subcommand_from artifact; and test (count (commandline -opc)) -eq 2' -a 'render review' -d 'Artifact operation'
complete -c ppa -n '__fish_seen_subcommand_from artifact; and __fish_seen_subcommand_from review; and test (count (commandline -opc)) -eq 3' -a 'start status stop feedback' -d 'Owned review operation; prerequisites apply'
complete -c ppa -n '__fish_seen_subcommand_from artifact; and __fish_seen_subcommand_from render' -l source -r -d 'Absolute UTF-8 Markdown source'
complete -c ppa -n '__fish_seen_subcommand_from artifact; and __fish_seen_subcommand_from render' -l output-dir -r -d 'Previously absent authorized companion directory'
complete -c ppa -n '__fish_seen_subcommand_from artifact; and __fish_seen_subcommand_from review; and __fish_seen_subcommand_from start' -l manifest -r -d 'Absolute companion manifest'
complete -c ppa -n '__fish_seen_subcommand_from artifact; and __fish_seen_subcommand_from review; and __fish_seen_subcommand_from status stop feedback' -l session -r -d 'Opaque session ID (not a path or PID)'
complete -c ppa -n '__fish_seen_subcommand_from artifact; and __fish_seen_subcommand_from review; and __fish_seen_subcommand_from feedback' -l output -r -d 'Absolute feedback export target'
complete -c ppa -n '__fish_seen_subcommand_from artifact; and __fish_seen_subcommand_from review; and __fish_seen_subcommand_from feedback' -l timeout-ms -r -d 'Integer 0..30000 (default 1000)'
complete -c ppa -n '__fish_seen_subcommand_from artifact' -l json -d 'Required v1 JSON success envelope'
complete -c ppa -n '__fish_seen_subcommand_from artifact' -l help -d 'Side-effect-free prerequisites and interface help'

complete -c ppa -n __fish_use_subcommand -a repos -d 'Manage repositories'
complete -c ppa -n __fish_use_subcommand -a repository -d 'Inspect or safely quarantine repository ownership evidence'
complete -c ppa -n __fish_use_subcommand -a status -d 'Show deployment status'
complete -c ppa -n __fish_use_subcommand -a deploy -d 'Deploy an agent team'
complete -c ppa -n __fish_use_subcommand -a evaluate -d 'Evaluate a completed deployment'
complete -c ppa -n __fish_use_subcommand -a serve -d 'Start API server through adapter hook'
complete -c ppa -n __fish_use_subcommand -a stop -d 'Stop API server through adapter hook'
complete -c ppa -n __fish_use_subcommand -a restart -d 'Restart API server through adapter hook'
complete -c ppa -n __fish_use_subcommand -a serve-status -d 'Show API server status through adapter hook'
complete -c ppa -n '__fish_seen_subcommand_from serve; and not __fish_seen_subcommand_from stop restart status' -a 'stop restart status' -d 'Serve action'
complete -c ppa -n __ppa_serve_can_start -l local-review -d 'Opt in to loopback local-unverified review; no authentication or runner grant'
complete -c ppa -n __fish_use_subcommand -a schedule -d 'Schedule a systemd timer'
complete -c ppa -n __fish_use_subcommand -a timers -d 'List PA systemd timers'
complete -c ppa -n __fish_use_subcommand -a remove-timer -d 'Remove a systemd timer'
complete -c ppa -n __fish_use_subcommand -a board -d 'Show kanban board'
complete -c ppa -n __fish_use_subcommand -a teams -d 'List teams'
complete -c ppa -n __fish_use_subcommand -a registry -d 'Manage deployment registry'
complete -c ppa -n __fish_use_subcommand -a ticket -d 'Manage tickets'
complete -c ppa -n __fish_use_subcommand -a bulletin -d 'Manage bulletins'
complete -c ppa -n __fish_use_subcommand -a health -d 'Generate health report'
complete -c ppa -n __fish_use_subcommand -a trash -d 'Manage trash'
complete -c ppa -n __fish_use_subcommand -a codectx -d 'Analyze and query code context'
complete -c ppa -n __fish_use_subcommand -a signal -d 'Collect Signal Note to Self messages'
complete -c ppa -n __fish_use_subcommand -a pi -d 'Manage Pi package registration'
complete -c ppa -n '__fish_seen_subcommand_from pi; and not __fish_seen_subcommand_from setup status remove' -a 'setup status remove'
complete -c ppa -n '__fish_seen_subcommand_from pi; and __fish_seen_subcommand_from setup status remove' -l local -d 'Use project-local .pi settings'

complete -c ppa -n '__fish_seen_subcommand_from repos; and not __fish_seen_subcommand_from list' -a list -d 'List repositories'
complete -c ppa -n '__fish_seen_subcommand_from repository; and not __fish_seen_subcommand_from inspect quarantine' -a 'inspect quarantine' -d 'Repository ownership action'
complete -c ppa -f -n '__fish_seen_subcommand_from repository; and __fish_seen_subcommand_from inspect quarantine' -l repo -d 'Registered repository key or exact configured path' -r -a '(__ppa_projects)'
complete -c ppa -n '__fish_seen_subcommand_from repository; and __fish_seen_subcommand_from quarantine' -l expected-evidence -d 'Expected evidence identity from repository inspect' -r

complete -c ppa -n __ppa_deploy_needs_team -a '(__ppa_deploy_team_candidates)' -d 'Team name'
complete -c ppa -f -n __ppa_deploy_should_offer_options -a '--mode --objective --objective-file --evaluate-deployment --list-modes --validate --provider --model --team-model --agent-model --background --dry-run --repo --ticket --timeout --resume --autonomy --force' -d 'Deploy option'
complete -c ppa -f -n __ppa_deploy_completing -l mode -d 'Deploy mode' -r -a '(__ppa_modes)'
complete -c ppa -n __ppa_deploy_completing -l objective -d 'Deployment objective' -r
complete -c ppa -n __ppa_deploy_completing -l objective-file -d 'Objective from file' -r
complete -c ppa -n __ppa_deploy_completing -l list-modes -d 'List available deploy modes'
complete -c ppa -n __ppa_deploy_completing -l validate -d 'Validate team config'
complete -c ppa -f -n __ppa_deploy_completing -l provider -d 'Pi provider override (openai/openai-codex)' -r -a 'openai openai-codex'
complete -c ppa -f -n __ppa_deploy_completing -l model -d 'Model' -r -a 'gpt-6.1-sol openai/gpt-6.1-sol'
complete -c ppa -f -n __ppa_deploy_completing -l team-model -d 'Deprecated model alias (PAP-147)' -r -a 'gpt-6.1-sol openai/gpt-6.1-sol'
complete -c ppa -f -n __ppa_deploy_completing -l agent-model -d 'Unsupported per-agent model override (PAP-148)' -r
complete -c ppa -n __ppa_deploy_completing -l background -d 'Run detached/headless'
complete -c ppa -n __ppa_deploy_completing -l dry-run -d 'Generate primer without invoking runtime'
complete -c ppa -n __ppa_deploy_completing -l force -d 'Recover stale or malformed builder ownership evidence'
complete -c ppa -n __ppa_deploy_completing -l ticket-worktree -d 'Select existing ticket worktree (non-builder; --ticket required)'
complete -c ppa -f -n __ppa_deploy_completing -l repo -d 'Registered key or primary path; PPA omission may infer authenticated linked-worktree CWD' -r -a '(__ppa_projects)'
complete -c ppa -f -n __ppa_deploy_completing -l ticket -d 'Ticket ID' -r -a '(__ppa_ticket_ids)'
complete -c ppa -n __ppa_deploy_completing -l timeout -d 'Timeout seconds' -r
complete -c ppa -f -n __ppa_deploy_completing -l resume -d 'Resume from deployment ID' -r -a '(__ppa_deployments)'
complete -c ppa -f -n __ppa_deploy_completing -l autonomy -d 'Autonomy level' -r -a 'low medium high'
complete -c ppa -f -n '__fish_seen_subcommand_from deploy evaluate' -l evaluate-deployment -d 'Deployment to evaluate' -r -a '(__ppa_deployments)'
complete -c ppa -f -n '__fish_seen_subcommand_from evaluate; and string match -q "d-*" -- (commandline -ct)' -a '(__ppa_deployments)' -d 'Deployment to evaluate'
complete -c ppa -n '__fish_seen_subcommand_from evaluate' -l background -d 'Run detached/headless'
complete -c ppa -n '__fish_seen_subcommand_from evaluate' -l dry-run -d 'Generate evaluator primer without invoking runtime'
complete -c ppa -n '__fish_seen_subcommand_from evaluate' -l record -d 'Store evaluator result'
complete -c ppa -f -n '__fish_seen_subcommand_from evaluate' -l evaluator-deployment -d 'Evaluator deployment ID' -r -a '(__ppa_deployments)'
complete -c ppa -r -n '__fish_seen_subcommand_from evaluate' -l report-path -d 'Evaluator report path'
complete -c ppa -n '__fish_seen_subcommand_from evaluate' -l overall -d 'Overall evaluator score' -r
complete -c ppa -n '__fish_seen_subcommand_from evaluate' -l human-agency -d 'Human Agency score' -r
complete -c ppa -f -n '__fish_seen_subcommand_from evaluate' -l ticket -d 'Ticket ID' -r -a '(__ppa_ticket_ids)'
complete -c ppa -f -n '__fish_seen_subcommand_from evaluate' -l repo -d 'Registered repository key or exact configured path' -r -a '(__ppa_projects)'
complete -c ppa -n '__fish_seen_subcommand_from evaluate' -l timeout -d 'Timeout seconds' -r
complete -c ppa -f -n '__fish_seen_subcommand_from evaluate' -l provider -d 'Pi provider (openai/openai-codex)' -r -a 'openai openai-codex'
complete -c ppa -f -n '__fish_seen_subcommand_from evaluate' -l model -d 'Pi model (default gpt-6.1-sol)' -r -a 'gpt-6.1-sol openai/gpt-6.1-sol'
complete -c ppa -f -n '__fish_seen_subcommand_from evaluate' -l team-model -d 'Deprecated model alias (PAP-147)' -r


complete -c ppa -n '__fish_seen_subcommand_from status; and not __fish_seen_subcommand_from artifact; and string match -q "d-*" -- (commandline -ct)' -a '(__ppa_deployments)' -d 'Deployment'
complete -c ppa -n '__fish_seen_subcommand_from status; and not __fish_seen_subcommand_from artifact' -l running -d 'Only running deployments'
complete -c ppa -n '__fish_seen_subcommand_from status; and not __fish_seen_subcommand_from artifact' -l today -d 'Only today deployments'
complete -c ppa -n '__fish_seen_subcommand_from status; and not __fish_seen_subcommand_from artifact' -l team -d 'Filter by team' -r -a '(__ppa_teams)'
complete -c ppa -n '__fish_seen_subcommand_from status; and not __fish_seen_subcommand_from artifact' -l recent -d 'Limit recent deployments' -r
complete -c ppa -n '__fish_seen_subcommand_from status; and not __fish_seen_subcommand_from artifact' -l wait -d 'Check whether deployment is terminal'
complete -c ppa -n '__fish_seen_subcommand_from status; and not __fish_seen_subcommand_from artifact' -l report -d 'Show work report for deployment'
complete -c ppa -n '__fish_seen_subcommand_from status; and not __fish_seen_subcommand_from artifact' -l artifacts -d 'List deployment artifact files'
complete -c ppa -n '__fish_seen_subcommand_from status; and not __fish_seen_subcommand_from artifact' -l activity -d 'Show deployment activity timeline'

complete -c ppa -n '__fish_seen_subcommand_from schedule; and test (count (commandline -opc)) -eq 2' -a '(__ppa_teams) daily:plan daily:progress daily:end signal:collect' -d 'Schedule spec'
complete -c ppa -f -n '__fish_seen_subcommand_from schedule; and test (count (commandline -opc)) -eq 3' -a 'hourly daily weekly monthly' -d 'Repeat interval'
complete -c ppa -f -n '__fish_seen_subcommand_from schedule' -l repeat -d 'Repeat interval' -r -a 'hourly daily weekly monthly'
complete -c ppa -n '__fish_seen_subcommand_from schedule' -l time -d 'Time HH:MM' -r
complete -c ppa -n '__fish_seen_subcommand_from schedule' -l command -d 'Command written to systemd unit' -r
complete -c ppa -n '__fish_seen_subcommand_from schedule' -l dry-run -d 'Preview systemd units without writing'
complete -c ppa -n '__fish_seen_subcommand_from remove-timer' -a '(__ppa_timer_names)' -d 'Timer name'
complete -c ppa -n '__fish_seen_subcommand_from remove-timer' -l dry-run -d 'Preview removal'
complete -c ppa -n '__fish_seen_subcommand_from remove-timer' -l yes -d 'Confirm removal'

complete -c ppa -n '__fish_seen_subcommand_from board' -l project -d 'Filter by project' -r
complete -c ppa -n '__fish_seen_subcommand_from board; and __ppa_completing_option_value --project' -a '(__ppa_projects)'
complete -c ppa -n '__fish_seen_subcommand_from board' -l assignee -d 'Filter by assignee' -r -a '(__ppa_assignees)'
complete -c ppa -n '__fish_seen_subcommand_from board' -l all -d 'Accepted for compatibility'
complete -c ppa -n '__fish_seen_subcommand_from board' -l include-archived -d 'Include archived tickets'

complete -c ppa -n '__fish_seen_subcommand_from teams; and not __fish_seen_subcommand_from (__ppa_teams)' -a '(__ppa_teams)' -d 'Team name'
complete -c ppa -n '__fish_seen_subcommand_from teams' -l all -d 'Include backlog and archived tickets'

complete -c ppa -n '__fish_seen_subcommand_from registry; and not __fish_seen_subcommand_from list show complete update amend search analytics clean sweep' -a 'list show complete update amend search analytics clean sweep'
complete -c ppa -n '__fish_seen_subcommand_from registry; and __fish_seen_subcommand_from show complete update amend' -a '(__ppa_deployments)' -d 'Deployment ID'
complete -c ppa -n '__fish_seen_subcommand_from registry; and __fish_seen_subcommand_from list' -l team -d 'Filter by team' -r -a '(__ppa_teams)'
complete -c ppa -f -n '__fish_seen_subcommand_from registry; and __fish_seen_subcommand_from list' -l status -d 'Filter by status' -r -a 'running success partial failed crashed dead unknown'
complete -c ppa -f -n '__fish_seen_subcommand_from registry; and __fish_seen_subcommand_from list' -l ticket -d 'Filter by projected current ticket' -r -a '(__ppa_ticket_ids)'
complete -c ppa -n '__fish_seen_subcommand_from registry; and __fish_seen_subcommand_from list' -l since -d 'Filter since date' -r
complete -c ppa -n '__fish_seen_subcommand_from registry; and __fish_seen_subcommand_from list search' -l limit -d 'Limit results' -r
complete -c ppa -f -n '__fish_seen_subcommand_from registry; and __fish_seen_subcommand_from complete update' -l status -d 'Completion status' -r -a 'success partial failed'
complete -c ppa -n '__fish_seen_subcommand_from registry; and __fish_seen_subcommand_from complete update amend' -l summary -d 'Summary text' -r
complete -c ppa -n '__fish_seen_subcommand_from registry; and __fish_seen_subcommand_from complete update amend' -l log-file -d 'Session log path' -r
complete -c ppa -f -n '__fish_seen_subcommand_from registry; and __fish_seen_subcommand_from complete update' -l rating-source -d 'Rating source' -r -a 'agent system user'
complete -c ppa -n '__fish_seen_subcommand_from registry; and __fish_seen_subcommand_from complete update' -l rating-overall -d 'Overall rating 0-5' -r
complete -c ppa -n '__fish_seen_subcommand_from registry; and __fish_seen_subcommand_from complete update' -l rating-productivity -d 'Productivity rating 0-5' -r
complete -c ppa -n '__fish_seen_subcommand_from registry; and __fish_seen_subcommand_from complete update' -l rating-quality -d 'Quality rating 0-5' -r
complete -c ppa -n '__fish_seen_subcommand_from registry; and __fish_seen_subcommand_from complete update' -l rating-efficiency -d 'Efficiency rating 0-5' -r
complete -c ppa -n '__fish_seen_subcommand_from registry; and __fish_seen_subcommand_from complete update' -l rating-insight -d 'Insight rating 0-5' -r
complete -c ppa -n '__fish_seen_subcommand_from registry; and __fish_seen_subcommand_from complete' -l fallback -d 'Fallback completion marker'
complete -c ppa -n '__fish_seen_subcommand_from registry; and __fish_seen_subcommand_from update' -l note -d 'Free-text update note' -r
complete -c ppa -f -n '__fish_seen_subcommand_from registry; and __fish_seen_subcommand_from update' -l ticket -d 'Associate same-project ticket' -r -a '(__ppa_ticket_ids)'
complete -c ppa -f -n '__fish_seen_subcommand_from registry; and __fish_seen_subcommand_from update' -l expected-ticket -d 'Expected current ticket or none' -r -a 'none (__ppa_ticket_ids)'
complete -c ppa -n '__fish_seen_subcommand_from registry; and __fish_seen_subcommand_from update' -l actor -d 'Ticket association audit actor' -r
complete -c ppa -n '__fish_seen_subcommand_from registry; and __fish_seen_subcommand_from update' -l reason -d 'Ticket association reason' -r
complete -c ppa -f -n '__fish_seen_subcommand_from registry; and __fish_seen_subcommand_from analytics' -l view -d 'Analytics view' -r -a 'daily teams ratings'
complete -c ppa -n '__fish_seen_subcommand_from registry; and __fish_seen_subcommand_from analytics' -l team -d 'Filter by team' -r -a '(__ppa_teams)'
complete -c ppa -n '__fish_seen_subcommand_from registry; and __fish_seen_subcommand_from analytics' -l since -d 'Filter since date' -r
complete -c ppa -n '__fish_seen_subcommand_from registry; and __fish_seen_subcommand_from clean' -l threshold -d 'Orphan threshold hours' -r
complete -c ppa -n '__fish_seen_subcommand_from registry; and __fish_seen_subcommand_from clean' -l dry-run -d 'Preview only'
complete -c ppa -n '__fish_seen_subcommand_from registry; and __fish_seen_subcommand_from clean' -l mark-dead -d 'Mark orphans as crashed'
complete -c ppa -n '__fish_seen_subcommand_from registry; and __fish_seen_subcommand_from sweep' -l dry-run -d 'Preview only'
complete -c ppa -n '__fish_seen_subcommand_from registry; and __fish_seen_subcommand_from sweep' -l fix -d 'Write fallback markers'

complete -c ppa -n '__fish_seen_subcommand_from ticket; and not __fish_seen_subcommand_from create update list show attach comment move delete check-refs subticket archive unarchive document' -a 'create update list show attach comment move delete check-refs subticket archive unarchive'
complete -c ppa -f -n __ppa_ticket_needs_id -a '(__ppa_ticket_ids)'
complete -c ppa -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from create' -l project -d 'Project' -r -a '(__ppa_projects)'
complete -c ppa -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from create' -l title -d 'Title' -r
complete -c ppa -f -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from create list' -l type -d 'Ticket type' -r -a 'feature bug task review-request work-report fyi idea question'
complete -c ppa -f -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from create list update' -l priority -d 'Priority' -r -a 'critical high medium low'
complete -c ppa -f -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from create update' -l estimate -d 'Estimate' -r -a 'XS S M L XL'
complete -c ppa -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from create list update' -l assignee -d 'Assignee' -r -a '(__ppa_assignees)'
complete -c ppa -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from create' -l summary -d 'Summary' -r
complete -c ppa -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from create' -l description -d 'Description' -r
complete -c ppa -f -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from create list update' -l status -d 'Status' -r -a 'idea requirement-review pending-approval pending-implementation implementing review-uat done rejected cancelled'
complete -c ppa -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from create list update' -l tags -d 'Tags' -r
complete -c ppa -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from list' -l project -d 'Project' -r
complete -c ppa -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from list; and __ppa_completing_option_value --project' -a '(__ppa_projects)'
complete -c ppa -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from list' -l search -d 'Search text' -r
complete -c ppa -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from list' -l exclude-tags -d 'Excluded tags' -r
complete -c ppa -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from list' -l all -d 'Include terminal, archived, and backlog tickets while retaining explicit filters'
complete -c ppa -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from list' -l archived -d 'Only archived tickets'
complete -c ppa -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from list show' -l json -d 'Output JSON'
complete -c ppa -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from update create comment move delete attach' -l actor -d 'Actor' -r
complete -c ppa -f -n __ppa_ticket_update_has_id -l blocked-by -d 'Blocking ticket IDs' -r -a '(__ppa_ticket_ids)'
complete -c ppa -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from update' -l doc-ref -d 'Add doc reference' -r
complete -c ppa -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from update' -l doc-ref-primary -d 'Make doc-ref primary'
complete -c ppa -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from update' -l remove-doc-ref -d 'Remove doc reference' -r
complete -c ppa -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from update' -l linked-branch -d 'Plan or authenticate branch repo|branch' -r
complete -c ppa -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from update' -l linked-commit -d 'Link commit repo|sha|message|author|timestamp' -r
complete -c ppa -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from update' -l remove-linked-branch -d 'Remove linked branch' -r
complete -c ppa -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from update' -l remove-linked-commit -d 'Remove linked commit' -r
complete -c ppa -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from update' -l force -d 'Suppress doc-ref warnings'
complete -c ppa -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from update' -l title -d 'Update ticket title' -r
complete -c ppa -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from update' -l summary -d 'Update ticket summary' -r
complete -c ppa -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from update' -l description -d 'Update ticket description' -r
complete -c ppa -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from update' -l archive -d 'Archive ticket (terminal status only)'
complete -c ppa -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from attach' -l file -d 'File or doc-ref path' -r
complete -c ppa -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from comment' -l author -d 'Comment author' -r -a '(__ppa_assignees)'
complete -c ppa -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from comment' -l content -d 'Comment content' -r
complete -c ppa -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from comment' -l content-file -d 'Content from file' -r
complete -c ppa -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from move check-refs' -l project -d 'Target project' -r -a '(__ppa_projects)'
complete -c ppa -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from delete' -l force -d 'Hard delete'
complete -c ppa -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from delete' -l yes -d 'Confirm hard delete'
complete -c ppa -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from subticket; and not __fish_seen_subcommand_from create update complete list' -a 'create update complete list'
complete -c ppa -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from subticket create' -l title -d 'Subticket title' -r
complete -c ppa -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from subticket create' -l summary -d 'Subticket summary' -r
complete -c ppa -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from subticket create' -l assignee -d 'Assignee' -r -a '(__ppa_assignees)'
complete -c ppa -f -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from subticket create' -l priority -d 'Priority' -r -a 'critical high medium low'
complete -c ppa -f -n '__fish_seen_subcommand_from ticket; and __fish_seen_subcommand_from subticket create' -l estimate -d 'Estimate' -r -a 'XS S M L XL'

complete -c ppa -n '__fish_seen_subcommand_from bulletin; and not __fish_seen_subcommand_from list create resolve' -a 'list create resolve'
complete -c ppa -n '__fish_seen_subcommand_from bulletin; and __fish_seen_subcommand_from resolve' -a '(__ppa_bulletin_ids)' -d 'Bulletin ID'
complete -c ppa -n '__fish_seen_subcommand_from bulletin; and __fish_seen_subcommand_from create' -l title -d 'Title' -r
complete -c ppa -n '__fish_seen_subcommand_from bulletin; and __fish_seen_subcommand_from create' -l block -d 'Block target' -r -a 'all (__ppa_teams)'
complete -c ppa -n '__fish_seen_subcommand_from bulletin; and __fish_seen_subcommand_from create' -l except -d 'Excluded teams' -r -a '(__ppa_teams)'
complete -c ppa -n '__fish_seen_subcommand_from bulletin; and __fish_seen_subcommand_from create' -l message -d 'Message' -r

complete -c ppa -n '__fish_seen_subcommand_from health' -l json -d 'Output JSON'
complete -c ppa -n '__fish_seen_subcommand_from health' -l save -d 'Save snapshot'
complete -c ppa -n '__fish_seen_subcommand_from health' -l primer-summary -d 'Compact primer summary'
complete -c ppa -n '__fish_seen_subcommand_from health' -l history -d 'Show health snapshot history'
complete -c ppa -n '__fish_seen_subcommand_from health' -l days -d 'Window days' -r
complete -c ppa -n '__fish_seen_subcommand_from health' -l since -d 'Window since date' -r

complete -c ppa -n '__fish_seen_subcommand_from trash; and not __fish_seen_subcommand_from list move show restore purge' -a 'list move show restore purge'
complete -c ppa -n '__fish_seen_subcommand_from trash; and __fish_seen_subcommand_from show restore' -a '(__ppa_trash_ids)' -d 'Trash ID'
complete -c ppa -f -n '__fish_seen_subcommand_from trash; and __fish_seen_subcommand_from list' -l status -d 'Status' -r -a 'trashed restored purged'
complete -c ppa -f -n '__fish_seen_subcommand_from trash; and __fish_seen_subcommand_from list move' -l type -d 'File type' -r -a 'skill team objective mode other'
complete -c ppa -n '__fish_seen_subcommand_from trash; and __fish_seen_subcommand_from list' -l search -d 'Search text' -r
complete -c ppa -n '__fish_seen_subcommand_from trash; and __fish_seen_subcommand_from move' -l reason -d 'Reason' -r
complete -c ppa -n '__fish_seen_subcommand_from trash; and __fish_seen_subcommand_from move' -l actor -d 'Actor' -r
complete -c ppa -n '__fish_seen_subcommand_from trash; and __fish_seen_subcommand_from move' -l yes -d 'Confirm trash move'
complete -c ppa -n '__fish_seen_subcommand_from trash; and __fish_seen_subcommand_from restore' -l force -d 'Overwrite existing destination'
complete -c ppa -n '__fish_seen_subcommand_from trash; and __fish_seen_subcommand_from purge' -l days -d 'Minimum age days' -r
complete -c ppa -n '__fish_seen_subcommand_from trash; and __fish_seen_subcommand_from purge' -l dry-run -d 'Preview purge'

complete -c ppa -n '__fish_seen_subcommand_from codectx; and not __fish_seen_subcommand_from analyze refresh summary status query exists' -a 'analyze refresh summary status query exists'
complete -c ppa -n '__fish_seen_subcommand_from codectx; and __fish_seen_subcommand_from query' -a 'exports file function fn class' -d 'Query type'

complete -c ppa -n '__fish_seen_subcommand_from signal; and not __fish_seen_subcommand_from collect' -a collect -d 'Collect Note to Self messages'
complete -c ppa -n '__fish_seen_subcommand_from signal; and __fish_seen_subcommand_from collect' -l dry-run -d 'Preview without writing'
complete -c ppa -n '__fish_seen_subcommand_from signal; and __fish_seen_subcommand_from collect' -l skip-route -d 'Extract raw notes only'
complete -c ppa -n '__fish_seen_subcommand_from signal; and __fish_seen_subcommand_from collect' -l reprocess -d 'Re-route existing raw notes'
complete -c ppa -n '__fish_seen_subcommand_from signal; and __fish_seen_subcommand_from collect' -l conversation-id -d 'Override conversation ID' -r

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
complete -c ppa -n '__fish_seen_subcommand_from sessions; and __fish_seen_subcommand_from dashboard' -l raw-diffs -d 'Allow unscreened diffs after a local browser tab is unlocked'
complete -c ppa -n '__fish_seen_subcommand_from sessions; and __fish_seen_subcommand_from dashboard' -l help -d 'Show dashboard trust boundary without listening'

# Pi-only document discovery and unauthenticated local-unverified v2 review
function __ppa_document_path
    set -l words (commandline -opc)
    test (count $words) -eq (math 1 + (count $argv)); or return 1
    test (string join / -- $words[2..-1]) = (string join / -- $argv)
end
complete -c ppa -n __fish_use_subcommand -a document -d 'Document discovery and local-unverified review'
complete -c ppa -n '__ppa_document_path document' -a describe -d 'Describe exact native document fields'
complete -c ppa -n '__ppa_document_path document' -a review -d 'Inspect or decide eligible v2 reviews; no authentication'
complete -c ppa -n '__ppa_document_path document' -l help -d 'Show document interface help'
complete -c ppa -n '__ppa_document_path document describe' -l format -r -a json
complete -c ppa -n '__ppa_document_path document review' -l request-stdin -d 'Read one strict local review JSON request; may persist a decision'
complete -c ppa -n '__ppa_document_path document review' -a serve -d 'Explicitly expose local review on numeric loopback'
complete -c ppa -n '__ppa_document_path document review' -l help -d 'Show local review grammar and trust limits'
complete -c ppa -n '__ppa_document_path document review serve' -l port -r -d 'Required loopback port (1–65535)'
complete -c ppa -n '__ppa_document_path document review serve' -l help -d 'Show local review server help'
complete -c ppa -n '__ppa_document_path ticket' -a document -d 'Inspect or edit ordinary ticket links'
complete -c ppa -f -n '__ppa_document_path ticket document' -l request -r -d 'One pa-ticket-reference/v1 JSON request'
complete -c ppa -n '__ppa_document_path ticket document' -l help -d 'Show ordinary ticket link grammar'

# Shared advisory operation contract; domain failures are data
complete -c ppa -n __fish_use_subcommand -a operation -d 'Factual capabilities and bounded checks'
complete -c ppa -n '__fish_seen_subcommand_from operation; and not __fish_seen_subcommand_from capabilities run' -a 'capabilities run'
complete -c ppa -n '__fish_seen_subcommand_from operation' -l format -r -a pa-operation-result/v1
complete -c ppa -n '__fish_seen_subcommand_from operation run' -l command -r -d 'Safe bounded shell command'
complete -c ppa -n '__fish_seen_subcommand_from operation run' -l timeout -r -d 'Per-operation seconds (max 14400)'

# Pi-only auto inspection and native foreground owners; no choice or approval flags
complete -c ppa -n __fish_use_subcommand -a auto -d 'Inspect or resume PAP/PAPC work; native human choices only'
complete -c ppa -n '__fish_seen_subcommand_from auto; and not __fish_seen_subcommand_from scan list status tick units shortlist policy' -a 'scan list status tick units shortlist policy'
complete -c ppa -n '__fish_seen_subcommand_from auto; and __fish_seen_subcommand_from policy; and not __fish_seen_subcommand_from status adopt revoke withdraw' -a 'status adopt revoke withdraw'
complete -c ppa -n '__fish_seen_subcommand_from auto; and __fish_seen_subcommand_from shortlist' -l view -r -d 'Inspect an exact saved shortlist UUID; read-only'
complete -c ppa -n '__fish_seen_subcommand_from auto; and not __fish_seen_subcommand_from adopt revoke withdraw' -l json -d 'Versioned observation, not a grant'
complete -c ppa -n '__fish_seen_subcommand_from auto; and not __fish_seen_subcommand_from policy' -l section -r -a 'candidates excluded all'
complete -c ppa -n '__fish_seen_subcommand_from auto; and not __fish_seen_subcommand_from policy' -l page -r -d 'One-based page (100 entries) '
