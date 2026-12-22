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
    private readonly limits: { collectionMs: number; inputBytes: number; records: number } = ACTIVITY_LIMITS,
    private readonly clock: () => number = () => performance.now(),
  ) { this.deadline = clock() + limits.collectionMs; }

  get used(): { bytes: number; records: number } { return { bytes: this.bytesUsed, records: this.recordsUsed }; }

  remainingMs(): number {
    const remaining = this.deadline - this.clock();
    if (remaining <= 0) throw new ActivityBudgetError("budget-time");
    return remaining;
  }

  /** Charge a source of known size before reading it, so an oversized source is refused, not loaded. */
  chargeBytes(count: number): void {
    this.remainingMs();
    if (this.bytesUsed + count > this.limits.inputBytes) throw new ActivityBudgetError("budget-bytes");
    this.bytesUsed += count;
  }

  chargeRecords(count = 1): void {
    this.remainingMs();
    if (this.recordsUsed + count > this.limits.records) throw new ActivityBudgetError("budget-records");
    this.recordsUsed += count;
  }
}
