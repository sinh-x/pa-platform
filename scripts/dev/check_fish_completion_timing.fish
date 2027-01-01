#!/usr/bin/env fish

set -l script_dir (dirname (status filename))
set -l repo_root (cd "$script_dir/../.."; and pwd)
for binary in ppa cpa pa
    set -l completion_file "$repo_root/completions/$binary.fish"
    if not test -f "$completion_file"
        echo "Missing completion file: $completion_file" >&2
        exit 1
    end
    complete -c $binary -e
    source "$completion_file"; or exit 1
end

function __pa_completion_threshold --argument-names env_name default_ms
    set -l threshold $default_ms
    if set -q $env_name
        set threshold $$env_name
    end

    if not string match -rq '^[0-9]+$' -- "$threshold"
        echo "Invalid threshold $env_name=$threshold; expected milliseconds as an integer" >&2
        exit 1
    end

    echo $threshold
end

function __pa_completion_elapsed_ms --argument-names commandline
    set -l start (date +%s%3N)
    complete -C "$commandline" >/dev/null
    set -l end (date +%s%3N)
    math "$end - $start"
end

function __pa_completion_check --argument-names name commandline threshold
    complete -C "$commandline" >/dev/null

    set -l runs
    for run in 1 2 3
        set -a runs (__pa_completion_elapsed_ms "$commandline")
    end

    set -l sorted (printf '%s\n' $runs | sort -n)
    set -l median $sorted[2]
    set -l result_status pass
    set -l exit_code 0

    if test "$median" -gt "$threshold"
        set result_status fail
        set exit_code 1
    end

    printf '%-15s median=%sms threshold=%sms status=%s\n' "$name" "$median" "$threshold" "$result_status"
    return $exit_code
end

set -l failed 0

printf '%-15s %-12s %-15s %s\n' scenario median threshold status
printf '%-15s %-12s %-15s %s\n' -------- ------ --------- ------

__pa_completion_check top-level 'ppa ' (__pa_completion_threshold PPA_FISH_COMPLETION_THRESHOLD_TOP_LEVEL_MS 1000); or set failed 1
__pa_completion_check deploy 'ppa deploy ' (__pa_completion_threshold PPA_FISH_COMPLETION_THRESHOLD_DEPLOY_MS 5000); or set failed 1
__pa_completion_check status 'ppa status ' (__pa_completion_threshold PPA_FISH_COMPLETION_THRESHOLD_STATUS_MS 2500); or set failed 1
__pa_completion_check ticket-show 'ppa ticket show ' (__pa_completion_threshold PPA_FISH_COMPLETION_THRESHOLD_TICKET_SHOW_MS 2000); or set failed 1
__pa_completion_check board-assignee 'ppa board --assignee ' (__pa_completion_threshold PPA_FISH_COMPLETION_THRESHOLD_BOARD_ASSIGNEE_MS 3000); or set failed 1
for binary in cpa pa
    __pa_completion_check "$binary-top-level" "$binary " (__pa_completion_threshold PPA_FISH_COMPLETION_THRESHOLD_TOP_LEVEL_MS 1000); or set failed 1
    __pa_completion_check "$binary-deploy" "$binary deploy " (__pa_completion_threshold PPA_FISH_COMPLETION_THRESHOLD_DEPLOY_MS 5000); or set failed 1
    __pa_completion_check "$binary-status" "$binary status " (__pa_completion_threshold PPA_FISH_COMPLETION_THRESHOLD_STATUS_MS 2500); or set failed 1
end

function __completion_candidate_names --argument-names commandline
    complete -C "$commandline" | string replace -r '\t.*$' ''
end

function __completion_expect_contains --argument-names name commandline expected
    set -l candidates (__completion_candidate_names "$commandline")
    if contains -- "$expected" $candidates
        printf '%-15s expected=%s status=pass\n' "$name" "$expected"
        return 0
    end

    printf '%-15s expected=%s status=fail\n' "$name" "$expected"
    printf '  commandline: %s\n' "$commandline"
    printf '  candidates: %s\n' (string join ', ' $candidates)
    return 1
