"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  TARGET_DATABASE,
  getConfiguration,
  parseConnectionIdentity,
  quoteIdentifier,
  quoteLiteral,
  runMigration,
} = require("./public-audit-production-migration.cjs");

const adminUrl =
  "postgresql://migration_admin:never-print-this@db.internal:5432/flowpoint_marketing";
const baseEnv = {
  PUBLIC_AUDIT_MIGRATION_ADMIN_URL: adminUrl,
  PUBLIC_AUDIT_MIGRATION_RUNTIME_PASSWORD: "a".repeat(40),
  PUBLIC_AUDIT_DATABASE_URL:
    "postgresql://audit_staging:unused@db.internal:5432/flowpoint_audit_staging",
  DATABASE_URL:
    "postgresql://marketing_app:unused@db.internal:5432/flowpoint_marketing",
};

class ReadOnlyPool {
  static queries = [];

  constructor({ connectionString }) {
    this.connectionString = connectionString;
  }

  async query(sql, params = []) {
    ReadOnlyPool.queries.push({ sql, params, connectionString: this.connectionString });
    if (sql.includes("current_database() AS database")) {
      return {
        rows: [{
          database: "flowpoint_marketing",
          role: "migration_admin",
          is_superuser: false,
          can_create_database: true,
          can_manage_roles: true,
        }],
      };
    }
    if (sql.includes("FROM pg_database")) {
      return { rows: [{ name: "flowpoint_marketing", owner: "marketing_owner" }] };
    }
    if (sql.includes("FROM pg_roles") && sql.includes("WHERE rolname = $1")) {
      return { rows: [] };
    }
    if (sql.includes("FROM pg_auth_members")) {
      return { rows: [{ has_role_memberships: false }] };
    }
    throw new Error("Unexpected query in read-only preflight.");
  }

  async end() {}
}

test("parses Render PostgreSQL identities without retaining credentials", () => {
  assert.deepEqual(
    parseConnectionIdentity(adminUrl, "admin URL"),
    { host: "db.internal", port: "5432", database: "flowpoint_marketing" },
  );
  const config = getConfiguration(baseEnv);
  assert.equal(JSON.stringify(config).includes("never-print-this"), false);
  assert.equal(JSON.stringify(config).includes("a".repeat(40)), false);
  assert.equal(config.admin.database, config.primary.database);
});

test("quotes identifiers and literals before constructing scoped DDL", () => {
  assert.equal(quoteIdentifier('a"b'), '"a""b"');
  assert.equal(quoteLiteral("a'b"), "'a''b'");
  assert.equal(TARGET_DATABASE, "flowpoint_audit_production");
});

test("allows the production audit database target while rejecting the marketing database", () => {
  const productionAuditConfig = getConfiguration({
    ...baseEnv,
    PUBLIC_AUDIT_DATABASE_URL:
      "postgresql://audit_prod:unused@db.internal:5432/flowpoint_audit_production",
  });
  const marketingAuditConfig = getConfiguration({
    ...baseEnv,
    PUBLIC_AUDIT_DATABASE_URL:
      "postgresql://marketing_app:unused@db.internal:5432/flowpoint_marketing",
  });

  assert.deepEqual(productionAuditConfig.blockers, []);
  assert.match(
    marketingAuditConfig.blockers.join(" "),
    /separate database/,
  );
});

test("check mode verifies readiness without issuing any write statement", async () => {
  ReadOnlyPool.queries = [];
  const result = await runMigration({
    mode: "check",
    schemaSql: "SELECT 1",
    env: baseEnv,
    Pool: ReadOnlyPool,
  });

  assert.equal(result.readyToApply, true);
  assert.equal(result.targetDatabaseExists, false);
  assert.equal(result.runtimeRoleExists, false);
  assert.equal(result.runtimePasswordConfigured, true);
  assert.equal(result.existingAuditDatabase, "flowpoint_audit_staging");
  assert.ok(ReadOnlyPool.queries.length > 0);
  assert.ok(
    ReadOnlyPool.queries.every(
      ({ sql }) =>
        /^\s*SELECT\b/i.test(sql) &&
        !/\b(CREATE|ALTER|DROP|GRANT|REVOKE|INSERT|UPDATE|DELETE|TRUNCATE)\b/i.test(sql),
    ),
  );
  assert.equal(
    JSON.stringify(result).includes("never-print-this"),
    false,
  );
});

