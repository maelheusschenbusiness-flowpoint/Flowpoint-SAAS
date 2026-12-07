"use strict";

const REPOSITORY =
  "maelheusschenbusiness-flowpoint/Flowpoint-SAAS";
const MIGRATION_PATH = "marketing/scripts/public-audit-production-migration.cjs";
const SCHEMA_PATH = "marketing/scripts/public-audit-release-schema.sql";
const TARGET_DATABASE = "flowpoint_audit_production";

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function buildRenderJobCommand({ commitSha, mode, approval }) {
  if (!/^[a-f0-9]{40}$/i.test(commitSha || "")) {
    throw new Error("A full immutable Git commit SHA is required.");
  }
  if (!["check", "apply"].includes(mode)) {
    throw new Error("Mode must be either check or apply.");
  }
  if (mode === "apply" && approval !== TARGET_DATABASE) {
    throw new Error(`Apply requires explicit approval for ${TARGET_DATABASE}.`);
  }

  const baseUrl = `https://raw.githubusercontent.com/${REPOSITORY}/${commitSha}/`;
  const sourceUrl = `${baseUrl}${MIGRATION_PATH}`;
  const schemaUrl = `${baseUrl}${SCHEMA_PATH}`;
  const bootstrap = [
    "const { createRequire } = require('node:module');",
    "const path = require('node:path');",
    "const serviceRequire = createRequire(path.resolve('package.json'));",
    `const sourceUrl = ${JSON.stringify(sourceUrl)};`,
    `const schemaUrl = ${JSON.stringify(schemaUrl)};`,
    `const mode = ${JSON.stringify(mode)};`,
    mode === "apply"
      ? `process.env.PUBLIC_AUDIT_MIGRATION_APPROVAL = ${JSON.stringify(TARGET_DATABASE)};`
      : "",
    "const fetchText = async (url) => {",
    "  const response = await fetch(url);",
    "  if (!response.ok) throw new Error('Pinned migration source could not be fetched.');",
    "  return response.text();",
    "};",
    "(async () => {",
    "  const [source, schemaSql] = await Promise.all([fetchText(sourceUrl), fetchText(schemaUrl)]);",
    "  const migrationModule = { exports: {} };",
    "  new Function('require', 'module', 'exports', source)(serviceRequire, migrationModule, migrationModule.exports);",
    "  const result = await migrationModule.exports.runMigration({ mode, schemaSql });",
    "  console.log(JSON.stringify(result));",
    "  if (mode === 'check' && !result.readyToApply) process.exitCode = 2;",
    "})().catch(() => {",
    "  console.error(JSON.stringify({ status: 'failed', message: 'Migration job stopped safely; inspect its sanitized preflight output.' }));",
    "  process.exitCode = 1;",
    "});",
  ]
    .filter(Boolean)
    .join(" ");

  return `node -e ${shellQuote(bootstrap)}`;
}

module.exports = { buildRenderJobCommand };
