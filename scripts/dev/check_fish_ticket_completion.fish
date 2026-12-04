#!/usr/bin/env fish
# Run with fish --no-config. Exercise the unmodified providers against a fake CLI.

set -l completion_dir (path resolve (status dirname)/../../completions)
set -l fixture_dir (mktemp -d); or exit 1
function __ticket_fixture_cleanup --on-event fish_exit --inherit-variable fixture_dir
    command rm -rf -- "$fixture_dir"
end

set -gx TICKET_FIXTURE_LOG "$fixture_dir/calls"
set -l diagnostics "$fixture_dir/stderr"
printf '#!%s --no-config\n' (status fish-path) > "$fixture_dir/reader"; or exit 1
printf '%s\n' '
echo invoked >> "$TICKET_FIXTURE_LOG"
if test (count $argv) -ne 2; or test "$argv[1]" != ticket; or test "$argv[2]" != list
    echo "Unexpected fixture invocation" >&2
    exit 2
end
switch "$TICKET_FIXTURE_STATE"
    case failing
        echo "Fixture ticket reader unavailable" >&2
        exit 1
    case recovered
        printf "%s\n" "PAP-9102 idea medium fixture Fixture ticket"
    case ready
        printf "%s\n" "PAP-9101 idea medium fixture Fixture ticket" "OPS-19 idea medium fixture Fixture ticket"
    case "*"
        exit 2
end' >> "$fixture_dir/reader"; or exit 1
command chmod +x "$fixture_dir/reader"; or exit 1
command ln -s (command -s awk) "$fixture_dir/awk"; or exit 1

function __ticket_fixture_check --inherit-variable fixture_dir --inherit-variable diagnostics --argument-names label buffer expected_calls mode
    # Never resolve the real PPA, OPA or pa-core, even in missing-reader cases.
    set -lx PATH "$fixture_dir"
    printf '' > "$TICKET_FIXTURE_LOG"
    set -l rows (complete -C "$buffer" 2> "$diagnostics")
    set -l names (printf '%s\n' $rows | string replace -r '\t.*$' '' | string match -r '.+')
    set -l ids (printf '%s\n' $names | string match -r '^[A-Z][A-Z0-9]*-[0-9]+$')
    set -l expected $argv[5..-1]
    set -l expected_ids (printf '%s\n' $expected | string match -r '^[A-Z][A-Z0-9]*-[0-9]+$')
    set -l calls (count (string match -r '.+' < "$TICKET_FIXTURE_LOG"))
    set -l result pass
    if test "$calls" -ne "$expected_calls"; or test -s "$diagnostics"; or test (count $ids) -ne (count $expected_ids)
        set result fail
    end
    for name in $expected
        contains -- "$name" $names; or set result fail
    end
    for id in $expected_ids
        contains -- (printf '%s\tFixture ticket' "$id") $rows; or set result fail
    end
    if test "$mode" = exact; and test (count $names) -ne (count $expected)
        set result fail
    end
    set -l words (string split -m 1 ' ' -- "$buffer")
    set -l shown (printf '%s\n' $names | string join ', ')
    printf '%s %-21s calls=%s/%s candidates=[%s] %s\n' \
        "$words[1]" "$label" "$calls" "$expected_calls" "$shown" "$result"
    if test -s "$diagnostics"
        printf '  stderr: %s\n' (string collect < "$diagnostics")
    end
    test "$result" = pass
end

set -l statuses idea requirement-review pending-approval pending-implementation implementing review-uat done rejected cancelled
set -l failed 0
for cli in pa-core ppa opa
    set -l file "$completion_dir/$cli.fish"
    complete -c "$cli" -e
    source "$file"; or exit 1
    command ln -s reader "$fixture_dir/$cli"; or exit 1

    set -l update "$cli ticket update PAP-9101"
    for state in ready failing missing
        if test "$state" = missing
            command rm -- "$fixture_dir/$cli"; or exit 1
        end
        set -gx TICKET_FIXTURE_STATE "$state"
        __ticket_fixture_check "$state/after-id" "$update " 0 contains; or set failed 1
        __ticket_fixture_check "$state/double-dash" "$update --" 0 contains --status; or set failed 1
        __ticket_fixture_check "$state/status-flag" "$update --st" 0 exact --status; or set failed 1
        __ticket_fixture_check "$state/status-values" "$update --status " 0 exact $statuses; or set failed 1
        __ticket_fixture_check "$state/status-prefix" "$update --status id" 0 exact idea; or set failed 1
        __ticket_fixture_check "$state/after-status" "$update --status idea " 0 contains; or set failed 1
    end
    __ticket_fixture_check bad-status "$update --status not-a-status" 0 exact; or set failed 1
    __ticket_fixture_check missing-id "$cli ticket update PAP-" 0 exact; or set failed 1

    command ln -s reader "$fixture_dir/$cli"; or exit 1
    set -gx TICKET_FIXTURE_STATE ready
    __ticket_fixture_check empty-id "$cli ticket update " 1 exact PAP-9101 OPS-19; or set failed 1
    for action in show update attach comment move delete archive unarchive
        __ticket_fixture_check "id/$action" "$cli ticket $action PAP-" 1 exact PAP-9101; or set failed 1
    end
    for action in create update complete list
        __ticket_fixture_check "parent/$action" "$cli ticket subticket $action PAP-" 1 exact PAP-9101; or set failed 1
    end
    __ticket_fixture_check sub-id "$cli ticket subticket update PAP-9101 PAP-" 0 exact; or set failed 1
    __ticket_fixture_check typo "$cli ticket updat update PAP-" 0 exact; or set failed 1
    __ticket_fixture_check option-prefix "$cli ticket update --st" 0 contains --status; or set failed 1
    __ticket_fixture_check quoted-option "$cli ticket update \"--st" 0 contains --status; or set failed 1
    __ticket_fixture_check quoted-id "$cli ticket update \"PAP-" 1 exact PAP-9101; or set failed 1
    __ticket_fixture_check quoted-title "$update --title 'subticket update' " 0 contains; or set failed 1
    __ticket_fixture_check empty-blocked-by "$update --blocked-by " 1 exact PAP-9101 OPS-19; or set failed 1
    __ticket_fixture_check blocked-by "$update --blocked-by PAP-" 1 exact PAP-9101; or set failed 1
    __ticket_fixture_check post-blocked-by "$update --blocked-by PAP-9101 " 0 contains; or set failed 1
    __ticket_fixture_check nested-blocked-by "$cli ticket subticket update PAP-9101 ST-001 --blocked-by PAP-" 0 contains; or set failed 1

    set -gx TICKET_FIXTURE_STATE failing
    __ticket_fixture_check failing-id "$cli ticket update PAP-" 1 exact; or set failed 1
    set -gx TICKET_FIXTURE_STATE recovered
    __ticket_fixture_check recovered-id "$cli ticket update PAP-" 1 exact PAP-9102; or set failed 1
end

exit $failed
