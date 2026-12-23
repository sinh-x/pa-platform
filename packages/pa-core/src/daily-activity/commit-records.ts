import { admitFields, type EligibleRepository, type FieldContext } from "./admission.js";
import { ACTIVITY_SHARES, ActivityBudgetError, type ActivityBudget } from "./budget.js";
import type { ActivityCommitRecord, ActivityEventRecord, CommitDoubt } from "./day-view.js";
import { branchLog, COMMIT_ID, madeOn, reachable, readCommits, readHistory, type GitCommit, type GitHistory, type RefLog } from "./git-read.js";
import { gapReason } from "./line-reader.js";
import { inLocalDay, type LocalDay } from "./local-day.js";
import { activityKey, type CoverageReason } from "./model.js";
import type { BranchLink, TicketLinks } from "./ticket-records.js";

export interface CommitRead { commits: ActivityCommitRecord[]; events: ActivityEventRecord[]; reasons: Set<CoverageReason>; unavailable: boolean }

/** Read the commits and annotated tags of the day in every admitted repository. */
export function readCommitDay(day: LocalDay, access: Omit<FieldContext, "project">, links: TicketLinks, budget: ActivityBudget): CommitRead {
  const { repositories } = access.admission, read: CommitRead = { commits: [], events: [], reasons: new Set(), unavailable: false };
  let failed = 0;
  for (const [index, repository] of repositories.entries()) {
    try {
      // One slow or large repository may use half of the time and input that is left.
      const divide = index === repositories.length - 1 ? 1 : 2;
      const part = budget.share({ ...ACTIVITY_SHARES.git, collectionMs: budget.remainingMs() / divide, inputBytes: Math.floor(budget.remainingBytes() / divide) });
      const found = readRepository(day, repository, { ...access, project: repository.key }, links, part, read.reasons);
      read.commits.push(...found.commits);
      read.events.push(...found.events);
    } catch (error) { read.reasons.add(gapReason(error)); failed++; }
  }
  return { ...read, unavailable: failed > 0 && failed === repositories.length };
}

function readRepository(day: LocalDay, repository: EligibleRepository, context: FieldContext, recorded: TicketLinks, budget: ActivityBudget, reasons: Set<CoverageReason>) {
  const { key, root } = repository, own = <T extends { repo: string }>(items: readonly T[]) => items.filter(item => item.repo === key);
  const claims = own(recorded.branches), links = own(recorded.commits);
  const history = readHistory(repository, claims.flatMap(claim => claim.head ?? []), budget);
  for (const gap of history.gaps) reasons.add(gap);
  const today = new Set([...history.local].filter(id => inLocalDay(day, history.commits.get(id)!.at)));

  // Git prints zero for a time that it cannot read.
  if ([...history.local].some(id => history.commits.get(id)!.at === 0)) reasons.add("event-time-missing");

  // An exact link confirms its ticket, even when no branch reaches the commit.
  const exact = links.filter(link => COMMIT_ID.test(link.sha)), short = links.filter(link => !COMMIT_ID.test(link.sha));
  let details: ReturnType<typeof readCommits> = new Map();
  try { details = readCommits(root, [...today, ...exact.map(link => link.sha)], budget); }
  catch (error) { reasons.add(gapReason(error)); }
  const linked = new Map<string, Set<string>>();
  for (const { sha, ticket } of exact) {
    const at = (details.get(sha) ?? history.commits.get(sha))?.at;
    if (at !== undefined && inLocalDay(day, at)) add(linked, sha, ticket);
  }
  /** Shortened links that could mean this commit. They confirm nothing, but they compete with a guess. */
  const shortened = (id: string) => short.filter(link => link.sha.length >= 4 && id.startsWith(link.sha));
  // A commit is made before it is linked, and not before its recorded author time.
  // Report a link that leads nowhere only on days when that commit could have been made.
  const known = [...history.commits.keys()];
  if (links.some(link => (link.authoredAt ?? -Infinity) < day.until && (link.linkedAt ?? Infinity) >= day.start
    && !(COMMIT_ID.test(link.sha) ? details.has(link.sha) || history.commits.has(link.sha) : link.sha.length >= 4 && known.some(id => id.startsWith(link.sha))))) reasons.add("linked-commit-missing");

  // Membership and exact links are already known. If the proof runs out of
  // budget, stop looking up branches but keep those independent facts.
  let lookup: ReturnType<typeof attribute> | undefined;
  const infer = (sha: string) => {
    try {
      lookup ??= attribute(root, history, claims, recorded.complete, today, budget);
      return lookup(sha);
    } catch (error) {
      if (!(error instanceof ActivityBudgetError)) throw error;
      reasons.add(error.reason);
      lookup = () => ({ doubt: "evidence-incomplete" });
      return lookup(sha);
    }
  };
  const commits = [...new Set([...today, ...linked.keys()])].sort().flatMap((sha): ActivityCommitRecord[] => {
    const at = history.commits.get(sha)?.at ?? details.get(sha)!.at, subject = details.get(sha)?.subject;
    const fields = admitFields("commit", { sha, timestamp: new Date(at).toISOString(), message: subject }, context);
    const record = { sha, repo: key, committedAt: new Date(at).toISOString(), subject: details.has(sha) ? fields.message : { state: "withheld" as const }, run: { state: "unknown" as const } };
    const tickets = linked.get(sha);
    if (tickets) return [...tickets].map(ticketId => ({ ...record, ticketId, association: "linked" }));
    const found = infer(sha), near = shortened(sha);
    if (found.ticket !== undefined && near.every(link => link.ticket === found.ticket)) return [{ ...record, ticketId: found.ticket, association: "inferred" }];
    const doubt = near.length ? "link-not-exact" : found.doubt ?? (namesTicket(subject, context) ? "message-only" : undefined);
    return [{ ...record, ticketId: null, association: "unassigned", ...(doubt ? { doubt } : {}) }];
  });

  const events = history.tags.filter(tag => inLocalDay(day, tag.at)).map((tag, order): ActivityEventRecord => {
    const { name } = admitFields("tag", { name: tag.name }, context), nativeId = `${key}:${tag.id}`;
    return {
      key: activityKey("git", nativeId), source: "git", nativeId, sourceOrder: order, kind: "delivery", occurredAt: new Date(tag.at).toISOString(), observedAt: null, confidence: "recorded",
      project: key, repo: key, action: "local tag created", actor: { state: "withheld" },
      detail: { state: "available", value: `${name.state === "available" ? `Tag ${name.value}. ` : ""}It exists in the local repository. No publication is recorded.` },
    };
  });
  return { commits, events };
}