end

function __completion_expect_not_contains --argument-names name commandline unexpected
    set -l candidates (__completion_candidate_names "$commandline")
    if not contains -- "$unexpected" $candidates
        printf '%-15s unexpected=%s status=pass\n' "$name" "$unexpected"
        return 0
    end

    printf '%-15s unexpected=%s status=fail\n' "$name" "$unexpected"
    printf '  commandline: %s\n' "$commandline"
    printf '  candidates: %s\n' (string join ', ' $candidates)
    return 1
end

functions -e __pa_projects __pa_ticket_ids __pa_deployments __pa_teams
function __pa_projects
    printf '%s\n' pa-platform
end
function __pa_ticket_ids
    printf '%s\n' PAP-016
end
function __pa_deployments
    printf '%s\n' d-123456
end
function __pa_teams
    printf '%s\n' builder requirements
end

set -l custom_team_dir (mktemp -d)
set -l custom_platform_dir (mktemp -d)
set -l custom_config_dir (mktemp -d)
function __completion_cleanup_custom_team --on-event fish_exit --inherit-variable custom_team_dir
    command rm -rf "$custom_team_dir"
end
function __completion_cleanup_custom_platform --on-event fish_exit --inherit-variable custom_platform_dir --inherit-variable custom_config_dir
    command rm -rf "$custom_platform_dir" "$custom_config_dir"
end
mkdir -p "$custom_platform_dir/teams"
printf '%s\n' 'name: configteam' 'description: Config team' 'objective: Config' 'agents: []' > "$custom_platform_dir/teams/configteam.yaml"
printf 'config_dir: %s\n' "$custom_platform_dir" > "$custom_config_dir/config.yaml"
set -gx PA_PLATFORM_CONFIG "$custom_config_dir"
__completion_expect_contains ppa-deploy-config 'ppa deploy ' configteam; or set failed 1

printf '%s\n' 'name: builder' 'description: Builder' 'objective: Build' 'agents: []' 'deploy_modes:' '  - id: implement' '    label: Implement' '  - id: orchestrator' '    label: Orchestrator' '  - id: routine' '    label: Routine' > "$custom_team_dir/builder.yaml"
printf '%s\n' 'name: requirements' 'description: Requirements' 'objective: Requirements' 'agents: []' 'deploy_modes:' '  - id: analyze' '    label: Analyze' > "$custom_team_dir/requirements.yaml"
printf '%s\n' 'name: customteam' 'description: Custom' 'objective: Custom' 'agents: []' 'deploy_modes:' '  - id: implement' '    label: Implement' '  - id: custom-mode' '    label: Custom Mode' > "$custom_team_dir/customteam.yaml"
set -gx PA_PLATFORM_TEAMS "$custom_team_dir"

