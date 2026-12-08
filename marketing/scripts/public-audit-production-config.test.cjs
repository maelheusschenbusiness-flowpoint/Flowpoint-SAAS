const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const config = JSON.parse(
  fs.readFileSync(path.join(__dirname, "../wrangler.jsonc"), "utf8"),
);

test("production gateway targets the existing Cloudflare Worker", () => {
  assert.equal(config.env.production.name, "flowpoint-audit-production");
});

test("production gateway targets the selected Render backend and site", () => {
  assert.equal(
    config.env.production.vars.BACKEND_ORIGIN,
    "https://flowpoint-marketing-staging.onrender.com",
  );
  assert.equal(
    config.env.production.vars.PUBLIC_SITE_ORIGIN,
    "https://flowpoint.pro",
  );
});

test("production gateway keeps its custom domain and disables workers.dev", () => {
  assert.equal(config.workers_dev, false);
  assert.deepEqual(config.env.production.routes, [
    { pattern: "audit.flowpoint.pro", custom_domain: true },
  ]);
});

test("staging Worker configuration remains isolated", () => {
  assert.equal(
    config.env.staging.name,
    "flowpoint-public-audit-gateway-staging",
  );
  assert.equal(
    config.env.staging.vars.BACKEND_ORIGIN,
    "https://flowpoint-marketing-staging.onrender.com",
  );
  assert.equal(
    config.env.staging.vars.PUBLIC_SITE_ORIGIN,
    "https://marketing-staging.flowpoint.pro",
  );
});

test("the shared HMAC secret is not committed in Wrangler configuration", () => {
  assert.equal(
    Object.hasOwn(config.env.production.vars, "PUBLIC_AUDIT_GATEWAY_SECRET"),
    false,
  );
});
