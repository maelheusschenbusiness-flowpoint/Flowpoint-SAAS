"use strict";

const fs = require("node:fs");
const path = require("node:path");
const pg = require("pg");

const TARGET_DATABASE = "flowpoint_audit_production";
const RUNTIME_ROLE = "flowpoint_audit_prod_runtime";
const EXPECTED_PUBLIC_TABLES = new Set([
  "public_audit_concurrency_slots",
  "public_audit_quota_counters",
]);
const REQUIRED_RUNTIME_PRIVILEGES = ["SELECT", "INSERT", "UPDATE", "DELETE"];

function parseConnectionIdentity(value, label) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${label} is missing or is not a valid PostgreSQL URL.`);
  }

  if (!["postgres:", "postgresql:"].includes(url.protocol)) {
    throw new Error(`${label} must use PostgreSQL.`);
  }
  const database = decodeURIComponent(url.pathname.replace(/^\/+/, ""));
  if (!url.hostname || !database) {
    throw new Error(`${label} must include a host and database name.`);
  }

  return {
    host: url.hostname.toLowerCase(),
    port: url.port || "5432",
    database,
  };
}

function quoteIdentifier(value) {
  return `"${String(value).replaceAll('"', '""')}"`;
}

function quoteLiteral(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function getConfiguration(env) {
  const admin = parseConnectionIdentity(
    env.PUBLIC_AUDIT_MIGRATION_ADMIN_URL,
    "PUBLIC_AUDIT_MIGRATION_ADMIN_URL",
  );
  const primary = parseConnectionIdentity(env.DATABASE_URL, "DATABASE_URL");
  const audit = env.PUBLIC_AUDIT_DATABASE_URL
    ? parseConnectionIdentity(
        env.PUBLIC_AUDIT_DATABASE_URL,
        "PUBLIC_AUDIT_DATABASE_URL",
      )
    : null;

  const blockers = [];
  if (admin.host !== primary.host || admin.port !== primary.port) {
    blockers.push(
      "The migration connection and marketing database are not on the same PostgreSQL host.",
    );
  }
  if (admin.database !== primary.database) {
    blockers.push(
      "The migration connection must use the same existing marketing database as DATABASE_URL.",
    );
  }
  if (
    primary.database === TARGET_DATABASE ||
    admin.database === TARGET_DATABASE
  ) {
    blockers.push(
      "The migration connection must not point at the production audit target.",
    );
  }
  if (
    audit &&
    (audit.host !== admin.host ||
      audit.port !== admin.port ||
      audit.database === primary.database)
  ) {
    blockers.push(
      "The existing audit connection must use a separate database on this PostgreSQL server.",
    );
  }

  const config = {
    admin,
    primary,
    audit,
    blockers,
  };
  Object.defineProperty(config, "adminUrl", {
    value: env.PUBLIC_AUDIT_MIGRATION_ADMIN_URL,
    enumerable: false,
  });
  Object.defineProperty(config, "runtimePassword", {
    value: env.PUBLIC_AUDIT_MIGRATION_RUNTIME_PASSWORD || "",
    enumerable: false,
  });
  return config;
}

async function inspectTargetDatabase(Pool, adminUrl, databaseExists) {
  if (!databaseExists) return { unexpectedTables: [] };

  const targetUrl = new URL(adminUrl);
  targetUrl.pathname = `/${TARGET_DATABASE}`;
  const targetPool = new Pool({ connectionString: targetUrl.toString(), max: 1 });
  try {
    const result = await targetPool.query(
      `SELECT relation.relname AS name
         FROM pg_class AS relation
         JOIN pg_namespace AS namespace
           ON namespace.oid = relation.relnamespace
        WHERE namespace.nspname = 'public'
          AND relation.relkind IN ('r', 'p')
        ORDER BY relation.relname`,
    );
    const tables = result.rows.map((row) => row.name);
    return {
      unexpectedTables: tables.filter(
        (table) => !EXPECTED_PUBLIC_TABLES.has(table),
      ),
    };
  } finally {
    await targetPool.end();
  }
}

async function preflight(pool, config, Pool) {
  const blockers = [...config.blockers];
  const identityResult = await pool.query(
    `SELECT current_database() AS database,
            current_user AS role,
            role.rolsuper AS is_superuser,
            role.rolcreatedb AS can_create_database,
            role.rolcreaterole AS can_manage_roles
       FROM pg_roles AS role
      WHERE role.rolname = current_user`,
  );
  const identity = identityResult.rows[0];
  if (!identity) {
    blockers.push("Could not confirm the migration role's PostgreSQL privileges.");
  }
  if (identity && identity.database !== config.admin.database) {
    blockers.push(
      "The migration URL resolved to a different database than expected.",
    );
  }

  const databasesResult = await pool.query(
    `SELECT datname AS name, pg_get_userbyid(datdba) AS owner
       FROM pg_database
      WHERE datname = ANY($1::text[])`,
    [[TARGET_DATABASE, config.primary.database]],
  );
  const databases = new Map(
    databasesResult.rows.map((row) => [row.name, row.owner]),
  );
  const targetExists = databases.has(TARGET_DATABASE);
  const primaryExists = databases.has(config.primary.database);
  if (!primaryExists) {
    blockers.push("DATABASE_URL database was not found on the PostgreSQL server.");
  }
  if (identity && !identity.is_superuser && !identity.can_create_database && !targetExists) {
    blockers.push("The migration role lacks CREATEDB permission.");
  }

  const roleResult = await pool.query(
    `SELECT rolcanlogin AS can_login,
            rolsuper AS is_superuser,
            rolcreatedb AS can_create_database,
            rolcreaterole AS can_manage_roles,
            rolreplication AS can_replicate,
            rolbypassrls AS bypasses_rls,
            rolinherit AS inherits
       FROM pg_roles
      WHERE rolname = $1`,
    [RUNTIME_ROLE],
  );
  const runtimeRole = roleResult.rows[0] || null;
  const membershipResult = await pool.query(
    `SELECT EXISTS (
       SELECT 1
         FROM pg_auth_members
        WHERE member = (SELECT oid FROM pg_roles WHERE rolname = $1)
     ) AS has_role_memberships`,
    [RUNTIME_ROLE],
  );
  const hasRoleMemberships = Boolean(
    membershipResult.rows[0]?.has_role_memberships,
  );
  if (runtimeRole) {
    if (
      !runtimeRole.can_login ||
      runtimeRole.is_superuser ||
      runtimeRole.can_create_database ||
      runtimeRole.can_manage_roles ||
      runtimeRole.can_replicate ||
      runtimeRole.bypasses_rls ||
      runtimeRole.inherits ||
      hasRoleMemberships
    ) {
      blockers.push(
        "The existing audit runtime role is not restricted; no role changes were made.",
      );
    }
    if (
      identity &&
      identity.role !== RUNTIME_ROLE &&
      !identity.is_superuser &&
      !identity.can_manage_roles
    ) {
      blockers.push(
        "The migration role cannot safely manage the existing audit runtime role.",
      );
    }
  } else if (
    identity &&
    !identity.is_superuser &&
    !identity.can_manage_roles
  ) {
    blockers.push("The migration role lacks CREATEROLE permission.");
  }

  if (targetExists) {
    if (databases.get(TARGET_DATABASE) !== identity?.role) {
      blockers.push(
        "The existing production audit database has an unexpected owner; no ownership changes were made.",
      );
    }
    const targetState = await inspectTargetDatabase(
      Pool,
      config.adminUrl,
      true,
    );
    if (targetState.unexpectedTables.length > 0) {
      blockers.push(
        "The existing production audit database contains tables outside the approved quota schema.",
      );
    }
  }

  const passwordConfigured = config.runtimePassword.length >= 32;
  return {
    mode: "check",
    targetDatabase: TARGET_DATABASE,
    runtimeRole: RUNTIME_ROLE,
    adminDatabase: config.admin.database,
    primaryDatabase: config.primary.database,
    existingAuditDatabase: config.audit?.database ?? null,
    targetDatabaseExists: targetExists,
    runtimeRoleExists: Boolean(runtimeRole),
    adminCanCreateDatabase: Boolean(
      identity?.is_superuser || identity?.can_create_database,
    ),
    adminCanManageRoles: Boolean(
      identity?.is_superuser || identity?.can_manage_roles,
    ),
    runtimePasswordConfigured: passwordConfigured,
    readyToApply: blockers.length === 0 && passwordConfigured,
    blockers: passwordConfigured
      ? blockers
      : [...blockers, "A 32-character or longer runtime-role password is not configured."],
  };
}

async function applyMigration(adminPool, config, schemaSql, preflightResult, Pool) {
  if (!schemaSql || !schemaSql.includes("public_audit_quota_counters")) {
    throw new Error("The reviewed quota schema file is missing.");
  }

  if (!preflightResult.targetDatabaseExists) {
    const password = quoteLiteral(config.runtimePassword);
    await adminPool.query(
      `CREATE ROLE ${quoteIdentifier(RUNTIME_ROLE)}
         LOGIN PASSWORD ${password}
         NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`,
    );
    await adminPool.query(
      `CREATE DATABASE ${quoteIdentifier(TARGET_DATABASE)} TEMPLATE template0`,
    );
  } else {
    await adminPool.query(
      `ALTER ROLE ${quoteIdentifier(RUNTIME_ROLE)}
       WITH LOGIN PASSWORD ${quoteLiteral(config.runtimePassword)}
       NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`,
    );
  }

  const targetUrl = new URL(config.adminUrl);
  targetUrl.pathname = `/${TARGET_DATABASE}`;
  const targetPool = new Pool({ connectionString: targetUrl.toString(), max: 1 });
  try {
    await targetPool.query(
      `REVOKE ALL PRIVILEGES ON DATABASE ${quoteIdentifier(TARGET_DATABASE)} FROM PUBLIC`,
    );
    await targetPool.query(
      `GRANT CONNECT ON DATABASE ${quoteIdentifier(TARGET_DATABASE)}
       TO ${quoteIdentifier(RUNTIME_ROLE)}`,
    );
    await targetPool.query(schemaSql);
    await targetPool.query("REVOKE ALL ON SCHEMA public FROM PUBLIC");
    await targetPool.query(
      `GRANT USAGE ON SCHEMA public TO ${quoteIdentifier(RUNTIME_ROLE)}`,
    );
    for (const table of EXPECTED_PUBLIC_TABLES) {
      await targetPool.query(
        `REVOKE ALL ON TABLE public.${quoteIdentifier(table)} FROM PUBLIC`,
      );
      await targetPool.query(
        `GRANT ${REQUIRED_RUNTIME_PRIVILEGES.join(", ")}
         ON TABLE public.${quoteIdentifier(table)}
         TO ${quoteIdentifier(RUNTIME_ROLE)}`,
      );
    }

    const privilegeResult = await targetPool.query(
      `SELECT has_database_privilege($1, $2, 'CONNECT') AS can_connect,
              has_schema_privilege($1, 'public', 'USAGE') AS can_use_schema,
              has_table_privilege($1, 'public.public_audit_quota_counters', 'SELECT,INSERT,UPDATE,DELETE') AS can_use_counters,
              has_table_privilege($1, 'public.public_audit_concurrency_slots', 'SELECT,INSERT,UPDATE,DELETE') AS can_use_slots`,
      [RUNTIME_ROLE, TARGET_DATABASE],
    );
    const privileges = privilegeResult.rows[0];
    if (
      !privileges?.can_connect ||
      !privileges?.can_use_schema ||
      !privileges?.can_use_counters ||
      !privileges?.can_use_slots
    ) {
      throw new Error("Runtime privileges did not validate after migration.");
    }
    return {
      mode: "apply",
      status: "succeeded",
      targetDatabase: TARGET_DATABASE,
      runtimeRole: RUNTIME_ROLE,
      schema: "validated",
      runtimePrivileges: "validated",
      sourceDatabase: config.primary.database,
      countersSeeded: false,
    };
  } finally {
    await targetPool.end();
  }
}

async function runMigration({ mode, schemaSql, env = process.env, Pool = pg.Pool }) {
  if (!["check", "apply"].includes(mode)) {
    throw new Error("Mode must be either check or apply.");
  }
  if (
    mode === "apply" &&
    env.PUBLIC_AUDIT_MIGRATION_APPROVAL !== TARGET_DATABASE
  ) {
    throw new Error(
      "Apply requires explicit approval for flowpoint_audit_production.",
    );
  }

  const config = getConfiguration(env);
  if (
    config.admin.host !== config.primary.host ||
    config.admin.port !== config.primary.port
  ) {
    throw new Error(
      "The migration connection and marketing database are not on the same PostgreSQL host.",
    );
  }
  const pool = new Pool({
    connectionString: config.adminUrl,
    max: 1,
  });
  try {
    const result = await preflight(pool, config, Pool);
    if (mode === "check") return result;
    if (!result.readyToApply) {
      throw new Error(
        `Preflight blocked writes: ${result.blockers.join(" ") || "conditions changed."}`,
      );
    }
    return await applyMigration(pool, config, schemaSql, result, Pool);
  } finally {
    await pool.end();
  }
}

module.exports = {
  TARGET_DATABASE,
  RUNTIME_ROLE,
  getConfiguration,
  parseConnectionIdentity,
  runMigration,
  quoteIdentifier,
  quoteLiteral,
};

if (require.main === module) {
  const mode = process.argv[2];
  const schemaSql = fs.readFileSync(
    path.join(__dirname, "public-audit-release-schema.sql"),
    "utf8",
  );
  runMigration({ mode, schemaSql })
    .then((result) => {
      console.log(JSON.stringify(result));
      if (mode === "check" && !result.readyToApply) process.exitCode = 2;
    })
    .catch((error) => {
      console.error(
        JSON.stringify({
          status: "failed",
          message:
            error.message?.startsWith("Apply requires") ||
            error.message?.startsWith("Mode must")
              ? error.message
              : "Migration stopped safely; inspect configuration and PostgreSQL permissions.",
        }),
      );
      process.exitCode = 1;
    });
}
