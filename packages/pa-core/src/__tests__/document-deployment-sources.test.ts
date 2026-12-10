import assert from "node:assert/strict";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { DOCUMENT_PACKAGE_VERSION, DocumentPackageError, documentSource, parseDocumentPackage } from "../documents/package-contract.js";
import { readDocumentSources } from "../documents/package-tools.js";
import { digest } from "../workflows/contracts.js";
import { documentRuntimeFixture } from "./document-runtime-fixture.js";

const own = "d-abcdef";
const source = (name: string, deployment = own) => `deployments/${deployment}/artifacts/${name}`;

function fixture() {
  const f = documentRuntimeFixture();
  for (const member of f.subject.members) {
    const next = source(`requirements/EX-1/r001/${member.id}.md`);
    mkdirSync(dirname(join(f.root, next)), { recursive: true });
    renameSync(join(f.root, member.source), join(f.root, next));
    member.source = next;
  }
  return f;
}

test("PAP-316 deployment artifact grammar extends v1 without admitting arbitrary roots or deployment aliases", () => {
  assert.equal(DOCUMENT_PACKAGE_VERSION, "pa-document-package/v1");
  for (const path of [source("brief.md"), source("nested/review.txt", "d-000000"), "agent-teams/requirements/artifacts/drafts/d-abcdef/a.md", "agent-teams/requirements/artifacts/reviews/EX-1/r001/a.md"]) assert.equal(documentSource(path), path);
  for (const path of [
    "src/brief.md", "artifacts/brief.md", "/deployments/d-abcdef/artifacts/a.md", "prefix/deployments/d-abcdef/artifacts/a.md",
    "deployments-other/d-abcdef/artifacts/a.md", "deployments/d-abcdef/artifacts-extra/a.md", "deployments/d-abcdef/artifacts", "deployments/d-abcdef/artifacts/",
    source("a.md", "d-abcde"), source("a.md", "d-abcdef0"), source("a.md", "d-ABCDEF"), source("a.md", "d-ghijkl"), source("a.md", "d-abcdef-extra"),
    source("../private.md"), source("nested/../../private.md"), source("./a.md"), source("nested//a.md"), source("nested\\a.md"), source(".git/config"), source("a.md:stream"),
    "agent-teams/requirements/artifacts/packages/EX-1/a.md", "agent-teams/requirements/artifacts/reviews-extra/a.md",
  ]) assert.throws(() => documentSource(path), /DOCUMENT_INPUT|WORKFLOW_CONTRACT/, path);
});

test("PAP-316 deployment sources retain media, size, aggregate and metadata admission limits", () => {
  const f = fixture(); try {
    for (const [mediaType, bytes] of [
      ["image/png", Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])],
      ["image/jpeg", Buffer.from([255, 216, 255, 1, 255, 217])],
      ["text/plain", Buffer.from("Supporting plain text")],
    ] as const) {
      const member = f.subject.members[3]!;
      member.mediaType = mediaType; member.bytes = bytes.length; member.sha256 = digest(bytes); writeFileSync(join(f.root, member.source), bytes);
      assert.deepEqual(readDocumentSources(f.subject, f.root)[3], bytes);
    }
    for (const variant of ["image-limit", "text-limit", "role-media", "aggregate", "member-count", "metadata"] as const) {
      const subject = structuredClone(f.subject), member = subject.members[3]!;
      if (variant === "image-limit") { member.mediaType = "image/png"; member.bytes = 8_388_609; }
      else if (variant === "text-limit") member.bytes = 1_048_577;
      else if (variant === "role-media") subject.members[0]!.mediaType = "image/png";
      else if (variant === "aggregate") {
        for (const member of subject.members.slice(3)) { member.mediaType = "image/png"; member.bytes = 8_388_608; }
      } else {
        for (let i = 0; i < (variant === "member-count" ? 65 : 40); i++) subject.members.push({ ...member, id: `extra-${i}`, source: source(`extra-${i}.md`), description: "x".repeat(variant === "metadata" ? 2048 : 1) });
      }
      assert.throws(() => parseDocumentPackage(subject), DocumentPackageError, variant);
    }
  } finally { f.close(); }
});