test("check mode blocks a different database host before connecting", async () => {
  let constructed = false;
  class NeverConnectPool {
    constructor() {
      constructed = true;
    }
  }
  const result = await runMigration({
    mode: "check",
    schemaSql: "SELECT 1",
    env: {
      ...baseEnv,
      PUBLIC_AUDIT_MIGRATION_ADMIN_URL:
        "postgresql://migration_admin:secret@wrong.internal:5432/flowpoint_marketing",
    },
    Pool: NeverConnectPool,
  }).catch((error) => error);

  assert.equal(constructed, false);
  assert.match(result.message, /same PostgreSQL host/);
});

test("apply refuses to connect without the explicit target approval", async () => {
  let constructed = false;
  class NeverConnectPool {
    constructor() {
      constructed = true;
    }
  }
  await assert.rejects(
    runMigration({
      mode: "apply",
      schemaSql: "SELECT 1",
      env: baseEnv,
      Pool: NeverConnectPool,
    }),
    /explicit approval/,
  );
  assert.equal(constructed, false);
});

test("approved apply scopes writes to the new audit database only", async () => {
  const queries = [];
  const connections = [];
  class ApplyPool {
    constructor({ connectionString }) {
      this.connectionString = connectionString;
      connections.push(new URL(connectionString));
    }

    async query(sql, params = []) {
      const database = decodeURIComponent(
        new URL(this.connectionString).pathname.slice(1),
      );
      queries.push({ database, sql, params });
      if (sql.includes("current_database() AS database")) {
        return {
          rows: [{
            database: "flowpoint_marketing",
            role: "migration_admin",
            is_superuser: false,
            can_create_database: true,
            can_manage_roles: true,
          }],
        };
      }
      if (sql.includes("FROM pg_database")) {
        return { rows: [{ name: "flowpoint_marketing", owner: "marketing_owner" }] };
      }
      if (sql.includes("FROM pg_roles") && sql.includes("WHERE rolname = $1")) {
        return { rows: [] };
      }
      if (sql.includes("FROM pg_auth_members")) {
        return { rows: [{ has_role_memberships: false }] };
      }
      if (sql.includes("has_database_privilege")) {
        return {
          rows: [{
            can_connect: true,
            can_use_schema: true,
            can_use_counters: true,
            can_use_slots: true,
          }],
        };
      }
      return { rows: [] };
    }

    async end() {}
  }

  const result = await runMigration({
    mode: "apply",
    schemaSql:
      "BEGIN; CREATE TABLE public_audit_quota_counters(id integer); COMMIT;",
    env: {
      ...baseEnv,
      PUBLIC_AUDIT_MIGRATION_APPROVAL: TARGET_DATABASE,
    },
    Pool: ApplyPool,
  });

  assert.equal(result.status, "succeeded");
  assert.equal(result.targetDatabase, TARGET_DATABASE);
  assert.equal(result.countersSeeded, false);
  assert.equal(connections.length, 2);
  assert.equal(connections[1].pathname, `/${TARGET_DATABASE}`);
  assert.equal(connections[1].username, "migration_admin");
  assert.deepEqual(
    [...new Set(queries.map((query) => query.database))].sort(),
    ["flowpoint_audit_production", "flowpoint_marketing"],
  );
  const writes = queries.filter(({ sql }) =>
    /\b(CREATE|ALTER|GRANT|REVOKE|INSERT|UPDATE|DELETE|TRUNCATE)\b/i.test(sql),
  );
  assert.ok(writes.some(({ sql }) => /\bCREATE ROLE\b/i.test(sql)));
  assert.ok(writes.some(({ sql }) => /\bCREATE DATABASE\b/i.test(sql)));
  const primaryDatabaseWrites = writes.filter(
    ({ database }) => database === "flowpoint_marketing",
  );
  assert.ok(
    primaryDatabaseWrites.every(({ sql }) =>
      /^(CREATE ROLE|CREATE DATABASE)\b/i.test(sql.trim()),
    ),
  );
  assert.ok(
    writes.every(
      ({ database, sql }) =>
        database === "flowpoint_audit_production" ||
        /^(CREATE ROLE|CREATE DATABASE)\b/i.test(sql.trim()),
    ),
  );
  assert.equal(JSON.stringify(result).includes("a".repeat(40)), false);
  assert.ok(
    !queries.some(({ sql }) => /\bTRUNCATE\b/i.test(sql)),
    "the migration must not reset quota data",
  );
});
