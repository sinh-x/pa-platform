import { GIT_CONTEXT_COMMIT_LIMIT, GIT_CONTEXT_FILE_LIMIT, type GitContextState, type GitFileRow } from "./git-context-state.js";

export function formatGitContextLines(state: GitContextState, cwd: string): string[] {
  const pathLine = `Path: ${escapeTerminalControls(cwd)}`;
  if (state.status === "pending") {
    return [
      pathLine,
      "State: loading (pending collection)",
      `Active: ${singleLine(state.activeBranch)}`,
      `Reference: ${singleLine(state.reference.name)} (selected)`,
    ];
  }
  if (state.status !== "ready" && state.status !== "stale") {
    const lines = [pathLine, `State: ${state.status}`];
    if (state.detail) lines.push(`Detail: ${singleLine(state.detail)}`);
    return lines;
  }

  const snapshot = state.snapshot;
  const commits = snapshot.commits.slice(0, GIT_CONTEXT_COMMIT_LIMIT);
  const files = snapshot.files.slice(0, GIT_CONTEXT_FILE_LIMIT);
  const unstagedFiles = snapshot.unstagedFiles.slice(0, GIT_CONTEXT_FILE_LIMIT);
  const commitTruncated = Math.max(snapshot.commitTruncated, snapshot.commitTotal - commits.length);
  const fileTruncated = Math.max(snapshot.fileTruncated, snapshot.fileTotal - files.length);
  const unstagedFileTruncated = Math.max(
    snapshot.unstagedFileTruncated,
    snapshot.unstagedFileTotal - unstagedFiles.length,
  );
  const lines = [
    pathLine,
    state.status === "stale" ? `State: stale (${state.cause})` : "State: ready",
    `Active: ${singleLine(snapshot.activeBranch)}`,
    `Reference: ${singleLine(snapshot.reference.name)} (${snapshot.referenceSource})`,
    `Commits: ${commits.length}/${snapshot.commitTotal} shown${commitTruncated > 0 ? ` • ${commitTruncated} truncated` : ""}`,
  ];
  for (const commit of commits) {
    lines.push(`  ${singleLine(commit.hash)} ${singleLine(commit.message)} — ${singleLine(commit.author)} · ${singleLine(commit.date)}`);
  }
  lines.push(`Diff: +${snapshot.additions} -${snapshot.deletions}`);
  lines.push(`Files: ${files.length}/${snapshot.fileTotal} shown${fileTruncated > 0 ? ` • ${fileTruncated} truncated` : ""}`);
  for (const file of files) lines.push(formatFileRow(file));
  lines.push("Unstaged Changes:");
  lines.push(`Diff: +${snapshot.unstagedAdditions} -${snapshot.unstagedDeletions}`);
  lines.push(`Files: ${unstagedFiles.length}/${snapshot.unstagedFileTotal} shown${unstagedFileTruncated > 0 ? ` • ${unstagedFileTruncated} truncated` : ""}`);
  for (const file of unstagedFiles) lines.push(formatFileRow(file));
  return lines;
}

function formatFileRow(file: GitFileRow): string {
  const counts = file.binary ? "binary" : `+${file.additions ?? 0} -${file.deletions ?? 0}`;
  return `  ${counts} ${singleLine(file.displayPath)}`;
}

function singleLine(value: string): string {
  return value
    .replace(/\r\n|\r|\n/g, "↵")
    .replace(/\t/g, " ")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "�");
}

function escapeTerminalControls(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f-\u009f]/g, (control) =>
    `x${control.charCodeAt(0).toString(16).padStart(2, "0")}`,
  );
}
