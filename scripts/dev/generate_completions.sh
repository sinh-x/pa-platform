#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PA_CORE="$ROOT/completions/pa-core.fish"
OPA="$ROOT/completions/opa.fish"

if [[ ! -f "$PA_CORE" ]]; then
  echo "Missing source completions: $PA_CORE" >&2
  exit 1
fi

perl \
  -e '
    local $/;
    $_ = <>;
    s/Fish completions for pa-core/Fish completions for opa (opencode-pa adapter)/;
    s/\n# PPA_ONLY_DEPLOY_OPTION ticket-worktree//;
    s/__pa_core_/__opa_/g;
    s/\bpa-core\b/opa/g;
    s/Registered key or primary path; PPA omission may infer authenticated linked-worktree CWD/Registered repository key or exact configured path/;
    s/case --mode --objective --evaluate-deployment --repo --ticket --timeout/case --mode --objective --objective-file --evaluate-deployment --provider --model --team-model --repo --ticket --timeout --resume/;
    s/--mode --objective --evaluate-deployment --background --dry-run --repo --ticket --timeout/--mode --objective --objective-file --evaluate-deployment --list-modes --validate --provider --model --team-model --background --dry-run --repo --ticket --timeout --resume/;
    s/complete -c opa -f -n __opa_deploy_completing -l provider -d '\''Provider'\'' -r/complete -c opa -f -n __opa_deploy_completing -l provider -d '\''Provider'\'' -r -a '\''opencode-go minimax openai deepseek ollama-cloud'\''/;
    s/complete -c opa -f -n __opa_deploy_completing -l (?:model|team-model) -d '\''(?:Model|Deprecated model alias \(PAP-147\))'\'' -r/$& -a '\''(__opa_models_for_provider)'\''/g;
    s/(complete -c opa -f -n '\''__fish_seen_subcommand_from evaluate'\'' -l provider -d '\''Provider'\'' -r\n)/complete -c opa -f -n '\''__fish_seen_subcommand_from evaluate'\'' -l provider -d '\''Provider'\'' -r -a '\''minimax openai deepseek ollama-cloud'\''\n/;
    print;
  ' \
  "$PA_CORE" > "$OPA"

echo "Generated completions/opa.fish from completions/pa-core.fish"

PPA="$ROOT/completions/ppa.fish"

