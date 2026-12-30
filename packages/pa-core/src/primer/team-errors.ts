// These fixed reasons are safe to display even after an untrusted file read.
// Keep filesystem messages and arbitrary thrown values out of tracked output.
const reasons = {
  role: "PA could not include the selected role instructions",
  alias: "A team instruction alias points to the same file through a different path",
  conflict: "Conflicting team instruction source. The same file also supplies an objective or inline skill",
  blank: "Empty team instruction after expansion",
  hidden: "Markdown before the team instruction hid its heading. Check the task, objective and team description for open fences or comments",
  boundary: "Team instruction crossed a primer section boundary. Check Markdown fences and comments in the task and team content",
  heading: "PA could not locate a Markdown heading in the team content",
};

export class TeamCompositionError extends Error {
  readonly #reason: string;
  constructor(kind: keyof typeof reasons | number, invalidContent = false) {
    const reason = typeof kind === "number"
      ? `Required workflow guide #${kind} ${invalidContent ? "is empty or contains only a template" : "could not be read"}`
      : reasons[kind];
    super(reason);
    this.#reason = reason;
  }

  static reason(error: unknown): string {
    return error && typeof error === "object" && #reason in error ? error.#reason
      : "PA could not compose the complete team instructions. The exact cause is unverified";
  }
}