__completion_expect_contains ppa-deploy-team 'ppa deploy ' builder; or set failed 1
__completion_expect_contains ppa-deploy-req 'ppa deploy ' requirements; or set failed 1
__completion_expect_contains ppa-deploy-custom 'ppa deploy ' customteam; or set failed 1
__completion_expect_contains ppa-deploy-mode 'ppa deploy builder ' --mode; or set failed 1
__completion_expect_contains ppa-custom-mode-opt 'ppa deploy customteam ' --mode; or set failed 1
__completion_expect_contains ppa-deploy-obj 'ppa deploy builder ' --objective; or set failed 1
__completion_expect_contains ppa-deploy-repo 'ppa deploy builder ' --repo; or set failed 1
__completion_expect_contains ppa-deploy-ticket 'ppa deploy builder ' --ticket; or set failed 1
__completion_expect_contains ppa-deploy-dry 'ppa deploy builder ' --dry-run; or set failed 1
__completion_expect_contains ppa-deploy-bg 'ppa deploy builder ' --background; or set failed 1
__completion_expect_contains ppa-mode-impl 'ppa deploy builder --mode ' implement; or set failed 1
__completion_expect_contains ppa-mode-orch 'ppa deploy builder --mode ' orchestrator; or set failed 1
__completion_expect_contains ppa-mode-routine 'ppa deploy builder --mode ' routine; or set failed 1
__completion_expect_contains ppa-mode-repo-pre 'ppa deploy --repo pa-platform builder --mode ' implement; or set failed 1
__completion_expect_not_contains ppa-status-deploy-arg 'ppa status deploy ' builder; or set failed 1
__completion_expect_contains ppa-team-repo-val 'ppa deploy builder --repo ' pa-platform; or set failed 1
__completion_expect_contains ppa-team-ticket-val 'ppa deploy builder --ticket ' PAP-016; or set failed 1
__completion_expect_contains ppa-repo-value 'ppa deploy --repo ' pa-platform; or set failed 1
__completion_expect_not_contains ppa-repo-post 'ppa deploy --repo pa-platform ' pa-platform; or set failed 1
__completion_expect_contains ppa-repo-post-team 'ppa deploy --repo pa-platform ' builder; or set failed 1
__completion_expect_contains ppa-ticket-value 'ppa deploy --ticket ' PAP-016; or set failed 1
__completion_expect_not_contains ppa-ticket-post 'ppa deploy --ticket PAP-016 ' PAP-016; or set failed 1
__completion_expect_contains ppa-ticket-post-team 'ppa deploy --ticket PAP-016 ' builder; or set failed 1
__completion_expect_contains ppa-resume-value 'ppa deploy --resume ' d-123456; or set failed 1
__completion_expect_not_contains ppa-resume-post 'ppa deploy --resume d-123456 ' d-123456; or set failed 1

for binary in ppa cpa pa
    __completion_expect_contains "$binary-ticket" "$binary ticket show " PAP-016; or set failed 1
    __completion_expect_contains "$binary-mode" "$binary deploy builder --mode " implement; or set failed 1
    __completion_expect_contains "$binary-context" "$binary context --view " git; or set failed 1
end
for option in --resume --background --force
    __completion_expect_not_contains cpa-deploy "cpa deploy builder --" "$option"; or set failed 1
end
for missing in pi review template sessions
    __completion_expect_not_contains cpa-top-level 'cpa ' "$missing"; or set failed 1
end
__completion_expect_contains cpa-profile 'cpa ' profile; or set failed 1
__completion_expect_contains cpa-trust 'cpa trust --' --check; or set failed 1
__completion_expect_contains pa-runtime 'pa deploy builder --runtime ' claudecode; or set failed 1

# Exercise the candidate helper from this build, never the active PAPC or an agent.
set -gx PA_PLATFORM_HOME "$custom_platform_dir"
set -gx PA_TEST_MODEL_HELPER "$repo_root/packages/pa-core/dist/cli/run-model-candidates.js"
printf '%s\n' '#!/bin/sh' 'exec node "$PA_TEST_MODEL_HELPER" "$@"' > "$custom_config_dir/pa-run-model-candidates"
chmod +x "$custom_config_dir/pa-run-model-candidates"
set -gx PATH "$custom_config_dir" $PATH
printf '%s\n' 'model_aliases:' '  pi: {openai: {fast: gpt}, deepseek: {fast: ds}}' '  claudecode: {anthropic: {quick: opus}}' '  codex: {openai: {native: gpt}}' > "$custom_platform_dir/config.yaml"
__completion_expect_contains codex-runtime 'pa run cod' codex; or set failed 1
__completion_expect_contains codex-auto 'pa run codex --au' --auto; or set failed 1
__completion_expect_contains codex-alias 'pa run codex --model ' native; or set failed 1
__completion_expect_contains codex-headless 'pa run codex --head' --headless; or set failed 1
__completion_expect_contains codex-worktree 'pa run codex --ticket-' --ticket-worktree; or set failed 1
__completion_expect_not_contains codex-stop 'pa run codex -- --au' --auto; or set failed 1
for prefix in 'pa run pi' 'ppa run'
    __completion_expect_contains pi-qualified "$prefix --model " deepseek/fast; or set failed 1
    __completion_expect_contains pi-equals "$prefix --model=deep" --model=deepseek/fast; or set failed 1
    __completion_expect_contains pi-filter "$prefix --provider=deepseek --model " fast; or set failed 1
    __completion_expect_not_contains pi-no-guess "$prefix --model " fast; or set failed 1
    __completion_expect_not_contains pi-passthrough "$prefix -- --model " deepseek/fast; or set failed 1
