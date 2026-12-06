import assert from "node:assert/strict";
import test from "node:test";
import { parseReviewBundle } from "../workflows/contracts.js";
import { bytes, bundle } from "./workflow-fixtures.js";

function fixture() {
  const subject = bundle();
  subject.route.mode = "organizer";
  subject.scope.directories = ["alpha", "beta"];
  return { ...subject, organizer: { schemaVersion: "pa-organizer-plan/v1", integrationId: "combined",
    phases: [
      { id: "phase-a", scope: "alpha", dependsOn: [] as string[], effect: { kind: "move-file/v1", source: "input.ts", destination: "moved.ts" } },
      { id: "phase-b", scope: "beta", dependsOn: [] as string[], effect: { kind: "typescript-barrel/v1", modules: ["input"] } },
    ], moves: [{ id: "settled-move", sourceScope: "alpha", destinationScope: "beta", source: "moved.ts", destination: "arrived.ts", dependsOn: ["phase-a"] }] } };
}

test("Organizer package binds a finite phase graph, moves and repair ceiling to exact review bytes", () => {
  const subject = fixture();
  const plan = parseReviewBundle(bytes(subject)).organizer;
  assert.deepEqual(plan?.phases.map(phase => phase.id), ["phase-a", "phase-b"]);
  assert.equal(plan?.repairCap, 0);
  assert.equal(parseReviewBundle(bytes({ ...subject, organizer: { ...subject.organizer, repairCap: 3 } })).organizer?.repairCap, 3);
  assert.equal(parseReviewBundle(bytes(bundle())).organizer, undefined);
});

test("Organizer plan never supplies a legacy writer grant or expands approved scope", () => {
  const reject = (edit: (value: ReturnType<typeof fixture>) => void) => {
    const subject = fixture(); edit(subject);
    assert.throws(() => parseReviewBundle(bytes(subject)), /WORKFLOW_CONTRACT/);
  };
  reject(subject => { subject.route.mode = "orchestrator"; });
  reject(subject => { subject.organizer.phases[0]!.scope = "gamma"; });
  reject(subject => { subject.organizer.phases[0]!.dependsOn = ["phase-b"]; });
  reject(subject => { subject.organizer.moves[0]!.destinationScope = "alpha"; });
  reject(subject => { subject.organizer.moves[0]!.destination = "../alpha/input.ts"; });
  reject(subject => { subject.organizer.moves[0]!.id = "phase-b"; });
  reject(subject => { subject.organizer.integrationId = "phase-a"; });
  reject(subject => { subject.requestedPermissions = ["artifact.publish-pair"]; });
  assert.throws(() => parseReviewBundle(bytes({ ...fixture(), organizer: { ...fixture().organizer, repairCap: 4 } })), /WORKFLOW_CONTRACT/);
});
