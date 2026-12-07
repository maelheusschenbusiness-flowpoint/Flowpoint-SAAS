"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  buildRenderJobCommand,
} = require("./public-audit-production-render-job-command.cjs");

const commitSha = "ecf4aa633e74e640f108257bd0ae4b4c1b46dd08";

test("builds a check job pinned to immutable migration source", () => {
  const command = buildRenderJobCommand({ commitSha, mode: "check" });
  assert.match(command, /node -e/);
  assert.match(command, new RegExp(commitSha));
  assert.match(command, /public-audit-production-migration\.cjs/);
  assert.match(command, /public-audit-release-schema\.sql/);
  assert.match(command, /const mode = "check"/);
  assert.doesNotMatch(command, /PUBLIC_AUDIT_MIGRATION_APPROVAL/);
});

test("requires a separate exact approval before creating an apply command", () => {
  assert.throws(
    () => buildRenderJobCommand({ commitSha, mode: "apply" }),
    /explicit approval/,
  );
  const command = buildRenderJobCommand({
    commitSha,
    mode: "apply",
    approval: "flowpoint_audit_production",
  });
  assert.match(command, /PUBLIC_AUDIT_MIGRATION_APPROVAL/);
  assert.match(command, /flowpoint_audit_production/);
});

test("rejects mutable branches and unsupported migration modes", () => {
  assert.throws(
    () => buildRenderJobCommand({ commitSha: "marketing-render-staging", mode: "check" }),
    /full immutable Git commit SHA/,
  );
  assert.throws(
    () => buildRenderJobCommand({ commitSha, mode: "drop" }),
    /Mode must be either check or apply/,
  );
});