end
for prefix in 'pa run' 'pa run claude' 'pa run claudecode' 'cpa run'
    __completion_expect_contains claude-alias "$prefix --model " quick; or set failed 1
    __completion_expect_not_contains claude-provider "$prefix --pro" --provider; or set failed 1
end
for prefix in 'pa run' 'pa run pi' 'pa run claude' 'pa run claudecode' 'pa run codex' 'ppa run' 'cpa run'
    __completion_expect_contains effort-option "$prefix --ef" --effort; or set failed 1
    __completion_expect_contains effort-equals "$prefix --effort=x" --effort=xhigh; or set failed 1
    __completion_expect_not_contains effort-native "$prefix -- --ef" --effort; or set failed 1
    __completion_expect_not_contains effort-native-value "$prefix -- --effort " high; or set failed 1
    set -l candidates (__completion_candidate_names "$prefix --effort " | sort)
    if test "$(string join ' ' $candidates)" != 'high low max medium xhigh'
        printf 'Unexpected effort candidates for %s: %s\n' "$prefix" (string join ', ' $candidates)
        set failed 1
    end
end
__completion_expect_not_contains effort-unmanaged 'pa deploy builder --ef' --effort; or set failed 1
__pa_completion_check tracked-effort 'pa run codex --effort ' 1000; or set failed 1
printf '%s\n' 'defaults: {runtime: pi}' >> "$custom_config_dir/config.yaml"
__completion_expect_contains implicit-pi 'pa run --model ' openai/fast; or set failed 1
__pa_completion_check tracked-model 'pa run --model ' 1000; or set failed 1
printf '%s\n' 'model_aliases: {pi: {deepseek: {new: ds}}}' > "$custom_platform_dir/config.yaml"
__completion_expect_contains fresh-catalog 'ppa run --model ' new; or set failed 1
printf '%s\n' 'model_aliases: {pi: invalid}' > "$custom_platform_dir/config.yaml"
__completion_expect_not_contains invalid-catalog 'ppa run --model ' new; or set failed 1

__completion_expect_contains agy-runtime 'pa run ag' agy; or set failed 1
__completion_expect_contains agy-team 'pa run agy --team ' builder; or set failed 1
__completion_expect_contains agy-mode 'pa run agy --team builder --mode ' implement; or set failed 1
__completion_expect_contains agy-model 'pa run agy --model ' carbon; or set failed 1
__completion_expect_contains agy-result 'pa run agy --result ' answer-only; or set failed 1
__completion_expect_contains agy-usage 'pa usage daily --runtime ' agy; or set failed 1
__completion_expect_contains agy-file 'pa usage daily --agy-' --agy-usage-file; or set failed 1
for option in --dry-run --tracking-only --dangerously-skip-permissions --headless --team --mode --ticket-worktree --model --effort --result
    __completion_expect_contains agy-option 'pa run agy --' "$option"; or set failed 1
end
for option in --provider --auto --result-ref --runtime --objective-file --no-server
    __completion_expect_not_contains agy-hidden 'pa run agy --' "$option"; or set failed 1
end
__completion_expect_not_contains agy-deploy 'pa deploy builder --runtime ' agy; or set failed 1
__completion_expect_not_contains agy-native 'pa run agy -- --' --dry-run; or set failed 1
for command_line in 'pa run --' 'pa run pi --' 'pa run claude --' 'pa run codex --' 'ppa run --' 'cpa run --'
    __completion_expect_not_contains agy-only $command_line --dangerously-skip-permissions; or set failed 1
end
__pa_completion_check agy-preview 'pa run agy --' 1000; or set failed 1

fish --no-config "$script_dir/check_fish_ticket_completion.fish"; or set failed 1

exit $failed