/** Decide which ticket a commit belongs to when nobody linked it. Every claim of
 * every admitted ticket is compared first, before any filter of the view. */
function attribute(root: string, history: GitHistory, claims: readonly BranchLink[], complete: boolean, today: ReadonlySet<string>, budget: ActivityBudget): (id: string) => { ticket?: string; doubt?: CommitDoubt } {
  const { commits, branches } = history;
  const touched = new Map<string, Set<string>>(), proven = new Map<string, Set<BranchLink>>(), early = new Set<string>(), shared = new Set<string>();
  /** A branch's own line, from its tip back to the base. Without that base on it, the whole line. */
  const line = (tip: string, base?: string) => {
    budget.remainingMs();
    const ids: string[] = [];
    let id: string | undefined = tip;
    for (; id !== undefined && id !== base; id = commits.get(id)?.parents[0]) ids.push(id);
    return { ids, based: base !== undefined && id === base };
  };
  for (const branch of branches) {
    const own = claims.filter(claim => claim.branch === branch.name).map(claim => ({ claim, ...line(branch.tip, claim.base) }));
    // Only a real link that starts at its base explains why this branch has a commit.
    if (!branch.symbolic && !own.some(({ claim, based }) => claim.materialized && based)) for (let id: string | undefined = branch.tip; id !== undefined && !shared.has(id); id = commits.get(id)?.parents[0]) shared.add(id);
    for (const { claim, ids, based } of own) {
      const sound = claim.materialized && branch.local && !branch.symbolic && based && claim.linkedAt !== undefined && claim.head !== undefined && (claim.head === claim.base || ids.includes(claim.head));
      for (const id of ids) {
        if (!today.has(id)) continue;
        add(touched, id, claim.ticket);
        if (sound && commits.get(id)!.at >= claim.linkedAt!) add(proven, id, claim); else if (sound) early.add(id);
      }
    }
  }
  // A branch can have changed or gone since its ticket recorded it.
  const untraced = claims.filter(claim => claim.materialized && !(claim.head !== undefined && commits.has(claim.head)));
  for (const claim of claims) if (claim.head !== undefined && commits.has(claim.head)) for (const id of line(claim.head, claim.base).ids) if (today.has(id)) add(touched, id, claim.ticket);
  const held = reachable(commits, branches.filter(branch => claims.some(claim => claim.branch === branch.name)).map(branch => branch.tip));

  const logs = new Map<string, RefLog>();
  const log = (name: string) => {
    const found = logs.get(name) ?? branchLog(root, history, name, budget);
    logs.set(name, found);
    return found;
  };

  return id => {
    const tickets = touched.get(id);
    if (!tickets) return held.has(id) ? { doubt: "imported" } : {};
    if (tickets.size > 1) return { doubt: "conflict" };
    const own = proven.get(id), [ticket] = tickets;
    if (shared.has(id) && (own || early.has(id))) return { doubt: "shared-branch" };
    if (!own) return { doubt: early.has(id) ? "before-link" : "link-incomplete" };
    // A branch can move without a change to its ticket, so the age of that record proves nothing.
    if (!complete || history.gaps.size || untraced.some(claim => claim.ticket !== ticket)) return { doubt: "evidence-incomplete" };
    // The branch that a commit was made on decides its ticket, whichever run made it.
    // A branch can also hold work that was made on another one, which may be gone by now.
    const { at } = commits.get(id) as GitCommit, made = [...own].map(claim => madeOn(log(claim.branch), id, at));
    return made.includes(true) ? { ticket: ticket! } : { doubt: made.includes(undefined) ? "evidence-incomplete" : "imported" };
  };
}

function add<Value>(map: Map<string, Set<Value>>, key: string, value: Value): void {
  const values = map.get(key);
  if (values) values.add(value); else map.set(key, new Set([value]));
}

/** A ticket named in a message is a hint for the reader, never evidence. */
function namesTicket(subject: string | undefined, { admission }: FieldContext): boolean {
  const prefixes = new Set([...admission.projects.values()].map(project => project.prefix));
  return [...(subject ?? "").matchAll(/\b([A-Z][A-Z0-9]{0,11})-\d{1,8}\b/g)].some(match => prefixes.has(match[1]));
}
