export type TicketStatus =
  | "idea"
  | "requirement-review"
  | "pending-approval"
  | "pending-implementation"
  | "implementing"
  | "review-uat"
  | "done"
  | "rejected"
  | "cancelled";

export const TERMINAL_STATUSES: TicketStatus[] = ["done", "rejected", "cancelled"];
export const ACTIVE_STATUSES: TicketStatus[] = ["idea", "requirement-review", "pending-approval", "pending-implementation", "implementing", "review-uat"];

export type TicketPriority = "critical" | "high" | "medium" | "low";
export type TicketType = "feature" | "bug" | "task" | "review-request" | "work-report" | "fyi" | "idea" | "question";
export type Estimate = "XS" | "S" | "M" | "L" | "XL";
export type SubTicketStatus = "open" | "in-progress" | "done";

export type LinkedBranchState = "planned" | "materialized";

export interface LinkedBranch {
  repo: string;
  branch: string;
  state: LinkedBranchState;
  /** Immutable materialization/admission base evidence. Absent only for planned and legacy materialized records. */
  baseSha?: string;
  /** Mutable branch-tip evidence refreshed only from the registered Git repository. */
  headSha?: string;
  /** Backward-compatible alias for legacy consumers. New code should use headSha. */
  sha?: string;
  linkedAt: string;
  linkedBy: string;
}

export interface LinkedCommit {
  repo: string;
  sha: string;
  message: string;
  author: string;
  timestamp: string;
  linkedAt: string;
  linkedBy: string;
}

export interface SubTicket {
  id: string;
  title: string;
  summary: string;
  status: SubTicketStatus;
  assignee: string;
  priority: TicketPriority;
  estimate: Estimate;
  createdAt: string;
  updatedAt: string;
}

export interface Comment {
  id: string;
  author: string;
  content: string;
  timestamp: string;
  editedAt?: string;
}

export interface DocRef {
  type: string;
  path: string;
  primary: boolean;
  addedAt: string;
  addedBy: string;
  title?: string;
  /** Content binding for an ordinary analysis-package attachment only. */
  ordinaryArtifact?: { sha256: string };
}

export interface AuditEntry {
  ticket_id: string;
  action: "created" | "updated" | "commented" | "attached" | "doc_ref_added" | "doc_ref_removed" | "branch_link_added" | "branch_link_removed" | "commit_link_added" | "commit_link_removed" | "deleted" | "archived" | "unarchived";
  actor: string;
  timestamp: string;
  changes: Record<string, [unknown, unknown]>;
}

export interface Ticket {
  id: string;
  project: string;
  title: string;
  summary: string;
  description: string;
  status: TicketStatus;
  priority: TicketPriority;
  type: TicketType;
  assignee: string;
  estimate: Estimate;
  from: string;
  to: string;
  tags: string[];
  blockedBy: string[];
  doc_refs: DocRef[];
  linkedBranches: LinkedBranch[];
  linkedCommits: LinkedCommit[];
  comments: Comment[];
  subTickets: SubTicket[];
  nextSubTicketCounter: number;
  createdAt: string;
  updatedAt: string;
  resolvedAt: string | null;
}

export type CreateTicketInput = Omit<Ticket, "id" | "createdAt" | "updatedAt" | "resolvedAt" | "subTickets" | "nextSubTicketCounter" | "linkedBranches" | "linkedCommits"> & {
  resolvedAt?: string | null;
  linkedBranches?: LinkedBranch[];
  linkedCommits?: LinkedCommit[];
};

export interface AddDocRefInput {
  type?: string;
  path: string;
  primary?: boolean;
  addedBy?: string;
}

export interface AddLinkedBranchInput {
  repo: string;
  branch: string;
  linkedBy?: string;
}

export interface AddLinkedCommitInput {
  repo: string;
  sha: string;
  message?: string;
  author?: string;
  timestamp?: string;
  linkedBy?: string;
}

export type UpdateTicketInput = Partial<Omit<Ticket, "id" | "project" | "createdAt" | "subTickets" | "nextSubTicketCounter" | "linkedBranches">> & {
  add_doc_ref?: AddDocRefInput;
  remove_doc_ref?: string;
  add_linked_branch?: AddLinkedBranchInput;
  remove_linked_branch?: string;
  add_linked_commit?: AddLinkedCommitInput;
  remove_linked_commit?: string;
};

export interface TicketListFilters {
  project?: string;
  status?: TicketStatus;
  assignee?: string;
  priority?: TicketPriority;
  type?: TicketType;
  tags?: string[];
  excludeTags?: string[];
  excludeTypes?: TicketType[];
  search?: string;
}

export type CounterStore = Record<string, number>;

export const DOC_REF_BADGE_ORDER: readonly string[] = ["req", "plan", "spike", "impl", "uat", "orch", "session", "log", "url", "attachment"] as const;

export const STANDARD_DOC_REF_TYPES: readonly string[] = ["req", "uat", "impl", "orch", "plan", "spike", "session", "log", "url", "attachment"] as const;

export const DOC_REF_TYPE_DISPLAY: Readonly<Record<string, string>> = {
  req: "REQ",
  uat: "UAT",
  impl: "IMPL",
  orch: "ORCH",
  plan: "PLAN",
  spike: "SPIKE",
  session: "SESSION",
  log: "LOG",
  url: "URL",
  attachment: "ATTACHMENT",
  requirements: "REQ",
  implementation: "IMPL",
  review: "REVIEW",
  "review-report": "REVIEW",
} as const;