perl \
  -e '
    local $/;
    $_ = <>;
    s/Fish completions for pa-core/Fish completions for ppa (pi-pa adapter)/;
    s/# PPA_ONLY_DEPLOY_OPTION ticket-worktree/complete -c ppa -n __ppa_deploy_completing -l ticket-worktree -d '\''Select existing ticket worktree (non-builder; --ticket required)'\''/;
    s/__pa_core_/__ppa_/g;
    s/\bpa-core\b/ppa/g;
    s/(not __fish_seen_subcommand_from create update list show attach comment move delete check-refs subticket archive unarchive)/$1 document/;
    s/Link branch repo\|branch\|sha/Plan or authenticate branch repo|branch/;
    s/case --mode --objective --evaluate-deployment --repo --ticket --timeout/case --mode --objective --objective-file --evaluate-deployment --provider --model --team-model --repo --ticket --timeout --resume/;
    s/--mode --objective --evaluate-deployment --background --dry-run --repo --ticket --timeout/--mode --objective --objective-file --evaluate-deployment --list-modes --validate --provider --model --team-model --background --dry-run --repo --ticket --timeout --resume/;
    s/complete -c ppa -f -n __ppa_deploy_completing -l provider -d '\''Provider'\'' -r/complete -c ppa -f -n __ppa_deploy_completing -l provider -d '\''Pi provider override (openai\/openai-codex)'\'' -r -a '\''openai openai-codex'\''/;
    s/complete -c ppa -f -n __ppa_deploy_completing -l (?:model|team-model) -d '\''(?:Model|Deprecated model alias \(PAP-147\))'\'' -r/$& -a '\''gpt-6.1-sol openai\/gpt-6.1-sol'\''/g;
     s/(complete -c ppa -f -n '\''__fish_seen_subcommand_from evaluate'\'' -l provider -d '\''Provider'\'' -r\n)/$1/;
     s/complete -c ppa -f -n '\''__fish_seen_subcommand_from evaluate'\'' -l provider -d '\''Provider'\'' -r/complete -c ppa -f -n '\''__fish_seen_subcommand_from evaluate'\'' -l provider -d '\''Pi provider (openai\/openai-codex)'\'' -r -a '\''openai openai-codex'\''/;
     s/complete -c ppa -f -n '\''__fish_seen_subcommand_from evaluate'\'' -l model -d '\''Model'\'' -r/complete -c ppa -f -n '\''__fish_seen_subcommand_from evaluate'\'' -l model -d '\''Pi model (default gpt-6.1-sol)'\'' -r -a '\''gpt-6.1-sol openai\/gpt-6.1-sol'\''/;
     s/complete -c ppa -f -n '\''__fish_seen_subcommand_from evaluate'\'' -l team-model -d '\''Team model'\'' -r/complete -c ppa -f -n '\''__fish_seen_subcommand_from evaluate'\'' -l team-model -d '\''Deprecated model alias (PAP-147)'\'' -r -a '\''gpt-6.1-sol openai\/gpt-6.1-sol'\''/;
     s/\ncomplete -c ppa -f -n '\''__fish_seen_subcommand_from evaluate'\'' -l agent-model -d '\''Agent model'\'' -r//;
     s/(complete -c ppa -n __fish_use_subcommand -a signal -d '\''Collect Signal Note to Self messages'\''\n)/$1complete -c ppa -n __fish_use_subcommand -a pi -d '\''Manage Pi package registration'\''\ncomplete -c ppa -n '\''__fish_seen_subcommand_from pi; and not __fish_seen_subcommand_from setup status remove'\'' -a '\''setup status remove'\''\ncomplete -c ppa -n '\''__fish_seen_subcommand_from pi; and __fish_seen_subcommand_from setup status remove'\'' -l local -d '\''Use project-local .pi settings'\''\n/;
     print;
  ' \
  "$PA_CORE" > "$PPA"

printf '%s\n' \
  '' \
  '# Pi-only redacted named evidence workspace check' \
  "complete -c ppa -n __fish_use_subcommand -a evidence-workspace -d 'Verify a named evidence workspace assignment'" \
  "complete -c ppa -n '__fish_seen_subcommand_from evidence-workspace; and not __fish_seen_subcommand_from check' -f -a check" \
  "complete -c ppa -n '__fish_seen_subcommand_from evidence-workspace; and __fish_seen_subcommand_from check' -f -l ticket -r -d 'Exact ticket for the current linked checkout'" \
  '' \
  '# Pi-only observational protected-review contract preflight' \
  "complete -c ppa -n __fish_use_subcommand -a review -d 'Protected review preflight'" \
  "complete -c ppa -n '__fish_seen_subcommand_from review; and not __fish_seen_subcommand_from artifact document; and not __fish_seen_subcommand_from preflight' -a preflight -d 'Static checks only; grants no authority'" \
  "complete -c ppa -n '__fish_seen_subcommand_from review; and not __fish_seen_subcommand_from artifact document; and __fish_seen_subcommand_from preflight' -l ticket -r -d 'Exact ticket ID'" \
  "complete -c ppa -n '__fish_seen_subcommand_from review; and not __fish_seen_subcommand_from artifact document; and __fish_seen_subcommand_from preflight' -l objective-file -r -d 'Versioned JSON objective file'" \
  "complete -c ppa -n '__fish_seen_subcommand_from review; and not __fish_seen_subcommand_from artifact document; and __fish_seen_subcommand_from preflight' -l json -d 'JSON report'" \
  >> "$PPA"
