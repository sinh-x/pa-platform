import assert from "node:assert/strict";
import test from "node:test";
import { formatDeploymentTaskSection, unverifiedSaveNotice, type DeploymentTaskSnapshot } from "../deploy/task-snapshot.js";

// PAP-456 AC9: start 12:00 UTC, save 12:02, then no todo calls.
const snapshot: DeploymentTaskSnapshot = {
  schemaVersion: 1, deploymentId: "d-ac9", updatedAt: "2026-12-17T12:02:00.000Z", nextId: 3,
  tasks: [
    { id: 1, text: "Done", status: "completed", order: 1, dependencies: [], startedAt: "2026-12-17T11:50:00.000Z", endedAt: "2026-12-17T11:55:00.000Z" },
    { id: 2, text: "Work", status: "in_progress", order: 2, dependencies: [], startedAt: "2026-12-17T12:00:00.000Z", estimateSeconds: 600 },
  ],
};

function read(at: string) {
  const now = new Date(at);
  return formatDeploymentTaskSection(snapshot, unverifiedSaveNotice(snapshot.updatedAt, now),
    { asOf: snapshot.updatedAt, frozen: true, saved: true });
}

test("an unconfirmed Pi save shows its save time and growing age, never a running timer", () => {
  for (const [at, age] of [["2026-12-17T12:03:00Z", "1m"], ["2026-12-17T12:07:00Z", "5m"], ["2026-12-17T12:08:00Z", "6m"]] as const) {
    const text = read(at);
    assert.match(text, new RegExp(`Last saved 2026-12-17 12:02 UTC · age ${age} · session branch unverified · timer stopped at save`));
    assert.match(text, /#2 Work · saved 2m · estimate 10m/);
    assert.doesNotMatch(text, /running/);
    // A completed task keeps its recorded duration.
    assert.match(text, /#1 Done · actual 5m/);
  }
});

test("an invalid or future save time has an unknown age", () => {
  assert.match(unverifiedSaveNotice("2026-12-17T12:10:00.000Z", new Date("2026-12-17T12:08:00Z")), /age unknown/);
  assert.match(unverifiedSaveNotice("not a time", new Date("2026-12-17T12:08:00Z")), /Last saved unknown time · age unknown/);
});

test("an interrupted deployment does not tick or claim a saved interval", () => {
  const text = formatDeploymentTaskSection(snapshot, undefined, { interrupted: true });
  assert.match(text, /#2 Work · interrupted · end unknown/);
});
