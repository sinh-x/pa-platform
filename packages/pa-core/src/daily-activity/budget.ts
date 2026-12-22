const MiB = 1024 * 1024;

/** Limits for one observation, including its retries. */
export const ACTIVITY_LIMITS = {
  collectionMs: 12_000,
  registryImageBytes: 256 * MiB,
  inputBytes: 512 * MiB,
  records: 250_000,
  metadataEntriesPerDeployment: 20_000,
  /** A serialized page must stay below this size. */
  pageBytes: 2 * MiB,
  hostDeadlineMs: 15_000,
} as const;

/** The most that one reader may use, so that a slow or large source cannot use
 * up the time of the others. Together they are the whole budget. */
export const ACTIVITY_SHARES = {
  admission: { collectionMs: 500, inputBytes: 4 * MiB, records: 5_000 },
  registry: { collectionMs: 3_000, inputBytes: 264 * MiB, records: 25_000 },
  progress: { collectionMs: 2_500, inputBytes: 96 * MiB, records: 70_000 },
  files: { collectionMs: 1_000, inputBytes: 0, records: 0 },
  delivery: { collectionMs: 500, inputBytes: 8 * MiB, records: 5_000 },
  tickets: { collectionMs: 2_500, inputBytes: 112 * MiB, records: 90_000 },
  git: { collectionMs: 2_000, inputBytes: 28 * MiB, records: 55_000 },
} as const;
/** The most that the worktrees of one repository may use of the admission share. */
export const WORKTREE_SHARE = { collectionMs: 200, inputBytes: MiB, records: 1_000 } as const;
interface Limits { collectionMs: number; inputBytes: number; records: number }

export type BudgetReason = "budget-time" | "budget-bytes" | "budget-records";
export class ActivityBudgetError extends Error {
  constructor(readonly reason: BudgetReason) { super(reason); }
}

/** One counter shared by every reader of an observation. Retries reuse it, so
 * they cannot reset what was already spent. Each charge also checks the deadline. */
export class ActivityBudget {
  private bytesUsed = 0;
  private recordsUsed = 0;
  private readonly deadline: number;

  constructor(
    private readonly limits: Limits = ACTIVITY_LIMITS,
    private readonly clock: () => number = () => performance.now(),
    private readonly parent?: ActivityBudget,
  ) { this.deadline = clock() + limits.collectionMs; }

  get used(): { bytes: number; records: number } { return { bytes: this.bytesUsed, records: this.recordsUsed }; }

  /** A part of this budget for one reader. What it uses counts here as well. */
  share(limits: Limits): ActivityBudget { return new ActivityBudget(limits, this.clock, this); }

  remainingMs(): number {
    const remaining = Math.min(this.deadline - this.clock(), this.parent?.remainingMs() ?? Infinity);
    if (remaining <= 0) throw new ActivityBudgetError("budget-time");
    return remaining;
  }

  remainingBytes(): number { return Math.min(this.limits.inputBytes - this.bytesUsed, this.parent?.remainingBytes() ?? Infinity); }

  /** Charge a source of known size before reading it, so an oversized source is refused, not loaded. */
  chargeBytes(count: number): void {
    this.remainingMs();
    if (this.bytesUsed + count > this.limits.inputBytes) throw new ActivityBudgetError("budget-bytes");
    this.parent?.chargeBytes(count);
    this.bytesUsed += count;
  }

  /** Count input that was already read when a limit ended the read. Never refuses. */
  spendBytes(count: number): void {
    this.parent?.spendBytes(count);
    this.bytesUsed += count;
  }

  chargeRecords(count = 1): void {
    this.remainingMs();
    if (this.recordsUsed + count > this.limits.records) throw new ActivityBudgetError("budget-records");
    this.parent?.chargeRecords(count);
    this.recordsUsed += count;
  }
}