printf '%s\n' \
  '' \
  '# Pi-only terminal no-start and selected startup gate reconciliation; no shell apply' \
  "complete -c ppa -n '__fish_seen_subcommand_from pi; and not __fish_seen_subcommand_from setup status remove preflight smoke-tools teardown-smoke reconcile-child reconcile-terminal reconcile-terminal-settlement inspect-recovery ticket-worktree' -a reconcile-terminal -d 'Inspect exact native no-start evidence'" \
  "complete -c ppa -n '__fish_seen_subcommand_from pi; and not __fish_seen_subcommand_from setup status remove preflight smoke-tools teardown-smoke reconcile-child reconcile-terminal reconcile-terminal-settlement inspect-recovery ticket-worktree' -a reconcile-terminal-settlement -d 'Inspect exact native pre-dispatch closure evidence'" \
  "complete -c ppa -n '__fish_seen_subcommand_from pi; and __fish_seen_subcommand_from reconcile-terminal reconcile-terminal-settlement' -l repo -r -d 'Exact registered repository key'" \
  "complete -c ppa -n '__fish_seen_subcommand_from pi; and __fish_seen_subcommand_from reconcile-terminal reconcile-terminal-settlement' -l ticket -r -d 'Exact ticket ID'" \
  "complete -c ppa -n '__fish_seen_subcommand_from pi; and __fish_seen_subcommand_from reconcile-terminal reconcile-terminal-settlement' -l deployment-id -r -d 'Exact terminal deployment ID'" \
  "complete -c ppa -n '__fish_seen_subcommand_from pi; and __fish_seen_subcommand_from reconcile-terminal reconcile-terminal-settlement' -l apply -d 'Native operator confirmation only; no shell apply'" \
  "complete -c ppa -n '__fish_seen_subcommand_from pi; and __fish_seen_subcommand_from reconcile-terminal reconcile-terminal-settlement' -l json -d 'Versioned non-secret result'" \
  '# Pi-only terminal child reconciliation; apply uses native in-session dispatch' \
  "complete -c ppa -n '__fish_seen_subcommand_from pi; and not __fish_seen_subcommand_from setup status remove preflight smoke-tools teardown-smoke reconcile-child reconcile-terminal reconcile-terminal-settlement inspect-recovery ticket-worktree' -a reconcile-child -d 'Inspect retained terminal child facts'" \
  "complete -c ppa -n '__fish_seen_subcommand_from pi; and __fish_seen_subcommand_from reconcile-child' -l parent-id -r -d 'Exact parent deployment ID'" \
  "complete -c ppa -n '__fish_seen_subcommand_from pi; and __fish_seen_subcommand_from reconcile-child' -l child-id -r -d 'Exact direct child deployment ID'" \
  "complete -c ppa -n '__fish_seen_subcommand_from pi; and __fish_seen_subcommand_from reconcile-child' -l ticket -r -d 'Exact ticket ID'" \
  "complete -c ppa -n '__fish_seen_subcommand_from pi; and __fish_seen_subcommand_from reconcile-child' -l apply -d 'Native foreground confirmation required; no shell apply'" \
  "complete -c ppa -n '__fish_seen_subcommand_from pi; and __fish_seen_subcommand_from reconcile-child' -l json -d 'Versioned redacted result'" \
  >> "$PPA"
printf '%s\n' \
  '' \
  '# Pi-only read-only retained ticket recovery diagnosis; no apply route' \
  "complete -c ppa -n '__fish_seen_subcommand_from pi; and not __fish_seen_subcommand_from setup status remove preflight smoke-tools teardown-smoke reconcile-child reconcile-terminal reconcile-terminal-settlement inspect-recovery ticket-worktree' -a inspect-recovery -d 'Diagnose exact retained ticket claims; no recovery effects'" \
  "complete -c ppa -n '__fish_seen_subcommand_from pi; and __fish_seen_subcommand_from inspect-recovery' -l repo -r -d 'Exact registered repository key'" \
  "complete -c ppa -n '__fish_seen_subcommand_from pi; and __fish_seen_subcommand_from inspect-recovery' -l ticket -r -d 'Exact ticket ID'" \
  "complete -c ppa -n '__fish_seen_subcommand_from pi; and __fish_seen_subcommand_from inspect-recovery' -l deployment-id -r -d 'Exact terminal deployment ID'" \
  "complete -c ppa -n '__fish_seen_subcommand_from pi; and __fish_seen_subcommand_from inspect-recovery' -l json -d 'Versioned non-secret diagnosis'" \
  >> "$PPA"
printf '%s\n' \
  '' \
  '# Pi-only existing ticket-worktree recovery workflow' \
  "complete -c ppa -n '__fish_seen_subcommand_from pi; and not __fish_seen_subcommand_from setup status remove preflight smoke-tools teardown-smoke reconcile-child reconcile-terminal reconcile-terminal-settlement inspect-recovery ticket-worktree' -a ticket-worktree -d 'Inspect HEAD and retained execution claims'" \
  "complete -c ppa -n '__fish_seen_subcommand_from pi; and __fish_seen_subcommand_from ticket-worktree; and not __fish_seen_subcommand_from inspect refresh-head' -a 'inspect refresh-head'" \
  "complete -c ppa -n '__fish_seen_subcommand_from pi; and __fish_seen_subcommand_from ticket-worktree' -l repo -r -d 'Exact registered repository key'" \
  "complete -c ppa -n '__fish_seen_subcommand_from pi; and __fish_seen_subcommand_from ticket-worktree' -l ticket -r -d 'Exact ticket ID'" \
  "complete -c ppa -n '__fish_seen_subcommand_from pi; and __fish_seen_subcommand_from ticket-worktree; and __fish_seen_subcommand_from refresh-head' -l expected-observation -r -d 'Exact inspect digest; ticket metadata only'" \
  "complete -c ppa -n '__fish_seen_subcommand_from pi; and __fish_seen_subcommand_from ticket-worktree' -l json -d 'Versioned non-secret result'" \
  >> "$PPA"
printf '%s\n' \
  '' \
  '# Pi/PPA-only canonical template drafts; no output writer' \
  "complete -c ppa -n __fish_use_subcommand -a template -d 'Selected canonical template drafts'" \
  "complete -c ppa -n '__fish_seen_subcommand_from template; and not __fish_seen_subcommand_from list show render validate' -a 'list show render validate'" \
  "complete -c ppa -n '__fish_seen_subcommand_from template' -l version -r -d 'Exact selected template revision'" \
  "complete -c ppa -n '__fish_seen_subcommand_from template' -l format -r -a 'json markdown'" \
  >> "$PPA"
printf '%s\n' \
  '' \
  '# Pi-only JSON workflow reads; decisions are written only by authenticated native dialogs' \
  "complete -c ppa -n __fish_use_subcommand -a 'workflow decision' -d 'Structured workflow read surfaces'" \
  "complete -c ppa -n '__fish_seen_subcommand_from workflow; and not __fish_seen_subcommand_from list show validate preflight status next' -a 'list show validate preflight status next'" \
  "complete -c ppa -n '__fish_seen_subcommand_from decision; and not __fish_seen_subcommand_from show verify' -a 'show verify'" \
  "complete -c ppa -n '__fish_seen_subcommand_from workflow decision' -l ticket -r -d 'Exact ticket ID'" \
  "complete -c ppa -n '__fish_seen_subcommand_from workflow decision' -l id -r -d 'Exact workflow or decision ID'" \
  "complete -c ppa -n '__fish_seen_subcommand_from workflow; and __fish_seen_subcommand_from validate' -l definition-file -r -d 'Bounded local JSON for static inspection only'" \
  "complete -c ppa -n '__fish_seen_subcommand_from workflow decision' -l json -d 'Stable JSON projection'" \
  >> "$PPA"
printf '%s\n' \
  '' \
  '# Pi-only fresh read-only local session inventory and explicit local dashboard' \
  "complete -c ppa -n __fish_use_subcommand -a sessions -d 'Verified-open Pi processes and scoped HerdR locations'" \
  "complete -c ppa -n '__fish_seen_subcommand_from sessions; and not __fish_seen_subcommand_from dashboard' -a dashboard -d 'Explicit foreground loopback dashboard; local-process trust'" \
  "complete -c ppa -n '__fish_seen_subcommand_from sessions; and not __fish_seen_subcommand_from dashboard' -l all -d 'Include nonverified candidate diagnostics'" \
  "complete -c ppa -n '__fish_seen_subcommand_from sessions; and not __fish_seen_subcommand_from dashboard' -l json -d 'One ppa-sessions/v1 document'" \
  "complete -c ppa -n '__fish_seen_subcommand_from sessions; and not __fish_seen_subcommand_from dashboard' -l deployment -r -d 'Exact deployment ID'" \
  "complete -c ppa -n '__fish_seen_subcommand_from sessions; and not __fish_seen_subcommand_from dashboard' -l ticket -r -d 'Exact current ticket ID'" \
  "complete -c ppa -n '__fish_seen_subcommand_from sessions; and not __fish_seen_subcommand_from dashboard' -l repo -r -d 'Exact canonical repository key'" \
  "complete -c ppa -n '__fish_seen_subcommand_from sessions; and not __fish_seen_subcommand_from dashboard' -l help -d 'Show inventory scope and options'" \
  "complete -c ppa -n '__fish_seen_subcommand_from sessions; and __fish_seen_subcommand_from dashboard' -l port -r -d 'Required explicit loopback port (1–65535)'" \
  "complete -c ppa -n '__fish_seen_subcommand_from sessions; and __fish_seen_subcommand_from dashboard' -l raw-diffs -d 'Allow unscreened diffs after a local browser tab is unlocked'" \
  "complete -c ppa -n '__fish_seen_subcommand_from sessions; and __fish_seen_subcommand_from dashboard' -l help -d 'Show dashboard trust boundary without listening'" \
  >> "$PPA"
# Match exact command paths: document review is not protected review preflight
# or artifact review. Do not imply CLI publication/ref/link/queue support.
cat <<'FISH' >> "$PPA"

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
FISH
for binary in ppa opa; do
  printf '%s\n' \
    '' \
    '# Shared advisory operation contract; domain failures are data' \
    "complete -c $binary -n __fish_use_subcommand -a operation -d 'Factual capabilities and bounded checks'" \
    "complete -c $binary -n '__fish_seen_subcommand_from operation; and not __fish_seen_subcommand_from capabilities run' -a 'capabilities run'" \
    "complete -c $binary -n '__fish_seen_subcommand_from operation' -l format -r -a pa-operation-result/v1" \
    "complete -c $binary -n '__fish_seen_subcommand_from operation run' -l command -r -d 'Safe bounded shell command'" \
    "complete -c $binary -n '__fish_seen_subcommand_from operation run' -l timeout -r -d 'Per-operation seconds (max 14400)'" \
    >> "$ROOT/completions/$binary.fish"
done
printf '%s\n' \
  '' \
  '# Pi-only auto inspection and native foreground owners; no choice or approval flags' \
  "complete -c ppa -n __fish_use_subcommand -a auto -d 'Inspect or resume PAP/PAPC work; native human choices only'" \
  "complete -c ppa -n '__fish_seen_subcommand_from auto; and not __fish_seen_subcommand_from scan list status tick units shortlist policy' -a 'scan list status tick units shortlist policy'" \
  "complete -c ppa -n '__fish_seen_subcommand_from auto; and __fish_seen_subcommand_from policy; and not __fish_seen_subcommand_from status adopt revoke withdraw' -a 'status adopt revoke withdraw'" \
  "complete -c ppa -n '__fish_seen_subcommand_from auto; and __fish_seen_subcommand_from shortlist' -l view -r -d 'Inspect an exact saved shortlist UUID; read-only'" \
  "complete -c ppa -n '__fish_seen_subcommand_from auto; and not __fish_seen_subcommand_from adopt revoke withdraw' -l json -d 'Versioned observation, not a grant'" \
  "complete -c ppa -n '__fish_seen_subcommand_from auto; and not __fish_seen_subcommand_from policy' -l section -r -a 'candidates excluded all'" \
  "complete -c ppa -n '__fish_seen_subcommand_from auto; and not __fish_seen_subcommand_from policy' -l page -r -d 'One-based page (100 entries) '" \
  >> "$PPA"
echo "Generated completions/ppa.fish from completions/pa-core.fish"
