import { createHash } from "node:crypto";
import { pool } from "@workspace/db";
import { ensureCheckoutPostTokensSchema } from "./init-checkout-post-tokens.js";
import { repairOrgGucPolicies } from "./rls-guc-repair.js";
import { AI_USAGE_IDEMPOTENCY_STATEMENTS, AI_USAGE_IDEMPOTENCY_INDEX,
         aiUsageIdempotencyIndexExists } from "./ai-usage-idempotency-schema.js";
import { logger } from "../lib/logger.js";
import { ensureGbpPerformanceSettingsSchema } from "./init-gbp-performance-settings.js";
import { ensureReplacementAddonTables } from "./init-replacement-addon-tables.js";

// Structural type matching pg.PoolClient — avoids importing "pg" directly
// (pg lives in @workspace/db's private node_modules and is not hoisted).
const TEAM_MEMBERS_EXPECTED: Array<{ col: string; sql: string }> = [
  { col: "id",                    sql: `ALTER TABLE team_members ADD COLUMN IF NOT EXISTS id                    TEXT        NOT NULL DEFAULT '';` },
  { col: "org_id",                sql: `ALTER TABLE team_members ADD COLUMN IF NOT EXISTS org_id                TEXT        NOT NULL DEFAULT 'default';` },
  { col: "name",                  sql: `ALTER TABLE team_members ADD COLUMN IF NOT EXISTS name                  TEXT        NOT NULL DEFAULT '';` },
  { col: "email",                 sql: `ALTER TABLE team_members ADD COLUMN IF NOT EXISTS email                 TEXT        NOT NULL DEFAULT '';` },
  { col: "role",                  sql: `ALTER TABLE team_members ADD COLUMN IF NOT EXISTS role                  TEXT        NOT NULL DEFAULT 'viewer';` },
  { col: "joined",                sql: `ALTER TABLE team_members ADD COLUMN IF NOT EXISTS joined                TEXT        NOT NULL DEFAULT '';` },
  { col: "status",                sql: `ALTER TABLE team_members ADD COLUMN IF NOT EXISTS status                TEXT        NOT NULL DEFAULT 'pending';` },
  { col: "invited_at",            sql: `ALTER TABLE team_members ADD COLUMN IF NOT EXISTS invited_at            TIMESTAMPTZ NOT NULL DEFAULT NOW();` },
  { col: "invited_by",            sql: `ALTER TABLE team_members ADD COLUMN IF NOT EXISTS invited_by            TEXT        NOT NULL DEFAULT '';` },
  { col: "invitation_token_hash", sql: `ALTER TABLE team_members ADD COLUMN IF NOT EXISTS invitation_token_hash TEXT;` },
  { col: "expires_at",            sql: `ALTER TABLE team_members ADD COLUMN IF NOT EXISTS expires_at            TIMESTAMPTZ;` },
  { col: "accepted_at",           sql: `ALTER TABLE team_members ADD COLUMN IF NOT EXISTS accepted_at           TIMESTAMPTZ;` },
  { col: "email_status",          sql: `ALTER TABLE team_members ADD COLUMN IF NOT EXISTS email_status          TEXT        NOT NULL DEFAULT 'pending';` },
  { col: "resend_message_id",     sql: `ALTER TABLE team_members ADD COLUMN IF NOT EXISTS resend_message_id     TEXT;` },
  { col: "email_error",           sql: `ALTER TABLE team_members ADD COLUMN IF NOT EXISTS email_error           TEXT;` },
  { col: "updated_at",            sql: `ALTER TABLE team_members ADD COLUMN IF NOT EXISTS updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW();` },
  { col: "created_at",            sql: `ALTER TABLE team_members ADD COLUMN IF NOT EXISTS created_at            TIMESTAMP   NOT NULL DEFAULT NOW();` },
  { col: "user_id",               sql: `ALTER TABLE team_members ADD COLUMN IF NOT EXISTS user_id               TEXT;` },
  { col: "first_name",            sql: `ALTER TABLE team_members ADD COLUMN IF NOT EXISTS first_name            TEXT;` },
  { col: "last_name",             sql: `ALTER TABLE team_members ADD COLUMN IF NOT EXISTS last_name             TEXT;` },
  { col: "invited_by_user_id",    sql: `ALTER TABLE team_members ADD COLUMN IF NOT EXISTS invited_by_user_id    TEXT;` },
  { col: "joined_at",             sql: `ALTER TABLE team_members ADD COLUMN IF NOT EXISTS joined_at             TIMESTAMPTZ;` },
  { col: "resend_count",          sql: `ALTER TABLE team_members ADD COLUMN IF NOT EXISTS resend_count          INTEGER NOT NULL DEFAULT 0;` },
];

/**
 * Queries information_schema.columns for team_members, logs Present/Expected/Missing,
 * auto-repairs each missing column via ALTER TABLE, then verifies repair succeeded.
 * Every DDL failure is logged with full PostgreSQL error detail.
 */
async function verifyTeamMembersSchema(client: PoolClient): Promise<void> {
  try {
    const snapshot = await client.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_name='team_members' ORDER BY ordinal_position`
    );
    const present  = snapshot.rows.map(r => r.column_name);
    const expected = TEAM_MEMBERS_EXPECTED.map(e => e.col);
    const missing  = expected.filter(c => !present.includes(c));

    logger.info(
      { present, expected, missing },
      `[team_members schema] Present: ${present.join(", ")} | Expected: ${expected.join(", ")} | Missing: ${missing.length ? missing.join(", ") : "none"}`
    );

    if (missing.length === 0) return;

    // Auto-repair each missing column one by one
    for (const col of missing) {
      const entry = TEAM_MEMBERS_EXPECTED.find(e => e.col === col)!;
      logger.warn({ col, sqlStmt: entry.sql }, `[team_members schema] Auto-repairing missing column "${col}"`);

      try {
        await client.query(entry.sql);
      } catch (err) {
        const e = err as Record<string, unknown>;
        logger.error(
          {
            col,
            sqlMsg:        err instanceof Error ? err.message : String(err),
            sqlCode:       e["code"],
            sqlState:      e["code"],
            sqlDetail:     e["detail"],
            sqlConstraint: e["constraint"],
            sqlTable:      e["table"],
            sqlColumn:     e["column"],
            sqlStmt:       entry.sql,
            stack:         err instanceof Error ? err.stack : undefined,
          },
          `[team_members schema] FAILED to repair column "${col}"`
        );
        continue;
      }

      // Confirm the repair took effect
      const check = await client.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns WHERE table_name='team_members' AND column_name=$1`,
        [col]
      );
      if (check.rows.length === 0) {
        logger.error(
          { col, sqlStmt: entry.sql },
          `[team_members schema] Column "${col}" STILL MISSING after ALTER TABLE — DDL silently rejected`
        );
      } else {
        logger.info({ col }, `[team_members schema] Column "${col}" repaired and verified ✓`);
      }
    }

    // Final post-repair snapshot
    const final = await client.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_name='team_members' ORDER BY ordinal_position`
    );
    const finalPresent  = final.rows.map(r => r.column_name);
    const finalMissing  = expected.filter(c => !finalPresent.includes(c));
    if (finalMissing.length > 0) {
      logger.error(
        { finalPresent, finalMissing },
        `[team_members schema] POST-REPAIR: columns still missing: ${finalMissing.join(", ")}`
      );
    } else {
      logger.info({ finalPresent }, "[team_members schema] All expected columns present after auto-repair ✓");
    }
  } catch (err) {
    logger.error({ err }, "[team_members schema] verifyTeamMembersSchema failed — information_schema query error");
  }
}

async function run(client: PoolClient, sql: string): Promise<void> {
  try {
    await client.query(sql);
  } catch (err: unknown) {
    const e   = err as Record<string, unknown>;
    const msg = err instanceof Error ? err.message : String(err);
    // Log the SQL statement (first 120 chars) so production logs reveal which DDL failed
    logger.warn(
      {
        sqlMsg:        msg,
        sqlCode:       e["code"],
        sqlTable:      e["table"],
        sqlColumn:     e["column"],
        sqlConstraint: e["constraint"],
        sqlStmt:       sql.replace(/\s+/g, " ").trim().slice(0, 120),
      },
      "[init-data-tables] Non-fatal SQL warn"
    );
  }
}

export async function initDataTables(): Promise<void> {
  const client = await pool.connect();
  try {
    await run(client, `
      CREATE TABLE IF NOT EXISTS conversion_opportunity_settings (
        org_id TEXT PRIMARY KEY,
        settings JSONB NOT NULL DEFAULT '{}'::jsonb,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await run(client, `ALTER TABLE conversion_opportunity_settings ENABLE ROW LEVEL SECURITY`);
    await run(client, `ALTER TABLE conversion_opportunity_settings FORCE ROW LEVEL SECURITY`);
    await run(client, `DROP POLICY IF EXISTS conversion_opportunity_settings_tenant ON conversion_opportunity_settings`);
    await run(client, `
      CREATE POLICY conversion_opportunity_settings_tenant
      ON conversion_opportunity_settings
      USING (org_id = current_setting('app.current_org_id', true))
      WITH CHECK (org_id = current_setting('app.current_org_id', true))
    `);

    // ── org_settings legacy mirror / profile store ────────────────────────────
    // organizations is the canonical billing source, but this table remains a
    // read-only/dual-write compatibility surface during the auth migration.
    // Keep its bootstrap self-healing: the SQL migrations are not executed by
    // every deployment and a reset database must still be reconstructible.
    await run(client, `
      CREATE TABLE IF NOT EXISTS org_settings (
        org_id                 TEXT PRIMARY KEY DEFAULT 'default',
        plan                   TEXT NOT NULL DEFAULT 'standard',
        email                  TEXT,
        first_name             TEXT,
        last_name              TEXT,
        name                   TEXT,
        org_name               TEXT,
        website                TEXT,
        logo_url               TEXT,
        timezone               TEXT NOT NULL DEFAULT 'Europe/Paris',
        language               TEXT NOT NULL DEFAULT 'en',
        currency               TEXT NOT NULL DEFAULT 'EUR',
        date_format            TEXT,
        time_format            TEXT,
        monthly_budget         NUMERIC,
        primary_site           TEXT,
        industry               TEXT,
        company_size           TEXT,
        billing_email          TEXT,
        stripe_customer_id    TEXT,
        stripe_subscription_id TEXT,
        subscription_status    TEXT,
        trial_ends_at          TIMESTAMPTZ,
        trial_consumed_at      TIMESTAMPTZ,
        trial_started_at       TIMESTAMPTZ,
        pending_plan           TEXT,
        pending_plan_date      TEXT,
        addons                 JSONB NOT NULL DEFAULT '{}'::jsonb,
        usage                  JSONB NOT NULL DEFAULT '{}'::jsonb,
        address                TEXT,
        city                   TEXT,
        postal_code            TEXT,
        country                TEXT,
        region                 TEXT,
        phone                  TEXT,
        vat                    TEXT,
        latitude               NUMERIC,
        longitude              NUMERIC,
        service_area           JSONB NOT NULL DEFAULT '[]'::jsonb,
        location_configured    BOOLEAN NOT NULL DEFAULT false,
        location_source        TEXT,
        created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    // Existing installations may have the smaller migration-004/005 schema.
    // These additive repairs keep profile reads and the billing mirror safe.
    for (const sql of [
      `ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS first_name TEXT`,
      `ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS last_name TEXT`,
      `ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS org_name TEXT`,
      `ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS website TEXT`,
      `ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS date_format TEXT`,
      `ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS time_format TEXT`,
      `ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS stripe_customer_id TEXT`,
      `ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS stripe_subscription_id TEXT`,
      `ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS subscription_status TEXT`,
      `ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS trial_consumed_at TIMESTAMPTZ`,
      `ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS trial_started_at TIMESTAMPTZ`,
      `ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS pending_plan TEXT`,
      `ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS pending_plan_date TEXT`,
      `ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS addons JSONB NOT NULL DEFAULT '{}'::jsonb`,
      `ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS usage JSONB NOT NULL DEFAULT '{}'::jsonb`,
      `ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS address TEXT`,
      `ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS city TEXT`,
      `ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS postal_code TEXT`,
      `ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS country TEXT`,
      `ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS region TEXT`,
      `ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS phone TEXT`,
      `ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS vat TEXT`,
      `ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS latitude NUMERIC`,
      `ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS longitude NUMERIC`,
      `ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS service_area JSONB NOT NULL DEFAULT '[]'::jsonb`,
      `ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS location_configured BOOLEAN NOT NULL DEFAULT false`,
      `ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS location_source TEXT`,
      `ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`,
      `ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`,
    ]) {
      await run(client, sql);
    }
    await run(client, `CREATE INDEX IF NOT EXISTS idx_org_settings_city ON org_settings(city)`);
    await run(client, `CREATE INDEX IF NOT EXISTS idx_org_settings_country ON org_settings(country)`);
    await run(client, `
      INSERT INTO org_settings (org_id, plan)
      VALUES ('default', 'standard')
      ON CONFLICT (org_id) DO NOTHING
    `);

    // ── audits ────────────────────────────────────────────────────────────────
    await run(client, `
      CREATE TABLE IF NOT EXISTS audits (
        id         TEXT PRIMARY KEY,
        url        TEXT NOT NULL,
        score      INTEGER NOT NULL DEFAULT 0,
        status     TEXT NOT NULL DEFAULT 'processing',
        speed      INTEGER NOT NULL DEFAULT 0,
        date       TEXT NOT NULL DEFAULT '',
        issues     INTEGER NOT NULL DEFAULT 0,
        origin     TEXT DEFAULT 'manual',
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      );
    `);
    await run(client, `ALTER TABLE audits ADD COLUMN IF NOT EXISTS origin TEXT DEFAULT 'manual';`);
    await run(client, `ALTER TABLE audits ADD COLUMN IF NOT EXISTS speed INTEGER NOT NULL DEFAULT 0;`);
    await run(client, `ALTER TABLE audits ADD COLUMN IF NOT EXISTS date TEXT NOT NULL DEFAULT '';`);
    await run(client, `ALTER TABLE audits ADD COLUMN IF NOT EXISTS issues INTEGER NOT NULL DEFAULT 0;`);
    // BUGFIX-AUDIT-NAME: audits.name was missing from CREATE TABLE — INSERT (id,url,name,...) failed
    // with Postgres 42703 "column audits.name does not exist" causing every audit creation to return 500.
    await run(client, `ALTER TABLE audits ADD COLUMN IF NOT EXISTS name TEXT NOT NULL DEFAULT '';`);
    await run(client, `ALTER TABLE audits ADD COLUMN IF NOT EXISTS notes TEXT NOT NULL DEFAULT '';`);
    // BUGFIX: audits.org_id was never added outside of the RLS migration
    // (pnpm run migrate), which had never been executed against production —
    // POST /api/audits INSERTs an org_id column that did not exist there,
    // causing a 500 (Postgres 42703 "column audits.org_id does not exist").
    await run(client, `ALTER TABLE audits ADD COLUMN IF NOT EXISTS org_id TEXT NOT NULL DEFAULT 'default';`);
    // created_by: the userId (UUID or email) of the user who created the audit.
    // Used for real-table attribution in /team/contributions — avoids relying on
    // activity_logs identity chain which breaks for legacy/pre-migration user_ids.
    await run(client, `ALTER TABLE audits ADD COLUMN IF NOT EXISTS created_by TEXT;`);
    await run(client, `CREATE INDEX IF NOT EXISTS audits_url_idx ON audits(url);`);
    await run(client, `CREATE INDEX IF NOT EXISTS audits_created_at_idx ON audits(created_at);`);
    await run(client, `CREATE INDEX IF NOT EXISTS audits_org_id_idx ON audits(org_id);`);
    // Back-fill created_by for historical audits from activity_logs (best-effort, non-fatal).
    // Rows already having a non-null created_by are left untouched.
    await run(client, `
      UPDATE audits a
      SET created_by = al.user_id
      FROM (
        SELECT DISTINCT ON (target_id) target_id, user_id
        FROM activity_logs
        WHERE target_type = 'audit'
          AND user_id IS NOT NULL AND user_id NOT IN ('system','')
        ORDER BY target_id, created_at ASC
      ) al
      WHERE al.target_id = a.id
        AND a.created_by IS NULL;
    `).catch(() => { /* non-fatal: activity_logs may not exist yet */ });

    // Second-pass backfill: if activity_logs had no user_id (system/null),
    // attribute remaining NULL created_by rows to the org owner (email or user_id).
    // This covers audits created before the created_by column was populated.
    await run(client, `
      UPDATE audits a
      SET created_by = COALESCE(NULLIF(o.owner_user_id, ''), o.owner_email)
      FROM organizations o
      WHERE a.org_id = o.id::text
        AND (a.created_by IS NULL OR a.created_by = '')
        AND (o.owner_user_id IS NOT NULL AND o.owner_user_id != ''
             OR o.owner_email IS NOT NULL AND o.owner_email != '');
    `).catch(() => { /* non-fatal */ });

    // ── reports + share_tokens ───────────────────────────────────────────────
    // BUGFIX: the `reports` table was never created on production — it only
    // existed in migrations/002_dashboard_tables.sql, which is not wired into
    // any automatic runner. POST /api/reports failed with Postgres 42P01
    // ("relation reports does not exist") -> 500. Columns below match exactly
    // what routes/reports.ts inserts/selects today.
    await run(client, `
      CREATE TABLE IF NOT EXISTS reports (
        id                 TEXT PRIMARY KEY,
        org_id             TEXT NOT NULL DEFAULT 'default',
        name               TEXT NOT NULL,
        type               TEXT NOT NULL DEFAULT 'PDF',
        template_key       TEXT NOT NULL DEFAULT 'seo',
        date               TEXT NOT NULL DEFAULT '',
        pages              INTEGER NOT NULL DEFAULT 0,
        shared             BOOLEAN NOT NULL DEFAULT false,
        audit_id           TEXT DEFAULT '',
        white_label        BOOLEAN NOT NULL DEFAULT false,
        pdf_ready          BOOLEAN NOT NULL DEFAULT false,
        meeting_notes_json TEXT DEFAULT '[]',
        generation_metadata_json TEXT NOT NULL DEFAULT '{}',
        date_start         TEXT DEFAULT '',
        date_end           TEXT DEFAULT '',
        created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await run(client, `ALTER TABLE reports ADD COLUMN IF NOT EXISTS org_id TEXT NOT NULL DEFAULT 'default';`);
    // created_by: real-table attribution for /team/contributions (same pattern as audits + missions)
    await run(client, `ALTER TABLE reports ADD COLUMN IF NOT EXISTS created_by TEXT;`);
    // Back-fill created_by for historical reports from activity_logs (best-effort, non-fatal).
    await run(client, `
      UPDATE reports r
      SET created_by = al.user_id
      FROM (
        SELECT DISTINCT ON (target_id) target_id, user_id
        FROM activity_logs
        WHERE target_type = 'report'
          AND user_id IS NOT NULL AND user_id NOT IN ('system','')
        ORDER BY target_id, created_at ASC
      ) al
      WHERE al.target_id = r.id
        AND r.created_by IS NULL;
    `).catch(() => { /* non-fatal */ });
    // Second-pass backfill: attribute remaining NULL reports to the org owner
    await run(client, `
      UPDATE reports r
      SET created_by = COALESCE(NULLIF(o.owner_user_id, ''), o.owner_email)
      FROM organizations o
      WHERE r.org_id = o.id::text
        AND (r.created_by IS NULL OR r.created_by = '')
        AND (COALESCE(NULLIF(o.owner_user_id,''), o.owner_email) IS NOT NULL
             AND COALESCE(NULLIF(o.owner_user_id,''), o.owner_email) != '');
    `).catch(() => { /* non-fatal */ });
    await run(client, `ALTER TABLE reports ADD COLUMN IF NOT EXISTS type TEXT NOT NULL DEFAULT 'PDF';`);
    await run(client, `ALTER TABLE reports ADD COLUMN IF NOT EXISTS template_key TEXT NOT NULL DEFAULT 'seo';`);
    await run(client, `ALTER TABLE reports ADD COLUMN IF NOT EXISTS generation_metadata_json TEXT NOT NULL DEFAULT '{}';`);
    await run(client, `ALTER TABLE reports ADD COLUMN IF NOT EXISTS pages INTEGER NOT NULL DEFAULT 0;`);
    await run(client, `ALTER TABLE reports ADD COLUMN IF NOT EXISTS shared BOOLEAN NOT NULL DEFAULT false;`);
    await run(client, `ALTER TABLE reports ADD COLUMN IF NOT EXISTS pdf_ready BOOLEAN NOT NULL DEFAULT false;`);
    await run(client, `ALTER TABLE reports ADD COLUMN IF NOT EXISTS meeting_notes_json TEXT DEFAULT '[]';`);
    await run(client, `ALTER TABLE reports ADD COLUMN IF NOT EXISTS generation_metadata_json TEXT NOT NULL DEFAULT '{}';`);
    await run(client, `CREATE INDEX IF NOT EXISTS reports_org_id_idx ON reports(org_id);`);
    await run(client, `CREATE INDEX IF NOT EXISTS reports_date_idx ON reports(date DESC);`);

    await run(client, `
      CREATE TABLE IF NOT EXISTS share_tokens (
        token              TEXT PRIMARY KEY,
        report_id          TEXT NOT NULL,
        org_id             TEXT NOT NULL DEFAULT 'default',
        report_json        TEXT DEFAULT '{}',
        branding_json      TEXT DEFAULT '{}',
        audits_json        TEXT DEFAULT '[]',
        meeting_notes_json TEXT DEFAULT '[]',
        views              INTEGER NOT NULL DEFAULT 0,
        created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        expires_at         TIMESTAMPTZ
      );
    `);
    await run(client, `ALTER TABLE share_tokens ADD COLUMN IF NOT EXISTS org_id TEXT NOT NULL DEFAULT 'default';`);
    await run(client, `CREATE INDEX IF NOT EXISTS share_tokens_report_id_idx ON share_tokens(report_id);`);

    // Agency Reporting Packs: org-scoped recurring deliveries and revocable,
    // read-only customer portals. Portal bearer tokens are SHA-256 hashed.
    await run(client, `
      CREATE TABLE IF NOT EXISTS agency_report_schedules (
        id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL,
        client_name TEXT NOT NULL,
        recipient_email TEXT NOT NULL,
        audit_ids JSONB NOT NULL,
        cron_expression TEXT NOT NULL,
        timezone TEXT NOT NULL DEFAULT 'UTC',
        enabled BOOLEAN NOT NULL DEFAULT true,
        last_run_at TIMESTAMPTZ,
        last_status TEXT,
        last_error TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await run(client, `CREATE INDEX IF NOT EXISTS agency_report_schedules_org_idx ON agency_report_schedules(org_id, enabled)`);
    await run(client, `
      CREATE TABLE IF NOT EXISTS agency_report_schedule_runs (
        id TEXT PRIMARY KEY,
        schedule_id TEXT NOT NULL,
        org_id TEXT NOT NULL,
        slot TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'running',
        report_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
        error TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (schedule_id, slot)
      )
    `);
    await run(client, `CREATE INDEX IF NOT EXISTS agency_report_schedule_runs_org_idx ON agency_report_schedule_runs(org_id, created_at DESC)`);
    await run(client, `
      CREATE TABLE IF NOT EXISTS agency_customer_portals (
        id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        client_name TEXT NOT NULL,
        report_ids JSONB NOT NULL,
        expires_at TIMESTAMPTZ NOT NULL,
        revoked_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        created_by TEXT
      )
    `);
    await run(client, `CREATE INDEX IF NOT EXISTS agency_customer_portals_org_idx ON agency_customer_portals(org_id, created_at DESC)`);
    for (const table of ["agency_report_schedules", "agency_report_schedule_runs", "agency_customer_portals"]) {
      await run(client, `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`);
      await run(client, `ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`);
      await run(client, `
        DO $$ BEGIN
          IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='${table}' AND policyname='${table}_tenant') THEN
            CREATE POLICY ${table}_tenant ON ${table}
              USING (org_id = current_setting('app.current_org_id', true))
              WITH CHECK (org_id = current_setting('app.current_org_id', true));
          END IF;
        END $$
      `);
    }
    // Public portal reads prove possession of the one-way token hash inside a
    // transaction, then switch the same transaction to the portal's org scope.
    await run(client, `
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='agency_customer_portals' AND policyname='agency_portal_bearer_select') THEN
          CREATE POLICY agency_portal_bearer_select ON agency_customer_portals FOR SELECT
            USING (token_hash = current_setting('app.agency_portal_token_hash', true));
        END IF;
      END $$
    `);

    // ── tracked_keywords ─────────────────────────────────────────────────────
    // BUGFIX: production's tracked_keywords table existed but was missing the
    // `url` column (and several others) that keyword-engine.ts's trackKeyword()
    // reads/writes — POST /api/keywords/track failed with Postgres 42703
    // ("column tracked_keywords.url does not exist") -> 500.
    await run(client, `
      CREATE TABLE IF NOT EXISTS tracked_keywords (
        id               TEXT PRIMARY KEY,
        org_id           TEXT NOT NULL DEFAULT 'default',
        keyword          TEXT NOT NULL,
        url              TEXT,
        location         TEXT NOT NULL DEFAULT 'France',
        device           TEXT NOT NULL DEFAULT 'desktop',
        intent           TEXT,
        tag              TEXT,
        cluster_id       TEXT,
        active           BOOLEAN NOT NULL DEFAULT true,
        current_position INTEGER,
        prev_position    INTEGER,
        position_change  INTEGER DEFAULT 0,
        search_volume    INTEGER DEFAULT 0,
        difficulty       INTEGER DEFAULT 0,
        trend            TEXT DEFAULT 'stable',
        volatility       REAL DEFAULT 0,
        last_sync_at     TIMESTAMPTZ,
        created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await run(client, `ALTER TABLE tracked_keywords ADD COLUMN IF NOT EXISTS url TEXT;`);
    await run(client, `ALTER TABLE tracked_keywords ADD COLUMN IF NOT EXISTS intent TEXT;`);
    await run(client, `ALTER TABLE tracked_keywords ADD COLUMN IF NOT EXISTS tag TEXT;`);
    await run(client, `ALTER TABLE tracked_keywords ADD COLUMN IF NOT EXISTS cluster_id TEXT;`);
    await run(client, `ALTER TABLE tracked_keywords ADD COLUMN IF NOT EXISTS active BOOLEAN NOT NULL DEFAULT true;`);
    await run(client, `ALTER TABLE tracked_keywords ADD COLUMN IF NOT EXISTS current_position INTEGER;`);
    await run(client, `ALTER TABLE tracked_keywords ADD COLUMN IF NOT EXISTS prev_position INTEGER;`);
    await run(client, `ALTER TABLE tracked_keywords ADD COLUMN IF NOT EXISTS position_change INTEGER DEFAULT 0;`);
    await run(client, `ALTER TABLE tracked_keywords ADD COLUMN IF NOT EXISTS search_volume INTEGER DEFAULT 0;`);
    await run(client, `ALTER TABLE tracked_keywords ADD COLUMN IF NOT EXISTS difficulty INTEGER DEFAULT 0;`);
    await run(client, `ALTER TABLE tracked_keywords ADD COLUMN IF NOT EXISTS trend TEXT DEFAULT 'stable';`);
    await run(client, `ALTER TABLE tracked_keywords ADD COLUMN IF NOT EXISTS volatility REAL DEFAULT 0;`);
    await run(client, `ALTER TABLE tracked_keywords ADD COLUMN IF NOT EXISTS last_sync_at TIMESTAMPTZ;`);
    await run(client, `ALTER TABLE tracked_keywords ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();`);
    // Matches the ON CONFLICT (org_id, keyword, device, location) target used by trackKeyword().
    // Idempotent: skips silently if the constraint already exists instead of
    // logging a "Non-fatal SQL warn" on every restart.
    await run(client, `
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint WHERE conname = 'tracked_keywords_org_kw_dev_loc_key'
        ) THEN
          ALTER TABLE tracked_keywords
            ADD CONSTRAINT tracked_keywords_org_kw_dev_loc_key UNIQUE (org_id, keyword, device, location);
        END IF;
      END $$;
    `);
    await run(client, `CREATE INDEX IF NOT EXISTS tracked_keywords_org_active_idx ON tracked_keywords(org_id, active);`);

    // ── google_oauth_states ──────────────────────────────────────────────────
    // BUGFIX: table was never created anywhere — migrations 014/015 only add
    // RLS policies to it, assuming it already exists. registerOAuthState()
    // in routes/google.ts failed with Postgres 42P01 ("relation
    // google_oauth_states does not exist"), which was unhandled (no try/catch)
    // -> raw 500 on GET /api/google/connect.
    await run(client, `
      CREATE TABLE IF NOT EXISTS google_oauth_states (
        state      TEXT PRIMARY KEY,
        org_id     TEXT NOT NULL DEFAULT 'default',
        expires_at TIMESTAMPTZ NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await run(client, `ALTER TABLE google_oauth_states ADD COLUMN IF NOT EXISTS org_id TEXT NOT NULL DEFAULT 'default';`);
    await run(client, `CREATE INDEX IF NOT EXISTS google_oauth_states_expires_idx ON google_oauth_states(expires_at);`);

    // ── google_tokens — shared Google OAuth tokens (GBP / GA4 / GSC) ──────────
    // BUGFIX: table was never created by any migration (it only existed where it
    // had been created by hand). On a fresh database the OAuth callback failed
    // with Postgres 42P01 inside saveTokens(), so no Google product could connect.
    // Schema mirrors the existing production table; IF NOT EXISTS keeps it a no-op there.
    await run(client, `
      CREATE TABLE IF NOT EXISTS google_tokens (
        id            BIGSERIAL   PRIMARY KEY,
        org_id        TEXT        NOT NULL,
        account_id    TEXT        NOT NULL,
        access_token  TEXT,
        refresh_token TEXT,
        expires_at    TIMESTAMPTZ,
        created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await run(client, `CREATE UNIQUE INDEX IF NOT EXISTS google_tokens_org_account_unique ON google_tokens(org_id, account_id);`);
    await run(client, `CREATE INDEX IF NOT EXISTS idx_google_tokens_org ON google_tokens(org_id);`);

    // ── google_product_connections — per-product disconnect flags ─────────────
    // Stores explicit connect/disconnect state per Google product (gbp/ga4/gsc)
    // per org. This allows per-product disconnect while the shared OAuth token
    // remains valid for the other products.
    await run(client, `
      CREATE TABLE IF NOT EXISTS google_product_connections (
        org_id     TEXT        NOT NULL,
        product    TEXT        NOT NULL,
        connected  BOOLEAN     NOT NULL DEFAULT true,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (org_id, product)
      )
    `);
    await run(client, `CREATE INDEX IF NOT EXISTS google_product_connections_org_idx ON google_product_connections(org_id);`);
    // ── RLS for google_product_connections ────────────────────────────────────
    await run(client, `ALTER TABLE google_product_connections ENABLE ROW LEVEL SECURITY`);
    await run(client, `ALTER TABLE google_product_connections FORCE ROW LEVEL SECURITY`);
    await run(client, `
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='google_product_connections' AND policyname='tenant_select') THEN
          CREATE POLICY tenant_select ON google_product_connections FOR SELECT TO PUBLIC
            USING (org_id = current_setting('app.current_org_id', true));
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='google_product_connections' AND policyname='tenant_insert') THEN
          CREATE POLICY tenant_insert ON google_product_connections FOR INSERT TO PUBLIC
            WITH CHECK (org_id = current_setting('app.current_org_id', true));
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='google_product_connections' AND policyname='tenant_update') THEN
          CREATE POLICY tenant_update ON google_product_connections FOR UPDATE TO PUBLIC
            USING (org_id = current_setting('app.current_org_id', true));
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='google_product_connections' AND policyname='tenant_delete') THEN
          CREATE POLICY tenant_delete ON google_product_connections FOR DELETE TO PUBLIC
            USING (org_id = current_setting('app.current_org_id', true));
        END IF;
      END $$
    `);

    // ── audit_schedules ───────────────────────────────────────────────────────
    await run(client, `
      CREATE TABLE IF NOT EXISTS audit_schedules (
        id         TEXT PRIMARY KEY,
        url        TEXT NOT NULL,
        frequency  TEXT NOT NULL DEFAULT 'weekly',
        next_run   TIMESTAMP,
        last_run   TIMESTAMP,
        enabled    BOOLEAN NOT NULL DEFAULT true,
        org_id     TEXT NOT NULL DEFAULT 'default',
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      );
    `);
    await run(client, `ALTER TABLE audit_schedules ADD COLUMN IF NOT EXISTS org_id TEXT NOT NULL DEFAULT 'default';`);
    await run(client, `ALTER TABLE audit_schedules ADD COLUMN IF NOT EXISTS enabled BOOLEAN NOT NULL DEFAULT true;`);
    await run(client, `ALTER TABLE audit_schedules ADD COLUMN IF NOT EXISTS next_run TIMESTAMP;`);
    await run(client, `ALTER TABLE audit_schedules ADD COLUMN IF NOT EXISTS last_run TIMESTAMP;`);
    await run(client, `CREATE INDEX IF NOT EXISTS audit_schedules_url_idx ON audit_schedules(url);`);
    await run(client, `CREATE INDEX IF NOT EXISTS audit_schedules_org_id_idx ON audit_schedules(org_id);`);

    // ── notifications ─────────────────────────────────────────────────────────
    await run(client, `
      CREATE TABLE IF NOT EXISTS notifications (
        id         TEXT PRIMARY KEY,
        org_id     TEXT NOT NULL DEFAULT 'default',
        type       TEXT NOT NULL DEFAULT 'info',
        title      TEXT NOT NULL,
        message    TEXT NOT NULL,
        read       BOOLEAN NOT NULL DEFAULT false,
        link       TEXT,
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      );
    `);
    await run(client, `ALTER TABLE notifications ADD COLUMN IF NOT EXISTS org_id TEXT NOT NULL DEFAULT 'default';`);
    await run(client, `ALTER TABLE notifications ADD COLUMN IF NOT EXISTS link TEXT;`);
    await run(client, `ALTER TABLE notifications ADD COLUMN IF NOT EXISTS read BOOLEAN NOT NULL DEFAULT false;`);
    // Per-recipient notifications (chat): NULL = org-wide, non-NULL = visible only
    // to that member (matched against userId OR email). Read state is then
    // per-recipient — one member's "mark all read" cannot clear another's alerts.
    await run(client, `ALTER TABLE notifications ADD COLUMN IF NOT EXISTS recipient_id TEXT;`);
    await run(client, `CREATE INDEX IF NOT EXISTS notifications_org_id_idx ON notifications(org_id);`);
    await run(client, `CREATE INDEX IF NOT EXISTS notifications_created_at_idx ON notifications(created_at);`);
    await run(client, `CREATE INDEX IF NOT EXISTS notifications_read_idx ON notifications(read);`);

    // ── competitors ───────────────────────────────────────────────────────────
    await run(client, `
      CREATE TABLE IF NOT EXISTS competitors (
        id            TEXT PRIMARY KEY,
        name          TEXT NOT NULL,
        url           TEXT NOT NULL,
        domain_rating INTEGER NOT NULL DEFAULT 0,
        keywords      INTEGER NOT NULL DEFAULT 0,
        traffic       INTEGER NOT NULL DEFAULT 0,
        threat_level  TEXT NOT NULL DEFAULT 'low',
        delta         INTEGER DEFAULT 0,
        created_at    TIMESTAMP NOT NULL DEFAULT NOW()
      );
    `);
    await run(client, `ALTER TABLE competitors ADD COLUMN IF NOT EXISTS domain_rating INTEGER NOT NULL DEFAULT 0;`);
    await run(client, `ALTER TABLE competitors ADD COLUMN IF NOT EXISTS threat_level TEXT NOT NULL DEFAULT 'low';`);
    await run(client, `ALTER TABLE competitors ADD COLUMN IF NOT EXISTS delta INTEGER DEFAULT 0;`);
    await run(client, `ALTER TABLE competitors ADD COLUMN IF NOT EXISTS org_id TEXT NOT NULL DEFAULT 'default';`);
    await run(client, `ALTER TABLE competitors ADD COLUMN IF NOT EXISTS data_status TEXT NOT NULL DEFAULT 'unavailable';`);
    await run(client, `ALTER TABLE competitors ADD COLUMN IF NOT EXISTS data_provider TEXT;`);
    await run(client, `ALTER TABLE competitors ADD COLUMN IF NOT EXISTS provider_model TEXT;`);
    await run(client, `ALTER TABLE competitors ADD COLUMN IF NOT EXISTS data_fetched_at TIMESTAMP;`);
    await run(client, `ALTER TABLE competitors ADD COLUMN IF NOT EXISTS data_error TEXT;`);
    await run(client, `CREATE INDEX IF NOT EXISTS competitors_domain_rating_idx ON competitors(domain_rating);`);
    await run(client, `CREATE INDEX IF NOT EXISTS competitors_org_id_idx ON competitors(org_id);`);

    // ── competitor_analysis ───────────────────────────────────────────────────
    await run(client, `
      CREATE TABLE IF NOT EXISTS competitor_analysis (
        id              TEXT PRIMARY KEY,
        org_id          TEXT NOT NULL DEFAULT 'default',
        competitor_id   TEXT NOT NULL,
        url_fetched     TEXT NOT NULL DEFAULT '',
        value_prop      TEXT NOT NULL DEFAULT 'Non déterminé',
        target_audience TEXT NOT NULL DEFAULT 'Non déterminé',
        products        TEXT NOT NULL DEFAULT 'Non déterminé',
        arguments       JSONB NOT NULL DEFAULT '[]',
        differentiators JSONB NOT NULL DEFAULT '[]',
        features        JSONB NOT NULL DEFAULT '[]',
        plans           JSONB NOT NULL DEFAULT '[]',
        pricing         TEXT NOT NULL DEFAULT 'Non déterminé',
        trial           TEXT NOT NULL DEFAULT 'Non déterminé',
        ctas            JSONB NOT NULL DEFAULT '[]',
        strengths       JSONB NOT NULL DEFAULT '[]',
        weaknesses      JSONB NOT NULL DEFAULT '[]',
        advantages      JSONB NOT NULL DEFAULT '[]',
        disadvantages   JSONB NOT NULL DEFAULT '[]',
        differentiating JSONB NOT NULL DEFAULT '[]',
        you_better      JSONB NOT NULL DEFAULT '[]',
        they_better     JSONB NOT NULL DEFAULT '[]',
        opportunities   JSONB NOT NULL DEFAULT '[]',
        feature_matrix  JSONB NOT NULL DEFAULT '[]',
        sources         JSONB NOT NULL DEFAULT '[]',
        snapshot_hash   TEXT NOT NULL DEFAULT '',
        changes_detected JSONB NOT NULL DEFAULT '[]',
        pages_fetched   INTEGER NOT NULL DEFAULT 0,
        ai_available    BOOLEAN NOT NULL DEFAULT false,
        created_at      TIMESTAMP NOT NULL DEFAULT NOW(),
        updated_at      TIMESTAMP NOT NULL DEFAULT NOW(),
        UNIQUE(competitor_id, org_id)
      );
    `);
    await run(client, `CREATE INDEX IF NOT EXISTS competitor_analysis_org_idx ON competitor_analysis(org_id);`);
    await run(client, `CREATE INDEX IF NOT EXISTS competitor_analysis_comp_idx ON competitor_analysis(competitor_id);`);
    // ── Security: RLS must be applied inline, right after table creation.
    // runRlsMigrationIfNeeded() runs BEFORE initDataTables() in both the
    // full-init and fast-path sequences, so any table created here would be
    // left unprotected until the NEXT startup.  Applying it here closes the
    // gap on first boot and on every subsequent boot (all ALTER/CREATE are
    // idempotent — IF NOT EXISTS / DROP POLICY IF EXISTS guard repeats).
    await run(client, `ALTER TABLE competitor_analysis ENABLE ROW LEVEL SECURITY`);
    await run(client, `ALTER TABLE competitor_analysis FORCE ROW LEVEL SECURITY`);
    await run(client, `DROP POLICY IF EXISTS "tenant_select" ON competitor_analysis`);
    await run(client, `DROP POLICY IF EXISTS "tenant_insert" ON competitor_analysis`);
    await run(client, `DROP POLICY IF EXISTS "tenant_update" ON competitor_analysis`);
    await run(client, `DROP POLICY IF EXISTS "tenant_delete" ON competitor_analysis`);
    await run(client, `CREATE POLICY "tenant_select" ON competitor_analysis FOR SELECT USING     (COALESCE(org_id::text,'default') = current_setting('app.current_org_id', true))`);
    await run(client, `CREATE POLICY "tenant_insert" ON competitor_analysis FOR INSERT WITH CHECK (COALESCE(org_id::text,'default') = current_setting('app.current_org_id', true))`);
    await run(client, `CREATE POLICY "tenant_update" ON competitor_analysis FOR UPDATE USING     (COALESCE(org_id::text,'default') = current_setting('app.current_org_id', true))`);
    await run(client, `CREATE POLICY "tenant_delete" ON competitor_analysis FOR DELETE USING     (COALESCE(org_id::text,'default') = current_setting('app.current_org_id', true))`);
    await run(client, `ALTER TABLE competitor_analysis ADD COLUMN IF NOT EXISTS feature_matrix JSONB NOT NULL DEFAULT '[]';`);
    await run(client, `ALTER TABLE competitor_analysis ADD COLUMN IF NOT EXISTS you_better JSONB NOT NULL DEFAULT '[]';`);
    await run(client, `ALTER TABLE competitor_analysis ADD COLUMN IF NOT EXISTS they_better JSONB NOT NULL DEFAULT '[]';`);
    await run(client, `ALTER TABLE competitor_analysis ADD COLUMN IF NOT EXISTS opportunities JSONB NOT NULL DEFAULT '[]';`);

    // ── alert_events ──────────────────────────────────────────────────────────
    await run(client, `
      CREATE TABLE IF NOT EXISTS alert_events (
        id           TEXT PRIMARY KEY,
        rule_id      TEXT NOT NULL DEFAULT '',
        rule_name    TEXT NOT NULL DEFAULT '',
        type         TEXT NOT NULL DEFAULT 'seo_score',
        metric_value REAL,
        threshold    REAL,
        operator     TEXT NOT NULL DEFAULT 'lt',
        severity     TEXT NOT NULL DEFAULT 'warning',
        message      TEXT NOT NULL DEFAULT '',
        site_url     TEXT NOT NULL DEFAULT '',
        read_at      TIMESTAMP,
        resolved_at  TIMESTAMP,
        triggered_at TIMESTAMP NOT NULL DEFAULT NOW()
      );
    `);
    await run(client, `CREATE INDEX IF NOT EXISTS alert_events_triggered_at_idx ON alert_events(triggered_at DESC);`);
    await run(client, `CREATE INDEX IF NOT EXISTS alert_events_read_at_idx ON alert_events(read_at);`);
    // BUG-W2-ALT-003: new columns for real alert pipeline
    await run(client, `ALTER TABLE alert_events ADD COLUMN IF NOT EXISTS org_id     TEXT NOT NULL DEFAULT 'default';`);
    await run(client, `ALTER TABLE alert_events ADD COLUMN IF NOT EXISTS monitor_id TEXT NOT NULL DEFAULT '';`);
    await run(client, `ALTER TABLE alert_events ADD COLUMN IF NOT EXISTS status     TEXT NOT NULL DEFAULT 'open';`);
    await run(client, `ALTER TABLE alert_events ADD COLUMN IF NOT EXISTS dedupe_key TEXT;`);
    // operator is inapplicable for event-based types (monitor_down/up) — allow NULL
    await run(client, `ALTER TABLE alert_events ALTER COLUMN operator DROP NOT NULL;`);
    await run(client, `ALTER TABLE alert_events ALTER COLUMN operator DROP DEFAULT;`);
    await run(client, `CREATE INDEX IF NOT EXISTS alert_events_org_id_idx    ON alert_events(org_id);`);
    await run(client, `CREATE INDEX IF NOT EXISTS alert_events_monitor_id_idx ON alert_events(monitor_id);`);
    // B3: replace old dedupe index (blocked re-firing after resolve) with one
    // conditioned on status='open' so resolved events free their dedupe slot.
    await run(client, `DROP INDEX IF EXISTS alert_events_dedupe_key_idx;`);
    await run(client, `CREATE UNIQUE INDEX IF NOT EXISTS alert_events_open_dedupe_key_idx ON alert_events(dedupe_key) WHERE dedupe_key IS NOT NULL AND status = 'open';`);

    // ── calendar_events ───────────────────────────────────────────────────────
    await run(client, `
      CREATE TABLE IF NOT EXISTS calendar_events (
        id         TEXT PRIMARY KEY,
        title      TEXT NOT NULL,
        site       TEXT NOT NULL DEFAULT '',
        type       TEXT NOT NULL DEFAULT 'Autre',
        date       TEXT NOT NULL DEFAULT '',
        start_time TEXT NOT NULL DEFAULT '',
        duration   INTEGER NOT NULL DEFAULT 60,
        notes      TEXT NOT NULL DEFAULT '',
        org_id     TEXT NOT NULL DEFAULT 'default',
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      );
    `);
    await run(client, `ALTER TABLE calendar_events ADD COLUMN IF NOT EXISTS org_id TEXT NOT NULL DEFAULT 'default';`);
    await run(client, `ALTER TABLE calendar_events ADD COLUMN IF NOT EXISTS client_name TEXT NOT NULL DEFAULT '';`);
    // Phase 3 — colonnes IA calendrier (Undo + enrichissement)
    await run(client, `ALTER TABLE calendar_events ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();`);
    await run(client, `ALTER TABLE calendar_events ADD COLUMN IF NOT EXISTS priority TEXT NOT NULL DEFAULT 'normal';`);
    await run(client, `ALTER TABLE calendar_events ADD COLUMN IF NOT EXISTS color TEXT NOT NULL DEFAULT '';`);
    await run(client, `ALTER TABLE calendar_events ADD COLUMN IF NOT EXISTS reminder INTEGER NOT NULL DEFAULT 0;`);
    await run(client, `ALTER TABLE calendar_events ADD COLUMN IF NOT EXISTS linked_mission_id TEXT;`);
    await run(client, `ALTER TABLE calendar_events ADD COLUMN IF NOT EXISTS rrule TEXT;`); // Phase 3 — récurrents
    await run(client, `ALTER TABLE calendar_events ADD COLUMN IF NOT EXISTS series_id TEXT;`); // Phase 3.2 — lien occurrences
    await run(client, `CREATE INDEX IF NOT EXISTS calendar_events_date_idx ON calendar_events(date);`);
    await run(client, `CREATE INDEX IF NOT EXISTS calendar_events_org_id_idx ON calendar_events(org_id);`);
    await run(client, `CREATE INDEX IF NOT EXISTS calendar_events_date_org_idx ON calendar_events(org_id, date);`);
    await run(client, `CREATE INDEX IF NOT EXISTS calendar_events_series_idx ON calendar_events(org_id, series_id) WHERE series_id IS NOT NULL;`);

    // ── report_exports ────────────────────────────────────────────────────────
    await run(client, `
      CREATE TABLE IF NOT EXISTS report_exports (
        id         TEXT PRIMARY KEY,
        report_id  TEXT NOT NULL DEFAULT '',
        org_id     TEXT NOT NULL DEFAULT 'default',
        format     TEXT NOT NULL DEFAULT 'pdf',
        url        TEXT,
        size       INTEGER DEFAULT 0,
        expires_at TIMESTAMP,
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      );
    `);
    await run(client, `ALTER TABLE report_exports ADD COLUMN IF NOT EXISTS org_id     TEXT      NOT NULL DEFAULT 'default';`);
    await run(client, `ALTER TABLE report_exports ADD COLUMN IF NOT EXISTS report_id  TEXT      NOT NULL DEFAULT '';`);
    await run(client, `ALTER TABLE report_exports ADD COLUMN IF NOT EXISTS format     TEXT      NOT NULL DEFAULT 'pdf';`);
    await run(client, `ALTER TABLE report_exports ADD COLUMN IF NOT EXISTS url        TEXT;`);
    await run(client, `ALTER TABLE report_exports ADD COLUMN IF NOT EXISTS size       INTEGER   DEFAULT 0;`);
    await run(client, `ALTER TABLE report_exports ADD COLUMN IF NOT EXISTS expires_at TIMESTAMP;`);
    await run(client, `ALTER TABLE report_exports ADD COLUMN IF NOT EXISTS created_at TIMESTAMP NOT NULL DEFAULT NOW();`);
    await run(client, `CREATE INDEX IF NOT EXISTS report_exports_org_id_idx     ON report_exports(org_id);`);
    await run(client, `CREATE INDEX IF NOT EXISTS report_exports_created_at_idx ON report_exports(created_at);`);

    // ── custom_domains ──────────────────────────────────────────────────────────
    // White-label custom-domain feature (routes/white-label.ts). Previously this
    // table was only referenced by the RLS migration list but had no CREATE TABLE,
    // so every /white-label/domains* endpoint failed with 42P01 on a fresh DB.
    // Columns match exactly what white-label.ts inserts/selects/updates.
    await run(client, `
      CREATE TABLE IF NOT EXISTS custom_domains (
        id                 TEXT        PRIMARY KEY,
        org_id             TEXT        NOT NULL DEFAULT 'default',
        domain             TEXT        NOT NULL DEFAULT '',
        status             TEXT        NOT NULL DEFAULT 'pending_dns',
        ssl_active         BOOLEAN     NOT NULL DEFAULT false,
        verification_token TEXT,
        verified_at        TIMESTAMPTZ,
        created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await run(client, `ALTER TABLE custom_domains ADD COLUMN IF NOT EXISTS org_id             TEXT        NOT NULL DEFAULT 'default';`);
    await run(client, `ALTER TABLE custom_domains ADD COLUMN IF NOT EXISTS domain             TEXT        NOT NULL DEFAULT '';`);
    await run(client, `ALTER TABLE custom_domains ADD COLUMN IF NOT EXISTS status             TEXT        NOT NULL DEFAULT 'pending_dns';`);
    await run(client, `ALTER TABLE custom_domains ADD COLUMN IF NOT EXISTS ssl_active         BOOLEAN     NOT NULL DEFAULT false;`);
    await run(client, `ALTER TABLE custom_domains ADD COLUMN IF NOT EXISTS created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW();`);
    await run(client, `ALTER TABLE custom_domains ADD COLUMN IF NOT EXISTS verification_token TEXT;`);
    await run(client, `ALTER TABLE custom_domains ADD COLUMN IF NOT EXISTS verified_at        TIMESTAMPTZ;`);
    await run(client, `ALTER TABLE custom_domains ADD COLUMN IF NOT EXISTS render_domain_id  TEXT;`);
    await run(client, `ALTER TABLE custom_domains ADD COLUMN IF NOT EXISTS render_target_host TEXT;`);
    await run(client, `ALTER TABLE custom_domains ADD COLUMN IF NOT EXISTS last_checked_at   TIMESTAMPTZ;`);
    await run(client, `ALTER TABLE custom_domains ADD COLUMN IF NOT EXISTS last_error        TEXT;`);
    await run(client, `ALTER TABLE custom_domains ADD COLUMN IF NOT EXISTS updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW();`);
    await run(client, `CREATE INDEX IF NOT EXISTS custom_domains_org_id_idx ON custom_domains(org_id);`);
    // A custom hostname must be globally claimable by one organization only.
    // If legacy duplicates exist, index creation fails non-fatally and the
    // domain-create route refuses new claims until the data is reviewed.
    await run(client, `CREATE UNIQUE INDEX IF NOT EXISTS custom_domains_domain_unique_idx ON custom_domains (lower(domain));`);
    await run(client, `CREATE UNIQUE INDEX IF NOT EXISTS custom_domains_org_unique_idx ON custom_domains (org_id);`);

    // ── custom_domains — ENABLE + FORCE RLS + 4 tenant isolation policies ─────
    // Supabase Security Advisor flagged custom_domains as public without RLS.
    // FORCE ensures even superuser pool connections are subject to the policy.
    await run(client, `ALTER TABLE custom_domains ENABLE ROW LEVEL SECURITY`);
    await run(client, `ALTER TABLE custom_domains FORCE ROW LEVEL SECURITY`);
    await run(client, `
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='custom_domains' AND policyname='custom_domains_tenant_select') THEN
          CREATE POLICY custom_domains_tenant_select ON custom_domains FOR SELECT
            USING (org_id = current_setting('app.current_org_id', true));
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='custom_domains' AND policyname='custom_domains_tenant_insert') THEN
          CREATE POLICY custom_domains_tenant_insert ON custom_domains FOR INSERT
            WITH CHECK (org_id = current_setting('app.current_org_id', true));
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='custom_domains' AND policyname='custom_domains_tenant_update') THEN
          CREATE POLICY custom_domains_tenant_update ON custom_domains FOR UPDATE
            USING  (org_id = current_setting('app.current_org_id', true))
            WITH CHECK (org_id = current_setting('app.current_org_id', true));
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='custom_domains' AND policyname='custom_domains_tenant_delete') THEN
          CREATE POLICY custom_domains_tenant_delete ON custom_domains FOR DELETE
            USING (org_id = current_setting('app.current_org_id', true));
        END IF;
      END $$;
    `);

    // ── report_templates (unconditional self-heal) ─────────────────────────────
    // Also created inside the missing-production-tables-v3 migration block below,
    // but that block is skipped once the migration flag is set. White-label GET
    // /templates now self-heals via initDataTables on a 42P01, so the table must
    // be (re)provisionable on every boot — not only on first init. Idempotent.
    await run(client, `
      CREATE TABLE IF NOT EXISTS report_templates (
        id                       TEXT        PRIMARY KEY,
        org_id                   TEXT        NOT NULL DEFAULT 'default',
        name                     TEXT        NOT NULL DEFAULT '',
        logo_url                 TEXT,
        primary_color            TEXT,
        secondary_color          TEXT,
        font                     TEXT,
        footer_text              TEXT,
        header_text              TEXT,
        hide_flowpoint_branding  BOOLEAN     NOT NULL DEFAULT false,
        is_default               BOOLEAN     NOT NULL DEFAULT false,
        created_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at               TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await run(client, `CREATE INDEX IF NOT EXISTS report_templates_org_idx ON report_templates(org_id);`);

    // ── team_messages ─────────────────────────────────────────────────────────
    await run(client, `
      CREATE TABLE IF NOT EXISTS team_messages (
        id          TEXT PRIMARY KEY,
        org_id      TEXT NOT NULL DEFAULT 'default',
        sender_id   TEXT NOT NULL DEFAULT 'user',
        sender_name TEXT NOT NULL DEFAULT '',
        content     TEXT NOT NULL DEFAULT '',
        channel     TEXT NOT NULL DEFAULT 'general',
        type        TEXT NOT NULL DEFAULT 'text',
        created_at  TIMESTAMP NOT NULL DEFAULT NOW()
      );
    `);
    await run(client, `ALTER TABLE team_messages ADD COLUMN IF NOT EXISTS org_id      TEXT NOT NULL DEFAULT 'default';`);
    await run(client, `ALTER TABLE team_messages ADD COLUMN IF NOT EXISTS sender_id   TEXT NOT NULL DEFAULT 'user';`);
    await run(client, `ALTER TABLE team_messages ADD COLUMN IF NOT EXISTS sender_name TEXT NOT NULL DEFAULT '';`);
    await run(client, `ALTER TABLE team_messages ADD COLUMN IF NOT EXISTS content     TEXT NOT NULL DEFAULT '';`);
    await run(client, `ALTER TABLE team_messages ADD COLUMN IF NOT EXISTS channel     TEXT NOT NULL DEFAULT 'general';`);
    await run(client, `ALTER TABLE team_messages ADD COLUMN IF NOT EXISTS type             TEXT NOT NULL DEFAULT 'text';`);
    await run(client, `ALTER TABLE team_messages ADD COLUMN IF NOT EXISTS attachment_url  TEXT;`);
    await run(client, `ALTER TABLE team_messages ADD COLUMN IF NOT EXISTS attachment_name TEXT;`);
    await run(client, `CREATE INDEX IF NOT EXISTS team_messages_org_id_idx  ON team_messages(org_id);`);
    await run(client, `CREATE INDEX IF NOT EXISTS team_messages_channel_idx ON team_messages(channel);`);

    // ── team_files ──────────────────────────────────────────────────────────
    await run(client, `
      CREATE TABLE IF NOT EXISTS team_files (
        id          TEXT PRIMARY KEY,
        org_id      TEXT NOT NULL DEFAULT 'default',
        name        TEXT NOT NULL,
        type        TEXT NOT NULL DEFAULT 'file',
        size        INTEGER DEFAULT 0,
        content     TEXT,
        shared_by   TEXT DEFAULT '',
        created_at  TIMESTAMP NOT NULL DEFAULT NOW()
      );
    `);
    await run(client, `CREATE INDEX IF NOT EXISTS team_files_org_id_idx ON team_files(org_id);`);

    // ── org_secrets — per-org secure credential storage ───────────────────────
    await run(client, `
      CREATE TABLE IF NOT EXISTS org_secrets (
        org_id      TEXT NOT NULL DEFAULT 'default',
        key         TEXT NOT NULL DEFAULT '',
        value       TEXT NOT NULL DEFAULT '',
        created_at  TIMESTAMP NOT NULL DEFAULT NOW(),
        PRIMARY KEY (org_id, key)
      );
    `);
    await run(client, `CREATE INDEX IF NOT EXISTS org_secrets_org_id_idx ON org_secrets(org_id);`);

    // ── billing_events — Stripe webhook idempotency table ────────────────────
    // Self-heal: table may be missing on older deployments (schema gap).
    // stripe-webhook.ts fails-open with 42P01 and logs a warning until this runs.
    await run(client, `
      CREATE TABLE IF NOT EXISTS billing_events (
        id               SERIAL PRIMARY KEY,
        org_id           TEXT        NOT NULL DEFAULT '_system_',
        type             TEXT        NOT NULL DEFAULT '',
        stripe_event_id  TEXT        UNIQUE,
        amount           INTEGER     NOT NULL DEFAULT 0,
        currency         TEXT        NOT NULL DEFAULT 'eur',
        metadata         JSONB,
        created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await run(client, `CREATE INDEX IF NOT EXISTS billing_events_org_id_idx        ON billing_events(org_id);`);
    await run(client, `CREATE INDEX IF NOT EXISTS billing_events_stripe_event_id_idx ON billing_events(stripe_event_id);`);
    await run(client, `ALTER TABLE billing_events ADD COLUMN IF NOT EXISTS metadata JSONB;`);
    // ── Security: billing_events must not be publicly readable without RLS ─────
    // Supabase security advisor flags any table in public schema with RLS disabled.
    // billing_events is written by Stripe webhooks via pool (superuser — bypasses RLS)
    // and read by billing-service.ts also via pool.  ENABLE RLS + deny-all is correct:
    // user sessions see nothing, service connections see everything.
    await run(client, `ALTER TABLE billing_events ENABLE ROW LEVEL SECURITY`);
    await run(client, `ALTER TABLE billing_events FORCE ROW LEVEL SECURITY`);
    // A SELECT policy lets org-scoped dashboard billing history work for authed sessions:
    await run(client, `DROP POLICY IF EXISTS "be_select" ON billing_events`);
    await run(client, `CREATE POLICY "be_select" ON billing_events FOR SELECT USING (org_id = current_setting('app.current_org_id', true))`);
    await run(client, `DROP POLICY IF EXISTS "be_insert" ON billing_events`);
    await run(client, `DROP POLICY IF EXISTS "be_update" ON billing_events`);

    // ── checkout_subscription_claims — un checkout = un abonnement ────────────
    // Verrou atomique de la creation d'abonnement Stripe. Sans elle, trois
    // appels concurrents de finalize-checkout creent trois abonnements : mesure
    // faite en mode test, trois lignes `trialing` sur le meme prix. Voir
    // services/checkout-subscription-claim.ts.
    // Backend-only : RLS active ET forcee, aucune policy publique — deni
    // implicite pour anon/authenticated, comme pending_signups.
    await run(client, `
      CREATE TABLE IF NOT EXISTS checkout_subscription_claims (
        attempt_key      TEXT PRIMARY KEY,
        intent_id        TEXT        NOT NULL,
        plan             TEXT        NOT NULL DEFAULT '',
        price_id         TEXT        NOT NULL DEFAULT '',
        org_ref          TEXT,
        subscription_id  TEXT,
        attempts         INTEGER     NOT NULL DEFAULT 1,
        claimed_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        claim_expires_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        settled_at       TIMESTAMPTZ,
        created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await run(client, `CREATE INDEX IF NOT EXISTS checkout_subscription_claims_intent_idx ON checkout_subscription_claims(intent_id);`);
    await run(client, `ALTER TABLE checkout_subscription_claims ENABLE ROW LEVEL SECURITY`);
    await run(client, `ALTER TABLE checkout_subscription_claims FORCE ROW LEVEL SECURITY`);

    // ── Policies branchees sur la variable que withOrgDb pose ─────────────────
    // Les CREATE POLICY d'origine sont gardes par IF NOT EXISTS : corriger leur
    // SQL ne repare aucune base existante. Voir services/rls-guc-repair.ts.
    try {
      const { repaired } = await repairOrgGucPolicies(client);
      if (repaired.length > 0) {
        logger.info({ repaired }, "[init-data-tables] policies reposees sur app.current_org_id");
      }
    } catch (err) {
      logger.error({ err }, "[init-data-tables] reparation des policies impossible");
    }

    // ── checkout_post_tokens — jeton de premiere session apres paiement ───────
    // Pose ici, dans le chemin autoritaire du schema, donc AVANT le
    // durcissement RLS (etape 11) et l'audit d'isolation (etape 12) de
    // migrate.mjs. Jusqu'ici la table n'etait creee qu'au demarrage du serveur,
    // apres la migration : l'audit ne la voyait pas, et elle existait sans
    // policy. Schema et policies sont poses par la meme fonction.
    await ensureCheckoutPostTokensSchema(client);
    // L'appartenance des moniteurs BetterStack n'est PAS posee ici.
    // `initDataTables` est appelee par `migrate.ts`, c'est-a-dire par la
    // migration PostgreSQL V1 — en attente d'autorisation. La table
    // `bs_monitor_ownership` doit pouvoir etre appliquee independamment : elle
    // a sa propre migration (`migrations/024_bs_monitor_ownership.sql`) et est
    // posee au demarrage du serveur par `ensureBsOwnershipSchema` dans
    // index.ts. Les deux chemins sont idempotents et sans dependance mutuelle.

    // ── AI billing tables — create before any self-healing ALTERs ─────────────
    // These tables used to be assumed to exist from an external/legacy schema.
    // That made a clean database reset unrecoverable: the ALTER statements below
    // were swallowed as warnings, then initAiMigration aborted on ai_usage_logs.
    // Keep the base schema here so a fresh database can boot deterministically.
    await run(client, `
      CREATE TABLE IF NOT EXISTS ai_usage_logs (
        id               TEXT PRIMARY KEY,
        org_id           TEXT NOT NULL DEFAULT 'default',
        user_id          TEXT,
        feature          TEXT NOT NULL DEFAULT '',
        model            TEXT NOT NULL DEFAULT 'gpt-5-mini',
        tokens_used      INTEGER NOT NULL DEFAULT 0,
        credits_used     NUMERIC NOT NULL DEFAULT 0,
        credits_debited  NUMERIC NOT NULL DEFAULT 0,
        tokens_in        INTEGER NOT NULL DEFAULT 0,
        tokens_out       INTEGER NOT NULL DEFAULT 0,
        cached_tokens    INTEGER NOT NULL DEFAULT 0,
        cost_eur         NUMERIC NOT NULL DEFAULT 0,
        real_cost_eur    NUMERIC NOT NULL DEFAULT 0,
        latency_ms       INTEGER NOT NULL DEFAULT 0,
        duration_ms      INTEGER NOT NULL DEFAULT 0,
        success          BOOLEAN NOT NULL DEFAULT true,
        metadata         JSONB,
        idempotency_key  TEXT,
        provider         TEXT,
        created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    // Market Intelligence report snapshots. This table is deliberately
    // separate from market_trends/opportunities: those are derived datasets,
    // not immutable report history.
    await run(client, `
      CREATE TABLE IF NOT EXISTS ai_market_reports (
        id           TEXT PRIMARY KEY,
        org_id       TEXT NOT NULL DEFAULT 'default',
        title        TEXT NOT NULL,
        summary      TEXT NOT NULL DEFAULT '',
        data         JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_by   TEXT,
        generated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await run(client, `ALTER TABLE ai_market_reports ADD COLUMN IF NOT EXISTS org_id TEXT NOT NULL DEFAULT 'default'`);
    await run(client, `ALTER TABLE ai_market_reports ADD COLUMN IF NOT EXISTS title TEXT NOT NULL DEFAULT ''`);
    await run(client, `ALTER TABLE ai_market_reports ADD COLUMN IF NOT EXISTS summary TEXT NOT NULL DEFAULT ''`);
    await run(client, `ALTER TABLE ai_market_reports ADD COLUMN IF NOT EXISTS data JSONB NOT NULL DEFAULT '{}'::jsonb`);
    await run(client, `ALTER TABLE ai_market_reports ADD COLUMN IF NOT EXISTS created_by TEXT`);
    await run(client, `ALTER TABLE ai_market_reports ADD COLUMN IF NOT EXISTS generated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`);
    await run(client, `CREATE INDEX IF NOT EXISTS ai_market_reports_org_history_idx ON ai_market_reports (org_id, generated_at DESC, id DESC)`);
    await run(client, `ALTER TABLE ai_market_reports ENABLE ROW LEVEL SECURITY`);
    for (const [op, cmd] of [
      ["select", "FOR SELECT USING (org_id = current_setting('app.current_org_id', true))"],
      ["insert", "FOR INSERT WITH CHECK (org_id = current_setting('app.current_org_id', true))"],
      ["update", "FOR UPDATE USING (org_id = current_setting('app.current_org_id', true))"],
      ["delete", "FOR DELETE USING (org_id = current_setting('app.current_org_id', true))"],
    ] as [string, string][]) {
      await run(client, `DROP POLICY IF EXISTS "tenant_${op}" ON ai_market_reports`);
      await run(client, `CREATE POLICY "tenant_${op}" ON ai_market_reports ${cmd}`);
    }
    await run(client, `
      CREATE TABLE IF NOT EXISTS ai_monthly_usage (
        id             TEXT PRIMARY KEY,
        org_id         TEXT NOT NULL DEFAULT 'default',
        month          TEXT NOT NULL,
        credits_used   NUMERIC NOT NULL DEFAULT 0,
        credits_limit  INTEGER NOT NULL DEFAULT 100000,
        credits_extra  INTEGER NOT NULL DEFAULT 0,
        cost_eur       NUMERIC NOT NULL DEFAULT 0,
        request_count  INTEGER NOT NULL DEFAULT 0,
        tokens_used    BIGINT NOT NULL DEFAULT 0,
        reset_at       TIMESTAMPTZ,
        updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (org_id, month)
      );
    `);
    await run(client, `
      CREATE TABLE IF NOT EXISTS ai_credit_purchases (
        id                       TEXT PRIMARY KEY,
        org_id                   TEXT NOT NULL DEFAULT 'default',
        pack                     TEXT NOT NULL DEFAULT '',
        credits                  INTEGER NOT NULL DEFAULT 0,
        amount_eur_cents         INTEGER NOT NULL DEFAULT 0,
        stripe_session_id        TEXT,
        stripe_payment_intent    TEXT,
        created_at               TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    // ── ai_usage_logs — extended cost logging columns ────────────────────────
    await run(client, `ALTER TABLE ai_usage_logs ADD COLUMN IF NOT EXISTS provider TEXT;`);
    await run(client, `ALTER TABLE ai_usage_logs ADD COLUMN IF NOT EXISTS cached_tokens INTEGER NOT NULL DEFAULT 0;`);
    await run(client, `ALTER TABLE ai_usage_logs ADD COLUMN IF NOT EXISTS real_cost_eur REAL NOT NULL DEFAULT 0;`);
    await run(client, `ALTER TABLE ai_usage_logs ADD COLUMN IF NOT EXISTS credits_debited INTEGER NOT NULL DEFAULT 0;`);
    await run(client, `ALTER TABLE ai_usage_logs ADD COLUMN IF NOT EXISTS duration_ms INTEGER NOT NULL DEFAULT 0;`);
    // cost_eur, credits_used, tokens_in/out, latency_ms, success, metadata — missing from original CREATE TABLE
    await run(client, `ALTER TABLE ai_usage_logs ADD COLUMN IF NOT EXISTS cost_eur REAL NOT NULL DEFAULT 0;`);
    await run(client, `ALTER TABLE ai_usage_logs ADD COLUMN IF NOT EXISTS credits_used INTEGER NOT NULL DEFAULT 0;`);
    await run(client, `ALTER TABLE ai_usage_logs ADD COLUMN IF NOT EXISTS tokens_in INTEGER NOT NULL DEFAULT 0;`);
    await run(client, `ALTER TABLE ai_usage_logs ADD COLUMN IF NOT EXISTS tokens_out INTEGER NOT NULL DEFAULT 0;`);
    await run(client, `ALTER TABLE ai_usage_logs ADD COLUMN IF NOT EXISTS latency_ms INTEGER NOT NULL DEFAULT 0;`);
    await run(client, `ALTER TABLE ai_usage_logs ADD COLUMN IF NOT EXISTS success BOOLEAN NOT NULL DEFAULT true;`);
    await run(client, `ALTER TABLE ai_usage_logs ADD COLUMN IF NOT EXISTS metadata JSONB;`);
    await run(client, `CREATE INDEX IF NOT EXISTS ai_usage_logs_provider_idx ON ai_usage_logs(provider, created_at DESC);`);
    await run(client, `CREATE INDEX IF NOT EXISTS ai_usage_logs_model_idx ON ai_usage_logs(model, created_at DESC);`);
    await run(client, `CREATE INDEX IF NOT EXISTS ai_usage_logs_feature_idx ON ai_usage_logs(feature, created_at DESC);`);

    // ── ai_usage_logs — index UNIQUE d'idempotence (anti double-facturation) ──
    // Toute l'idempotence de la facturation IA repose sur cet index : il
    // manquait ici, et migrations/*.sql ne s'exécutent pas en production.
    // Le DDL est partagé avec initAiMigration (qui, lui, s'exécute aussi au
    // démarrage « fast path ») pour que les deux chemins produisent le même
    // état. Voir ai-usage-idempotency-schema.ts et migrations/019_*.sql.
    for (const step of AI_USAGE_IDEMPOTENCY_STATEMENTS) {
      await run(client, step.sql);
    }
    // run() n'échoue jamais : l'absence de l'index serait sinon silencieuse
    // alors qu'elle casse l'écriture de consommation. Vérification bruyante.
    try {
      if (!(await aiUsageIdempotencyIndexExists(client))) {
        logger.error({ index: AI_USAGE_IDEMPOTENCY_INDEX },
          "[init-data-tables] index d'idempotence ABSENT — le débit des crédits IA n'est pas protégé contre le rejeu");
      }
    } catch (err) {
      logger.warn({ err }, "[init-data-tables] vérification de l'index d'idempotence impossible");
    }

    // ── ai_monthly_usage — credits/cost columns missing from original CREATE TABLE ──
    await run(client, `ALTER TABLE ai_monthly_usage ADD COLUMN IF NOT EXISTS credits_used INTEGER NOT NULL DEFAULT 0;`);
    await run(client, `ALTER TABLE ai_monthly_usage ADD COLUMN IF NOT EXISTS cost_eur REAL NOT NULL DEFAULT 0;`);
    await run(client, `ALTER TABLE ai_monthly_usage ADD COLUMN IF NOT EXISTS tokens_used INTEGER NOT NULL DEFAULT 0;`);
    await run(client, `ALTER TABLE ai_monthly_usage ADD COLUMN IF NOT EXISTS reset_at TIMESTAMPTZ;`);
    await run(client, `ALTER TABLE ai_monthly_usage ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();`);

    // ── org_settings — ensure all expected columns exist ─────────────────────
    await run(client, `ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS trial_ends_at            TIMESTAMPTZ;`);
    await run(client, `ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS trial_ending_notified_at  TIMESTAMPTZ;`);
    await run(client, `ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS email                     TEXT;`);
    await run(client, `ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS first_name                TEXT;`);
    await run(client, `ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS subscription_status       TEXT NOT NULL DEFAULT 'none';`);
    // Fix existing rows: change DEFAULT so new rows get 'none', not 'active'
    await run(client, `ALTER TABLE org_settings ALTER COLUMN subscription_status SET DEFAULT 'none';`);
    // Fix: if trial_ends_at was created as TEXT in an older schema, cast to TIMESTAMPTZ
    // so that comparisons with NOW() work (prevents 42883 operator mismatch).
    await run(client, `
      DO $$ BEGIN
        IF EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'org_settings'
            AND column_name = 'trial_ends_at' AND data_type = 'text'
        ) THEN
          ALTER TABLE org_settings
            ALTER COLUMN trial_ends_at TYPE TIMESTAMPTZ
            USING NULLIF(trial_ends_at, '')::timestamptz;
        END IF;
      END $$;
    `);
    await run(client, `CREATE INDEX IF NOT EXISTS org_settings_trial_ends_at_idx ON org_settings(trial_ends_at) WHERE trial_ends_at IS NOT NULL;`);
    await run(client, `CREATE INDEX IF NOT EXISTS org_settings_sub_status_idx    ON org_settings(subscription_status);`);

    // ── trial_consumed_at / trial_started_at — explicit trial lifecycle tracking ──
    // trial_consumed_at: set by Stripe webhook when the FIRST real trialing subscription
    //   is created. NULL = no real Stripe trial was ever started (may be old fake DB trial).
    // trial_started_at:  set when trial_consumed_at is set (can be same value, kept separate
    //   for analytics).
    await run(client, `ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS trial_consumed_at TIMESTAMPTZ;`);
    await run(client, `ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS trial_started_at  TIMESTAMPTZ;`);
    await run(client, `CREATE INDEX IF NOT EXISTS org_settings_trial_consumed_idx ON org_settings(trial_consumed_at) WHERE trial_consumed_at IS NOT NULL;`);

    // ── Reclassify fake DB trials → pending_billing ──────────────────────────
    // Accounts created before 2026-07-26 got subscription_status='trialing' at signup
    // without a real Stripe subscription. These are NOT real trials.
    // This UPDATE is idempotent — only touches rows that match the pattern.
    // Accounts with a real Stripe subscription OR trial_consumed_at are left untouched.
    await run(client, `
      UPDATE org_settings
      SET    subscription_status = 'pending_billing',
             updated_at          = NOW()
      WHERE  subscription_status = 'trialing'
        AND  (stripe_subscription_id IS NULL OR stripe_subscription_id = '')
        AND  trial_consumed_at IS NULL;
    `);

    // ── team_members — self-healing creation ──────────────────────────────────
    // ALL columns required by the STEP 6 INSERT are included here so fresh DBs
    // (where CREATE TABLE IF NOT EXISTS actually runs) never hit 42703.
    // Existing DBs fall through to the ALTER TABLE ADD COLUMN IF NOT EXISTS block.
    await run(client, `
      CREATE TABLE IF NOT EXISTS team_members (
        id                    TEXT        NOT NULL DEFAULT '',
        org_id                TEXT        NOT NULL DEFAULT 'default',
        name                  TEXT        NOT NULL DEFAULT '',
        email                 TEXT        NOT NULL DEFAULT '',
        role                  TEXT        NOT NULL DEFAULT 'viewer',
        joined                TEXT        NOT NULL DEFAULT '',
        status                TEXT        NOT NULL DEFAULT 'pending',
        invited_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        invited_by            TEXT        NOT NULL DEFAULT '',
        invitation_token_hash TEXT,
        expires_at            TIMESTAMPTZ,
        accepted_at           TIMESTAMPTZ,
        email_status          TEXT        NOT NULL DEFAULT 'pending',
        resend_message_id     TEXT,
        email_error           TEXT,
        updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        created_at            TIMESTAMP   NOT NULL DEFAULT NOW(),
        PRIMARY KEY (id)
      );
    `);
    await run(client, `CREATE INDEX IF NOT EXISTS team_members_org_id_idx ON team_members(org_id);`);
    await run(client, `CREATE INDEX IF NOT EXISTS team_members_email_idx ON team_members(org_id, email);`);

    // ── alert_rules — CREATE first (idempotent), then ensure columns ─────────
    // Without CREATE TABLE, ALTER TABLE on a fresh DB logs a non-fatal warn but
    // the table never gets created, so INSERT → 500 ("relation does not exist").
    await run(client, `
      CREATE TABLE IF NOT EXISTS alert_rules (
        id           TEXT        PRIMARY KEY,
        org_id       TEXT        NOT NULL DEFAULT 'default',
        name         TEXT        NOT NULL DEFAULT '',
        type         TEXT        NOT NULL DEFAULT 'seo_score',
        operator     TEXT        NOT NULL DEFAULT 'lt',
        threshold    REAL        NOT NULL DEFAULT 0,
        duration_min INTEGER     NOT NULL DEFAULT 0,
        channels     JSONB       NOT NULL DEFAULT '["email"]',
        site_urls    JSONB       NOT NULL DEFAULT '[]',
        enabled      BOOLEAN     NOT NULL DEFAULT true,
        created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await run(client, `ALTER TABLE alert_rules ADD COLUMN IF NOT EXISTS org_id        TEXT    NOT NULL DEFAULT 'default';`);
    await run(client, `ALTER TABLE alert_rules ADD COLUMN IF NOT EXISTS operator      TEXT    NOT NULL DEFAULT 'lt';`);
    await run(client, `ALTER TABLE alert_rules ADD COLUMN IF NOT EXISTS duration_min  INTEGER NOT NULL DEFAULT 0;`);
    await run(client, `ALTER TABLE alert_rules ADD COLUMN IF NOT EXISTS site_urls     JSONB   NOT NULL DEFAULT '[]';`);
    await run(client, `ALTER TABLE alert_rules ADD COLUMN IF NOT EXISTS enabled       BOOLEAN NOT NULL DEFAULT true;`);
    await run(client, `ALTER TABLE alert_rules ADD COLUMN IF NOT EXISTS updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW();`);
    await run(client, `CREATE INDEX IF NOT EXISTS alert_rules_org_id_idx ON alert_rules(org_id);`);
    // BUG-W2-ALT-002: event-based rule types (monitor_down, monitor_up) must store NULL
    // for operator and threshold. Remove NOT NULL constraint on existing DBs.
    await run(client, `ALTER TABLE alert_rules ALTER COLUMN operator  DROP NOT NULL;`);
    await run(client, `ALTER TABLE alert_rules ALTER COLUMN operator  DROP DEFAULT;`);
    await run(client, `ALTER TABLE alert_rules ALTER COLUMN threshold DROP NOT NULL;`);
    await run(client, `ALTER TABLE alert_rules ALTER COLUMN threshold DROP DEFAULT;`);
    // Clear stale sentinel values on existing event-based rules
    await run(client, `UPDATE alert_rules SET operator=NULL, threshold=NULL WHERE type IN ('monitor_down','monitor_up') AND (operator='eq' OR threshold=1);`);

    // ── team_members — coerce UUID→TEXT if table was created via Supabase UI ──
    // Supabase Dashboard creates id/org_id as UUID; migrations expect TEXT.
    // ADD COLUMN IF NOT EXISTS silently skips existing columns regardless of type,
    // so we must ALTER COLUMN TYPE explicitly when the types differ.
    // This block is idempotent: the DO $$ guard checks data_type before acting.
    await run(client, `
      DO $$ BEGIN
        IF (
          SELECT data_type FROM information_schema.columns
          WHERE table_schema='public' AND table_name='team_members' AND column_name='id'
        ) = 'uuid' THEN
          -- Drop FK from org_id → organizations.id (UUID only; TEXT has no FK)
          ALTER TABLE team_members DROP CONSTRAINT IF EXISTS team_members_org_id_fkey;
          -- Coerce PRIMARY KEY id: UUID → TEXT (UUID strings are valid TEXT)
          ALTER TABLE team_members ALTER COLUMN id      TYPE TEXT USING id::text;
          -- Coerce org_id: UUID → TEXT so email-based org_ids are accepted
          ALTER TABLE team_members ALTER COLUMN org_id  TYPE TEXT USING COALESCE(org_id::text, 'default');
        END IF;
      END $$;
    `);

    // ── team_members — add org_id + full invite tracking columns ────────────
    // ADD COLUMN IF NOT EXISTS adds name when column is absent (production).
    // ALTER COLUMN SET DEFAULT handles tables where name existed WITHOUT a default
    // (e.g. created before this migration added DEFAULT '') — fixes local dev 23502.
    await run(client, `ALTER TABLE team_members ADD COLUMN IF NOT EXISTS name                    TEXT        NOT NULL DEFAULT '';`);
    await run(client, `ALTER TABLE team_members ALTER COLUMN name SET DEFAULT '';`);
    await run(client, `ALTER TABLE team_members ADD COLUMN IF NOT EXISTS org_id                  TEXT        NOT NULL DEFAULT 'default';`);
    await run(client, `ALTER TABLE team_members ADD COLUMN IF NOT EXISTS status                  TEXT        NOT NULL DEFAULT 'pending';`);
    await run(client, `ALTER TABLE team_members ADD COLUMN IF NOT EXISTS invited_at              TIMESTAMPTZ NOT NULL DEFAULT NOW();`);
    await run(client, `ALTER TABLE team_members ADD COLUMN IF NOT EXISTS invited_by              TEXT        NOT NULL DEFAULT '';`);
    await run(client, `ALTER TABLE team_members ADD COLUMN IF NOT EXISTS invitation_token_hash   TEXT;`);
    await run(client, `ALTER TABLE team_members ADD COLUMN IF NOT EXISTS expires_at              TIMESTAMPTZ;`);
    await run(client, `ALTER TABLE team_members ADD COLUMN IF NOT EXISTS accepted_at             TIMESTAMPTZ;`);
    await run(client, `ALTER TABLE team_members ADD COLUMN IF NOT EXISTS email_status            TEXT        NOT NULL DEFAULT 'pending';`);
    await run(client, `ALTER TABLE team_members ADD COLUMN IF NOT EXISTS resend_message_id       TEXT;`);
    await run(client, `ALTER TABLE team_members ADD COLUMN IF NOT EXISTS email_error             TEXT;`);
    await run(client, `ALTER TABLE team_members ADD COLUMN IF NOT EXISTS updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW();`);
    // Update status default to 'pending' for future rows (existing rows unchanged)
    await run(client, `ALTER TABLE team_members ALTER COLUMN status SET DEFAULT 'pending';`);
    // Drop the global UNIQUE(email) constraint and replace with per-org functional index
    await run(client, `
      DO $$ BEGIN
        IF EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conname = 'team_members_email_key'
            AND conrelid = 'team_members'::regclass
        ) THEN
          ALTER TABLE team_members DROP CONSTRAINT team_members_email_key;
        END IF;
      END $$;
    `);
    await run(client, `
      DO $$ BEGIN
        IF EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conname = 'team_members_org_email_key'
        ) THEN
          ALTER TABLE team_members DROP CONSTRAINT team_members_org_email_key;
        END IF;
      END $$;
    `);
    // ── Switch to partial unique index (pending rows only) ───────────────────
    // Drop the old full unique index (may not exist or may have failed due to
    // pre-existing duplicates).  Then de-dup any existing pending rows, keeping
    // the most-recent by invited_at so the new partial index can be created
    // cleanly.  Same email in different orgs, or same email once accepted/expired,
    // is allowed — only one *pending* row per (org_id, lower(email)) is blocked.
    await run(client, `DROP INDEX IF EXISTS team_members_org_lower_email_idx;`);
    await run(client, `
      DELETE FROM team_members
      WHERE status = 'pending'
        AND ctid NOT IN (
          SELECT DISTINCT ON (org_id, lower(email)) ctid
          FROM   team_members
          WHERE  status = 'pending'
          ORDER  BY org_id, lower(email), invited_at DESC NULLS LAST, ctid DESC
        );
    `);
    await run(client, `
      CREATE UNIQUE INDEX IF NOT EXISTS team_members_org_lower_email_idx
      ON team_members (org_id, lower(email))
      WHERE status = 'pending';
    `);
    await run(client, `CREATE INDEX IF NOT EXISTS team_members_org_idx ON team_members(org_id, email);`);

    // ── Broader uniqueness: one live row per (org_id, email) across active+pending+suspended ──
    // Sanitize duplicate live rows (keep highest-priority status first: active > suspended > pending)
    await run(client, `
      DELETE FROM team_members
      WHERE status IN ('active','pending','suspended')
        AND ctid NOT IN (
          SELECT DISTINCT ON (org_id, lower(trim(email))) ctid
          FROM   team_members
          WHERE  status IN ('active','pending','suspended')
          ORDER  BY org_id,
                    lower(trim(email)),
                    CASE status WHEN 'active' THEN 0 WHEN 'suspended' THEN 1 ELSE 2 END ASC,
                    COALESCE(updated_at, created_at) DESC NULLS LAST,
                    ctid DESC
        );
    `);
    await run(client, `DROP INDEX IF EXISTS team_members_unique_live_email_idx;`);
    await run(client, `
      CREATE UNIQUE INDEX IF NOT EXISTS team_members_unique_live_email_idx
      ON team_members (org_id, lower(trim(email)))
      WHERE status IN ('active','pending','suspended');
    `);

    // ── team_members — organization_members constraints (T06) ────────────────
    // 1. Sanitize invalid roles FIRST (must run before constraint is added/validated)
    //    Uses canonical mapping; anything unrecognised keeps its value so the
    //    final invalid-roles check below catches it explicitly.
    await run(client, `
      UPDATE team_members
      SET role = CASE
        WHEN role IN ('administrator', 'manager')          THEN 'admin'
        WHEN role IN ('user', 'editor', 'collaborator')    THEN 'member'
        WHEN role IN ('read_only', 'readonly', 'client')   THEN 'viewer'
        WHEN role IS NULL OR trim(role) = ''               THEN 'member'
        ELSE role
      END
      WHERE role IS NULL
         OR role NOT IN ('owner','admin','member','viewer');
    `);
    // 2. Drop and re-add constraint to ensure it matches the current allowed set.
    //    Two-step approach: DROP IF EXISTS (idempotent) then ADD — safer than
    //    the DO-IF-NOT-EXISTS pattern when the constraint definition might drift.
    await run(client, `ALTER TABLE team_members DROP CONSTRAINT IF EXISTS team_members_role_check;`);
    await run(client, `
      ALTER TABLE team_members
        ADD CONSTRAINT team_members_role_check
        CHECK (role IN ('owner','admin','member','viewer'));
    `);
    // 3. Verify no invalid roles remain (non-fatal warn if any slipped through)
    {
      const inv = await client.query(
        `SELECT COUNT(*) AS n FROM team_members WHERE role IS NULL OR role NOT IN ('owner','admin','member','viewer')`
      );
      const n = Number(inv.rows[0]?.n ?? 0);
      if (n > 0) {
        logger.warn({ invalidRoles: n }, "[init-data-tables] team_members: invalid roles remain after sanitize — investigate");
      } else {
        logger.info("[init-data-tables] team_members role constraint: all rows valid ✓");
      }
    }
    // 4. Soft FK index on org_id for JOIN performance (TEXT org_id ≠ UUID, no hard FK)
    await run(client, `CREATE INDEX IF NOT EXISTS team_members_org_fk_idx ON team_members(org_id);`);

    // ── org_settings — columns that may be missing in older DBs ─────────────
    await run(client, `ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS last_name           TEXT;`);
    await run(client, `ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS org_name            TEXT;`);
    await run(client, `ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS website             TEXT;`);
    await run(client, `ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS stripe_customer_id       TEXT;`);
    await run(client, `ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS stripe_subscription_id  TEXT;`);
    // P0-2 normalisation: impossible states where status='active' but no stripe_subscription_id.
    // Root cause: old DEFAULT 'active' created ghost-active rows for every new org.
    // This UPDATE is idempotent — only touches rows that are genuinely invalid.
    // Runs AFTER stripe_subscription_id column is guaranteed to exist.
    await run(client, `
      UPDATE org_settings
      SET    subscription_status =
               CASE
                 WHEN trial_ends_at IS NOT NULL
                      AND trial_ends_at > NOW()                            THEN 'trialing'
                 WHEN stripe_customer_id IS NOT NULL
                      AND stripe_customer_id <> ''                         THEN 'incomplete'
                 ELSE                                                            'none'
               END,
             updated_at = NOW()
      WHERE  subscription_status = 'active'
        AND  (stripe_subscription_id IS NULL OR stripe_subscription_id = '')
        AND  org_id NOT LIKE 'test\_%';
    `);
    await run(client, `ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS addons              JSONB NOT NULL DEFAULT '{}';`);
    await run(client, `ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS usage               JSONB NOT NULL DEFAULT '{}';`);
    // Locale / timezone columns
    await run(client, `ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS timezone    TEXT;`);
    await run(client, `ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS language    TEXT;`);
    await run(client, `ALTER TABLE org_settings ALTER COLUMN language SET DEFAULT 'en';`);
    await run(client, `ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS currency    TEXT;`);
    await run(client, `ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS date_format TEXT;`);
    await run(client, `ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS time_format TEXT;`);
    await run(client, `ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS pending_plan      TEXT;`);
    await run(client, `ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS pending_plan_date TEXT;`);
    // Location extended
    await run(client, `ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS region      TEXT;`);
    await run(client, `ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS phone       TEXT;`);
    await run(client, `ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS vat         TEXT;`);
    await run(client, `ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS postal_code TEXT;`);

    // ── org_checklist — server-side checklist persistence (replaces localStorage) ─
    await run(client, `
      CREATE TABLE IF NOT EXISTS org_checklist (
        org_id     TEXT        PRIMARY KEY,
        items      JSONB       NOT NULL DEFAULT '[]',
        extra      JSONB       NOT NULL DEFAULT '{}',
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    // ── growth_objectives ────────────────────────────────────────────────────
    await run(client, `
      CREATE TABLE IF NOT EXISTS growth_objectives (
        id          TEXT        PRIMARY KEY,
        org_id      TEXT        NOT NULL,
        label       TEXT        NOT NULL,
        target      NUMERIC     NOT NULL DEFAULT 0,
        unit        TEXT        NOT NULL DEFAULT '',
        deadline    TEXT        NOT NULL DEFAULT '',
        next_action TEXT        NOT NULL DEFAULT '',
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await run(client, `CREATE INDEX IF NOT EXISTS growth_objectives_org_idx ON growth_objectives(org_id);`);

    // ── seo_forecasts (with tenant isolation via org_id) ────────────────────
    await run(client, `
      CREATE TABLE IF NOT EXISTS seo_forecasts (
        id                    TEXT        PRIMARY KEY,
        org_id                TEXT        NOT NULL DEFAULT 'default',
        site_url              TEXT        NOT NULL,
        forecast_date         DATE        NOT NULL,
        predicted_traffic     INT         NOT NULL DEFAULT 0,
        predicted_conversions INT         NOT NULL DEFAULT 0,
        predicted_revenue     NUMERIC     NOT NULL DEFAULT 0,
        confidence            INT         NOT NULL DEFAULT 75,
        scenario              TEXT        NOT NULL DEFAULT 'realistic',
        source                TEXT        NOT NULL DEFAULT 'legacy',
        generated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (org_id, site_url, forecast_date, scenario)
      );
    `);
    // Additive migration: add org_id to existing rows that were inserted without it
    await run(client, `ALTER TABLE seo_forecasts ADD COLUMN IF NOT EXISTS org_id TEXT NOT NULL DEFAULT 'default';`);
    // Forecasts created before provenance existed are intentionally treated as
    // legacy data and are never shown as real predictions.
    await run(client, `ALTER TABLE seo_forecasts ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'legacy';`);
    await run(client, `CREATE INDEX IF NOT EXISTS seo_forecasts_org_site_idx ON seo_forecasts(org_id, site_url);`);
    // Drop old unique constraint that lacks org_id (idempotent — no-op if already gone)
    await run(client, `
      DO $$ BEGIN
        IF EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conname = 'seo_forecasts_site_url_forecast_date_scenario_key'
            AND conrelid = 'seo_forecasts'::regclass
        ) THEN
          ALTER TABLE seo_forecasts DROP CONSTRAINT seo_forecasts_site_url_forecast_date_scenario_key;
        END IF;
      END $$;
    `);

    // ── Schema verification: log Present/Expected/Missing + auto-repair ─────────
    await verifyTeamMembersSchema(client);

    // ── organizations table (Wave 3 Lot A) ───────────────────────────────────
    // Provides a first-class organization record for every org.
    // Backfilled from org_settings so existing orgs are not orphaned.
    // organizations.id is UUID — the canonical authoritative type.
    // The UUID→TEXT downgrade blocks that previously lived here have been removed;
    // they were the root cause of SQLSTATE 42804/0A000 boot errors.
    // A one-time migration (fix-org-uuid-relations-v1, further below) handles
    // any legacy TEXT ids on existing databases.
    await run(client, `
      CREATE TABLE IF NOT EXISTS organizations (
        id               UUID        NOT NULL PRIMARY KEY DEFAULT gen_random_uuid(),
        name             TEXT        NOT NULL DEFAULT '',
        slug             TEXT        NOT NULL DEFAULT '',
        owner_user_id    TEXT        NOT NULL DEFAULT '',
        status           TEXT        NOT NULL DEFAULT 'active',
        plan             TEXT        NOT NULL DEFAULT 'standard',
        stripe_customer_id      TEXT,
        stripe_subscription_id  TEXT,
        subscription_status     TEXT,
        trial_ends_at            TIMESTAMPTZ,
        trial_started_at         TIMESTAMPTZ,
        trial_consumed_at        TIMESTAMPTZ,
        created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    // Backfill: insert one row per org_settings entry (idempotent via ON CONFLICT DO NOTHING).
    // Only runs when organizations.id is TEXT — on UUID databases (new installs or post-migration)
    // org_settings.org_id may contain email addresses which cannot be cast to UUID,
    // so this backfill is intentionally skipped; orgs are created via the signup flow instead.
    await run(client, `
      DO $$ DECLARE org_id_type TEXT;
      BEGIN
        SELECT data_type INTO org_id_type
        FROM information_schema.columns
        WHERE table_schema='public' AND table_name='organizations' AND column_name='id';

        IF org_id_type = 'text' THEN
          INSERT INTO organizations (id, name, slug, owner_user_id, status, plan,
                                      stripe_customer_id, stripe_subscription_id, created_at, updated_at)
          SELECT
            org_id                                AS id,
            COALESCE(NULLIF(org_name, ''), org_id) AS name,
            LOWER(REGEXP_REPLACE(COALESCE(NULLIF(org_name,''), org_id), '[^a-z0-9]+', '-', 'gi')) AS slug,
            org_id                                AS owner_user_id,
            CASE WHEN subscription_status IN ('active','trialing') THEN 'active'
                 WHEN subscription_status = 'canceled' THEN 'inactive'
                 ELSE 'active' END                AS status,
            COALESCE(NULLIF(plan,''), 'standard') AS plan,
            NULLIF(stripe_customer_id,'')         AS stripe_customer_id,
            NULL                                  AS stripe_subscription_id,
            COALESCE(created_at, NOW())           AS created_at,
            NOW()                                 AS updated_at
          FROM org_settings
          ON CONFLICT (id) DO NOTHING;
        END IF;
      END $$;
    `);
    // Additive columns on existing organizations table (safe re-runs)
    await run(client, `ALTER TABLE organizations ADD COLUMN IF NOT EXISTS name TEXT NOT NULL DEFAULT '';`);
    // Filigrane d'ordonnancement des evenements d'abonnement Stripe : empeche
    // un evenement ancien relivre d'ecraser un etat de facturation plus recent.
    await run(client, `ALTER TABLE organizations ADD COLUMN IF NOT EXISTS last_subscription_event_at TIMESTAMPTZ;`);
    await run(client, `ALTER TABLE organizations ADD COLUMN IF NOT EXISTS slug TEXT NOT NULL DEFAULT '';`);
    await run(client, `ALTER TABLE organizations ADD COLUMN IF NOT EXISTS owner_user_id TEXT NOT NULL DEFAULT '';`);
    await run(client, `ALTER TABLE organizations ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active';`);
    await run(client, `ALTER TABLE organizations ADD COLUMN IF NOT EXISTS plan TEXT NOT NULL DEFAULT 'standard';`);
    await run(client, `ALTER TABLE organizations ADD COLUMN IF NOT EXISTS stripe_customer_id TEXT;`);
    await run(client, `ALTER TABLE organizations ADD COLUMN IF NOT EXISTS stripe_subscription_id TEXT;`);
    await run(client, `ALTER TABLE organizations ADD COLUMN IF NOT EXISTS subscription_status TEXT;`);
    // Fin de la periode de facturation deja payee : un abonnement annule ou
    // suspendu garde l'acces aux fonctionnalites payantes jusqu'a cette date
    // (politique produit appliquee par middlewares/requirePaidAccess.ts).
    await run(client, `ALTER TABLE organizations ADD COLUMN IF NOT EXISTS current_period_end TIMESTAMPTZ;`);
    // Annulation programmee en fin de periode. Stripe la porte sur
    // l'abonnement (cancel_at_period_end + cancel_at) ; FlowPoint ne la
    // persistait pas, donc ne pouvait ni l'afficher ni distinguer « actif qui
    // se renouvelle » de « actif qui s'arrete le <date> ».
    await run(client, `ALTER TABLE organizations ADD COLUMN IF NOT EXISTS cancel_at_period_end BOOLEAN NOT NULL DEFAULT false;`);
    await run(client, `ALTER TABLE organizations ADD COLUMN IF NOT EXISTS cancel_at TIMESTAMPTZ;`);
    // Debut de l'episode past_due (grace PAST_DUE_GRACE_DAYS — lib/subscription-state.ts
    // resolveAccessMode). Pose une fois par le webhook invoice.payment_failed
    // (COALESCE dans persistOrgData), remise a NULL au retour active/trialing.
    // NOTE DEPLOIEMENT : ce demarrage ajoute la colonne au premier deploiement.
    await run(client, `ALTER TABLE organizations ADD COLUMN IF NOT EXISTS past_due_since TIMESTAMPTZ;`);
    // Organisations DEJA past_due avant la regle : leur grace part de CE premier
    // demarrage (jamais un basculement brutal en lecture seule). Ne touche que
    // les lignes sans horodatage ; idempotent (une fois posee, la valeur reste).
    await run(client, `UPDATE organizations SET past_due_since = NOW() WHERE subscription_status = 'past_due' AND past_due_since IS NULL;`);
    // Colonnes lues par loadOrgData() mais creees jusqu'ici uniquement par
    // migrations/*.sql — qui ne s'executent pas en production. Sur une base
    // posee par initDataTables seul, le SELECT de loadOrgData echouait, donc
    // tout etat de facturation etait illisible (503 en production).
    await run(client, `ALTER TABLE organizations ADD COLUMN IF NOT EXISTS addons JSONB;`);
    await run(client, `ALTER TABLE organizations ADD COLUMN IF NOT EXISTS pending_plan TEXT;`);
    await run(client, `ALTER TABLE organizations ADD COLUMN IF NOT EXISTS pending_plan_date TIMESTAMPTZ;`);
    await run(client, `ALTER TABLE organizations ADD COLUMN IF NOT EXISTS owner_first_name TEXT;`);
    await run(client, `ALTER TABLE organizations ADD COLUMN IF NOT EXISTS owner_last_name TEXT;`);
    await run(client, `ALTER TABLE organizations ADD COLUMN IF NOT EXISTS website TEXT;`);
    await run(client, `ALTER TABLE organizations ADD COLUMN IF NOT EXISTS trial_ends_at TIMESTAMPTZ;`);
    await run(client, `ALTER TABLE organizations ADD COLUMN IF NOT EXISTS trial_started_at TIMESTAMPTZ;`);
    await run(client, `ALTER TABLE organizations ADD COLUMN IF NOT EXISTS trial_consumed_at TIMESTAMPTZ;`);
    await run(client, `
      UPDATE organizations o SET
        subscription_status = COALESCE(o.subscription_status, os.subscription_status),
        trial_ends_at = COALESCE(o.trial_ends_at, os.trial_ends_at),
        trial_started_at = COALESCE(o.trial_started_at, os.trial_started_at),
        trial_consumed_at = COALESCE(o.trial_consumed_at, os.trial_consumed_at)
       FROM org_settings os
      WHERE os.org_id = o.id::text`);
    await run(client, `ALTER TABLE organizations ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();`);
    await run(client, `ALTER TABLE organizations ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();`);
    // Internal QA flag — grants premium access to the single hardcoded QA org without Stripe.
    // Only billing-context.ts reads this flag, and only for the fixed QA_ORG_UUID.
    // NEVER use this flag to bypass billing for any other org.
    await run(client, `ALTER TABLE organizations ADD COLUMN IF NOT EXISTS is_internal_qa BOOLEAN NOT NULL DEFAULT false;`);
    await run(client, `ALTER TABLE organizations ADD COLUMN IF NOT EXISTS owner_email TEXT NOT NULL DEFAULT '';`);
    await run(client, `CREATE INDEX IF NOT EXISTS organizations_owner_idx ON organizations(owner_user_id);`);
    await run(client, `CREATE INDEX IF NOT EXISTS organizations_slug_idx  ON organizations(slug);`);

    // ── user_prefs — per-organization preferences and onboarding state ───────
    // This table is the canonical store for /api/me/prefs and
    // settings.onboardingCompletedAt.  migrations/*.sql are not executed on
    // every deployment, so keep the reset/self-heal path authoritative here.
    await run(client, `
      CREATE TABLE IF NOT EXISTS user_prefs (
        org_id     TEXT PRIMARY KEY DEFAULT 'default',
        streak     INTEGER NOT NULL DEFAULT 0,
        pinned     JSONB NOT NULL DEFAULT '{}',
        checklist  JSONB,
        settings   JSONB NOT NULL DEFAULT '{}',
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await run(client, `ALTER TABLE user_prefs ADD COLUMN IF NOT EXISTS streak INTEGER NOT NULL DEFAULT 0`);
    await run(client, `ALTER TABLE user_prefs ADD COLUMN IF NOT EXISTS pinned JSONB NOT NULL DEFAULT '{}'`);
    await run(client, `ALTER TABLE user_prefs ADD COLUMN IF NOT EXISTS checklist JSONB`);
    await run(client, `ALTER TABLE user_prefs ADD COLUMN IF NOT EXISTS settings JSONB NOT NULL DEFAULT '{}'`);
    await run(client, `ALTER TABLE user_prefs ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`);
    await run(client, `CREATE INDEX IF NOT EXISTS user_prefs_org_idx ON user_prefs(org_id)`);

    // ── connectors ────────────────────────────────────────────────────────────
    // Table requise par runCanonicalSystemSeeds() et lue par routes/connectors.ts,
    // mais creee jusqu'ici uniquement par migrations/002 et 005 — qui ne
    // s'executent pas en production et se contredisent (002 : type/name/enabled ;
    // 005 : provider/status/connected/tokens). Sur une base vierge, migrate.mjs
    // sortait en 1 a l'etape des seeds : `relation "connectors" does not exist`.
    // La forme retenue est celle que le code utilise aujourd'hui (005 + org_id) ;
    // les ADD COLUMN completent une base creee avec la forme 002, sans rien
    // supprimer ni renommer.
    await run(client, `
      CREATE TABLE IF NOT EXISTS connectors (
        id             TEXT        PRIMARY KEY,
        org_id         TEXT,
        provider       TEXT,
        status         TEXT        NOT NULL DEFAULT 'disconnected',
        connected      BOOLEAN     NOT NULL DEFAULT false,
        access_token   TEXT,
        refresh_token  TEXT,
        webhook_secret TEXT,
        config         TEXT                 DEFAULT '{}',
        last_sync      TEXT,
        sync_status    TEXT                 DEFAULT 'idle',
        created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    for (const col of [
      "org_id TEXT", "provider TEXT", "status TEXT NOT NULL DEFAULT 'disconnected'",
      "connected BOOLEAN NOT NULL DEFAULT false", "access_token TEXT", "refresh_token TEXT",
      "webhook_secret TEXT", "last_sync TEXT", "sync_status TEXT DEFAULT 'idle'",
    ]) {
      await run(client, `ALTER TABLE connectors ADD COLUMN IF NOT EXISTS ${col}`);
    }
    await run(client, `CREATE INDEX IF NOT EXISTS connectors_provider_idx ON connectors(provider)`);
    await run(client, `ALTER TABLE user_prefs ENABLE ROW LEVEL SECURITY`);
    await run(client, `ALTER TABLE user_prefs NO FORCE ROW LEVEL SECURITY`);
    for (const op of ["select", "insert", "update", "delete"]) {
      await run(client, `DROP POLICY IF EXISTS "tenant_${op}" ON user_prefs`);
    }
    await run(client, `CREATE POLICY "tenant_select" ON user_prefs FOR SELECT USING (COALESCE(org_id::text, 'default') = current_setting('app.current_org_id', true))`);
    await run(client, `CREATE POLICY "tenant_insert" ON user_prefs FOR INSERT WITH CHECK (COALESCE(org_id::text, 'default') = current_setting('app.current_org_id', true))`);
    await run(client, `CREATE POLICY "tenant_update" ON user_prefs FOR UPDATE USING (COALESCE(org_id::text, 'default') = current_setting('app.current_org_id', true))`);
    await run(client, `CREATE POLICY "tenant_delete" ON user_prefs FOR DELETE USING (COALESCE(org_id::text, 'default') = current_setting('app.current_org_id', true))`);

    // ── org_addons — durable add-on entitlements ─────────────────────────────
    // Billing context and plan gates read this table on every dashboard load.
    // Keep it self-healing because the raw migration that originally created it
    // is not replayed automatically after a development reset.
    await run(client, `
      CREATE TABLE IF NOT EXISTS org_addons (
        id           TEXT PRIMARY KEY,
        org_id       TEXT NOT NULL DEFAULT 'default',
        addon_key    TEXT NOT NULL,
        active       BOOLEAN NOT NULL DEFAULT false,
        quantity     INTEGER NOT NULL DEFAULT 1,
        activated_at TIMESTAMPTZ,
        metadata     JSONB NOT NULL DEFAULT '{}',
        updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await run(client, `ALTER TABLE org_addons ADD COLUMN IF NOT EXISTS org_id TEXT NOT NULL DEFAULT 'default'`);
    await run(client, `ALTER TABLE org_addons ADD COLUMN IF NOT EXISTS addon_key TEXT NOT NULL DEFAULT ''`);
    await run(client, `ALTER TABLE org_addons ADD COLUMN IF NOT EXISTS active BOOLEAN NOT NULL DEFAULT false`);
    await run(client, `ALTER TABLE org_addons ADD COLUMN IF NOT EXISTS activated_at TIMESTAMPTZ`);
    await run(client, `ALTER TABLE org_addons ADD COLUMN IF NOT EXISTS quantity INTEGER NOT NULL DEFAULT 1`);
    await run(client, `ALTER TABLE org_addons ADD COLUMN IF NOT EXISTS metadata JSONB NOT NULL DEFAULT '{}'::jsonb`);
    await run(client, `ALTER TABLE org_addons ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`);
    await run(client, `ALTER TABLE org_addons ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`);
    await run(client, `CREATE INDEX IF NOT EXISTS org_addons_org_idx ON org_addons(org_id)`);
    await run(client, `CREATE INDEX IF NOT EXISTS org_addons_key_idx ON org_addons(org_id, addon_key)`);
    await run(client, `ALTER TABLE org_addons ENABLE ROW LEVEL SECURITY`);
    await run(client, `ALTER TABLE org_addons NO FORCE ROW LEVEL SECURITY`);
    for (const op of ["select", "insert", "update", "delete"]) {
      await run(client, `DROP POLICY IF EXISTS "tenant_${op}" ON org_addons`);
    }
    await run(client, `CREATE POLICY "tenant_select" ON org_addons FOR SELECT USING (COALESCE(org_id::text, 'default') = current_setting('app.current_org_id', true))`);
    await run(client, `CREATE POLICY "tenant_insert" ON org_addons FOR INSERT WITH CHECK (COALESCE(org_id::text, 'default') = current_setting('app.current_org_id', true))`);
    await run(client, `CREATE POLICY "tenant_update" ON org_addons FOR UPDATE USING (COALESCE(org_id::text, 'default') = current_setting('app.current_org_id', true))`);
    await run(client, `CREATE POLICY "tenant_delete" ON org_addons FOR DELETE USING (COALESCE(org_id::text, 'default') = current_setting('app.current_org_id', true))`);

    // ── team_invitations — dedicated invitation table (Wave 3 Lot B) ─────────
    // Invitations are decoupled from team_members: pending/accepted/expired/revoked.
    // When an invitation is accepted, a team_members row with status='active' is created.
    // Token is stored as SHA-256 hash only (raw token delivered by email, never stored).
    await run(client, `
      CREATE TABLE IF NOT EXISTS team_invitations (
        id                 TEXT        NOT NULL PRIMARY KEY,
        org_id             TEXT        NOT NULL DEFAULT 'default',
        email              TEXT        NOT NULL DEFAULT '',
        role               TEXT        NOT NULL DEFAULT 'viewer',
        token_hash         TEXT        NOT NULL DEFAULT '',
        status             TEXT        NOT NULL DEFAULT 'pending',
        invited_by_user_id TEXT,
        expires_at         TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '7 days'),
        accepted_at        TIMESTAMPTZ,
        revoked_at         TIMESTAMPTZ,
        resend_count       INTEGER     NOT NULL DEFAULT 0,
        last_resent_at     TIMESTAMPTZ,
        created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await run(client, `ALTER TABLE team_invitations ADD COLUMN IF NOT EXISTS id                 TEXT NOT NULL DEFAULT '';`);
    await run(client, `ALTER TABLE team_invitations ADD COLUMN IF NOT EXISTS org_id             TEXT NOT NULL DEFAULT 'default';`);
    await run(client, `ALTER TABLE team_invitations ADD COLUMN IF NOT EXISTS email              TEXT NOT NULL DEFAULT '';`);
    await run(client, `ALTER TABLE team_invitations ADD COLUMN IF NOT EXISTS role               TEXT NOT NULL DEFAULT 'viewer';`);
    await run(client, `ALTER TABLE team_invitations ADD COLUMN IF NOT EXISTS token_hash         TEXT NOT NULL DEFAULT '';`);
    await run(client, `ALTER TABLE team_invitations ADD COLUMN IF NOT EXISTS status             TEXT NOT NULL DEFAULT 'pending';`);
    await run(client, `ALTER TABLE team_invitations ADD COLUMN IF NOT EXISTS invited_by_user_id TEXT;`);
    await run(client, `ALTER TABLE team_invitations ADD COLUMN IF NOT EXISTS expires_at         TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '7 days');`);
    await run(client, `ALTER TABLE team_invitations ADD COLUMN IF NOT EXISTS accepted_at        TIMESTAMPTZ;`);
    await run(client, `ALTER TABLE team_invitations ADD COLUMN IF NOT EXISTS revoked_at         TIMESTAMPTZ;`);
    await run(client, `ALTER TABLE team_invitations ADD COLUMN IF NOT EXISTS resend_count       INTEGER NOT NULL DEFAULT 0;`);
    await run(client, `ALTER TABLE team_invitations ADD COLUMN IF NOT EXISTS last_resent_at     TIMESTAMPTZ;`);
    await run(client, `ALTER TABLE team_invitations ADD COLUMN IF NOT EXISTS created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW();`);
    await run(client, `ALTER TABLE team_invitations ADD COLUMN IF NOT EXISTS updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW();`);
    // Indexes
    await run(client, `CREATE INDEX IF NOT EXISTS team_invitations_org_idx      ON team_invitations(org_id);`);
    await run(client, `CREATE INDEX IF NOT EXISTS team_invitations_token_idx    ON team_invitations(token_hash);`);
    await run(client, `CREATE INDEX IF NOT EXISTS team_invitations_email_idx    ON team_invitations(org_id, lower(email));`);
    await run(client, `CREATE INDEX IF NOT EXISTS team_invitations_status_idx   ON team_invitations(org_id, status);`);
    // One pending invitation per (org_id, email) — prevent duplicate pending invites
    await run(client, `
      CREATE UNIQUE INDEX IF NOT EXISTS team_invitations_pending_email_idx
      ON team_invitations (org_id, lower(email))
      WHERE status = 'pending';
    `);
    // Token hash uniqueness (globally unique per invitation)
    await run(client, `
      CREATE UNIQUE INDEX IF NOT EXISTS team_invitations_token_hash_unique_idx
      ON team_invitations (token_hash)
      WHERE status = 'pending';
    `);

    // ── team_members — new columns for active member tracking (Wave 3 Lot B) ──
    await run(client, `ALTER TABLE team_members ADD COLUMN IF NOT EXISTS user_id            TEXT;`);
    await run(client, `ALTER TABLE team_members ADD COLUMN IF NOT EXISTS first_name         TEXT;`);
    await run(client, `ALTER TABLE team_members ADD COLUMN IF NOT EXISTS last_name          TEXT;`);
    await run(client, `ALTER TABLE team_members ADD COLUMN IF NOT EXISTS invited_by_user_id TEXT;`);
    await run(client, `ALTER TABLE team_members ADD COLUMN IF NOT EXISTS joined_at          TIMESTAMPTZ;`);
    await run(client, `ALTER TABLE team_members ADD COLUMN IF NOT EXISTS resend_count       INTEGER NOT NULL DEFAULT 0;`);

    // ── team_members status constraint ───────────────────────────────────────
    // Sanitize first, then enforce.
    await run(client, `
      UPDATE team_members
      SET status = 'active'
      WHERE status IS NULL OR status NOT IN ('active','pending','removed','suspended');
    `);
    await run(client, `ALTER TABLE team_members DROP CONSTRAINT IF EXISTS team_members_status_check;`);
    await run(client, `
      ALTER TABLE team_members
        ADD CONSTRAINT team_members_status_check
        CHECK (status IN ('active','pending','removed','suspended'));
    `);

    // ── team_invitations role constraint ─────────────────────────────────────
    // Owners cannot be invited (invite always creates admin/member/viewer).
    await run(client, `
      UPDATE team_invitations
      SET role = 'viewer'
      WHERE role IS NULL OR role NOT IN ('admin','member','viewer');
    `);
    await run(client, `ALTER TABLE team_invitations DROP CONSTRAINT IF EXISTS team_invitations_role_check;`);
    await run(client, `
      ALTER TABLE team_invitations
        ADD CONSTRAINT team_invitations_role_check
        CHECK (role IN ('admin','member','viewer'));
    `);

    // ── team_invitations status constraint ───────────────────────────────────
    await run(client, `
      UPDATE team_invitations
      SET status = 'pending'
      WHERE status IS NULL OR status NOT IN ('pending','accepted','revoked','expired');
    `);
    await run(client, `ALTER TABLE team_invitations DROP CONSTRAINT IF EXISTS team_invitations_status_check;`);
    await run(client, `
      ALTER TABLE team_invitations
        ADD CONSTRAINT team_invitations_status_check
        CHECK (status IN ('pending','accepted','revoked','expired'));
    `);

    // ── Behavioral tables — create current schema and upgrade legacy tables ──
    // The API uses these tables directly. Historical SQL migration 002 creates
    // an older site_id/url/data shape, while clean environments may have none.
    // Keep this bootstrap additive so both shapes converge without dropping data.
    await run(client, `
      CREATE TABLE IF NOT EXISTS behavior_events (
        id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL DEFAULT 'default',
        session_id TEXT NOT NULL DEFAULT '',
        site_url TEXT NOT NULL DEFAULT '',
        page TEXT NOT NULL DEFAULT '/',
        event_type TEXT NOT NULL DEFAULT '',
        element TEXT,
        x_pos INTEGER,
        y_pos INTEGER,
        scroll_depth INTEGER,
        time_on_page INTEGER,
        metadata JSONB,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await run(client, `
      ALTER TABLE behavior_events
        ADD COLUMN IF NOT EXISTS org_id TEXT NOT NULL DEFAULT 'default',
        ADD COLUMN IF NOT EXISTS session_id TEXT NOT NULL DEFAULT '',
        ADD COLUMN IF NOT EXISTS site_url TEXT NOT NULL DEFAULT '',
        ADD COLUMN IF NOT EXISTS page TEXT NOT NULL DEFAULT '/',
        ADD COLUMN IF NOT EXISTS event_type TEXT NOT NULL DEFAULT '',
        ADD COLUMN IF NOT EXISTS element TEXT,
        ADD COLUMN IF NOT EXISTS x_pos INTEGER,
        ADD COLUMN IF NOT EXISTS y_pos INTEGER,
        ADD COLUMN IF NOT EXISTS scroll_depth INTEGER,
        ADD COLUMN IF NOT EXISTS time_on_page INTEGER,
        ADD COLUMN IF NOT EXISTS metadata JSONB,
        ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW()
    `);
    await run(client, `
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='behavior_events' AND column_name='site_id') THEN
          EXECUTE 'UPDATE behavior_events SET site_url=site_id WHERE site_url='''' AND site_id IS NOT NULL';
          EXECUTE 'ALTER TABLE behavior_events ALTER COLUMN site_id SET DEFAULT ''''';
        END IF;
        IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='behavior_events' AND column_name='url') THEN
          EXECUTE 'UPDATE behavior_events SET page=url WHERE (page='''' OR page=''''/'''') AND url IS NOT NULL AND url<>''''';
        END IF;
        IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='behavior_events' AND column_name='data') THEN
          EXECUTE 'UPDATE behavior_events SET metadata=data WHERE metadata IS NULL';
        END IF;
      END $$;
    `);
    await run(client, `CREATE INDEX IF NOT EXISTS behavior_events_org_site_created_idx ON behavior_events(org_id,site_url,created_at DESC)`);

    await run(client, `
      CREATE TABLE IF NOT EXISTS behavior_sessions (
        id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL DEFAULT 'default',
        site_url TEXT NOT NULL,
        user_agent TEXT,
        device_type TEXT DEFAULT 'desktop',
        country TEXT,
        page_views INTEGER NOT NULL DEFAULT 1,
        bounce BOOLEAN NOT NULL DEFAULT true,
        engagement_score INTEGER NOT NULL DEFAULT 0,
        rage_clicks INTEGER NOT NULL DEFAULT 0,
        exit_page TEXT,
        started_at TIMESTAMPTZ,
        ended_at TIMESTAMPTZ
      )
    `);
    await run(client, `
      ALTER TABLE behavior_sessions
        ADD COLUMN IF NOT EXISTS org_id TEXT NOT NULL DEFAULT 'default',
        ADD COLUMN IF NOT EXISTS site_url TEXT NOT NULL DEFAULT '',
        ADD COLUMN IF NOT EXISTS user_agent TEXT,
        ADD COLUMN IF NOT EXISTS device_type TEXT DEFAULT 'desktop',
        ADD COLUMN IF NOT EXISTS country TEXT,
        ADD COLUMN IF NOT EXISTS page_views INTEGER NOT NULL DEFAULT 1,
        ADD COLUMN IF NOT EXISTS bounce BOOLEAN NOT NULL DEFAULT true,
        ADD COLUMN IF NOT EXISTS engagement_score INTEGER NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS rage_clicks INTEGER NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS exit_page TEXT,
        ADD COLUMN IF NOT EXISTS started_at TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS ended_at TIMESTAMPTZ
    `);
    await run(client, `
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='behavior_sessions' AND column_name='site_id') THEN
          EXECUTE 'UPDATE behavior_sessions SET site_url=site_id WHERE site_url='''' AND site_id IS NOT NULL';
          EXECUTE 'ALTER TABLE behavior_sessions ALTER COLUMN site_id SET DEFAULT ''''';
        END IF;
      END $$;
    `);
    await run(client, `CREATE INDEX IF NOT EXISTS behavior_sessions_org_site_idx ON behavior_sessions(org_id,site_url)`);

    await run(client, `
      CREATE TABLE IF NOT EXISTS behavior_insights (
        id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL DEFAULT 'default',
        site_url TEXT NOT NULL,
        insight_type TEXT NOT NULL DEFAULT '',
        severity TEXT NOT NULL DEFAULT 'medium',
        title TEXT NOT NULL DEFAULT '',
        description TEXT NOT NULL DEFAULT '',
        affected_pages JSONB DEFAULT '[]',
        estimated_impact TEXT,
        ai_suggestion TEXT,
        status TEXT NOT NULL DEFAULT 'open',
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await run(client, `
      ALTER TABLE behavior_insights
        ADD COLUMN IF NOT EXISTS org_id TEXT NOT NULL DEFAULT 'default',
        ADD COLUMN IF NOT EXISTS site_url TEXT NOT NULL DEFAULT '',
        ADD COLUMN IF NOT EXISTS insight_type TEXT NOT NULL DEFAULT '',
        ADD COLUMN IF NOT EXISTS severity TEXT NOT NULL DEFAULT 'medium',
        ADD COLUMN IF NOT EXISTS title TEXT NOT NULL DEFAULT '',
        ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT '',
        ADD COLUMN IF NOT EXISTS affected_pages JSONB DEFAULT '[]',
        ADD COLUMN IF NOT EXISTS estimated_impact TEXT,
        ADD COLUMN IF NOT EXISTS ai_suggestion TEXT,
        ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'open',
        ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW()
    `);
    await run(client, `
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='behavior_insights' AND column_name='site_id') THEN
          EXECUTE 'UPDATE behavior_insights SET site_url=site_id WHERE site_url='''' AND site_id IS NOT NULL';
        END IF;
        IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='behavior_insights' AND column_name='type') THEN
          EXECUTE 'UPDATE behavior_insights SET insight_type=type WHERE insight_type='''' AND type IS NOT NULL';
          EXECUTE 'ALTER TABLE behavior_insights ALTER COLUMN type SET DEFAULT ''''';
        END IF;
        IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='behavior_insights' AND column_name='site_id') THEN
          EXECUTE 'ALTER TABLE behavior_insights ALTER COLUMN site_id SET DEFAULT ''''';
        END IF;
      END $$;
    `);
    await run(client, `CREATE INDEX IF NOT EXISTS behavior_insights_org_site_created_idx ON behavior_insights(org_id,site_url,created_at DESC)`);

    await run(client, `
      CREATE TABLE IF NOT EXISTS behavior_site_tokens (
        token_hash TEXT NOT NULL,
        site_url TEXT NOT NULL,
        org_id TEXT NOT NULL DEFAULT 'default',
        created_at TIMESTAMPTZ DEFAULT NOW(),
        last_used_at TIMESTAMPTZ
      )
    `);
    await run(client, `
      ALTER TABLE behavior_site_tokens
        ADD COLUMN IF NOT EXISTS token_hash TEXT,
        ADD COLUMN IF NOT EXISTS site_url TEXT NOT NULL DEFAULT '',
        ADD COLUMN IF NOT EXISTS org_id TEXT NOT NULL DEFAULT 'default',
        ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW(),
        ADD COLUMN IF NOT EXISTS last_used_at TIMESTAMPTZ
    `);
    const tokenColumnRows = await client.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='behavior_site_tokens'`,
    );
    const tokenColumns = new Set(tokenColumnRows.rows.map((row: { column_name: string }) => row.column_name));
    if (tokenColumns.has("token")) {
      const siteParts = ["NULLIF(site_url, '')"];
      if (tokenColumns.has("domain")) siteParts.push("NULLIF(domain, '')");
      if (tokenColumns.has("site_id")) siteParts.push("NULLIF(site_id, '')");
      const activeExpr = tokenColumns.has("active") ? "active" : "true";
      const legacyTokens = await client.query<{ token: string | null; site_url: string | null; active: boolean }>(
        `SELECT token, COALESCE(${siteParts.join(", ")}) AS site_url, ${activeExpr} AS active
           FROM behavior_site_tokens WHERE token_hash IS NULL`,
      );
      for (const row of legacyTokens.rows) {
        if (!row.token || !row.site_url) {
          throw new Error("behavior_site_tokens contains a legacy row without a token or site URL; refusing to discard it");
        }
        const siteUrl = /^[a-z][a-z0-9+.-]*:\/\//i.test(row.site_url) ? row.site_url : `https://${row.site_url}`;
        const hashInput = row.active === false ? `revoked:${row.token}` : row.token;
        const tokenHash = createHash("sha256").update(hashInput).digest("hex");
        await client.query(
          `UPDATE behavior_site_tokens SET token_hash=$1, site_url=$2, token='migrated:' || $1
            WHERE token_hash IS NULL AND token=$3`,
          [tokenHash, siteUrl, row.token],
        );
      }
    }
    const unresolvedTokens = await client.query<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM behavior_site_tokens WHERE token_hash IS NULL OR site_url=''`,
    );
    if ((unresolvedTokens.rows[0]?.n ?? 0) > 0) {
      throw new Error("behavior_site_tokens has rows that cannot be upgraded safely");
    }
    await run(client, `ALTER TABLE behavior_site_tokens ALTER COLUMN token_hash SET NOT NULL`);
    await run(client, `ALTER TABLE behavior_site_tokens ALTER COLUMN site_url SET NOT NULL`);
    await run(client, `
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='behavior_site_tokens' AND column_name='site_id') THEN
          EXECUTE 'ALTER TABLE behavior_site_tokens ALTER COLUMN site_id SET DEFAULT gen_random_uuid()::text';
        END IF;
        IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='behavior_site_tokens' AND column_name='token') THEN
          EXECUTE 'ALTER TABLE behavior_site_tokens ALTER COLUMN token SET DEFAULT (''migrated:'' || gen_random_uuid()::text)';
        END IF;
        IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='behavior_site_tokens' AND column_name='domain') THEN
          EXECUTE 'ALTER TABLE behavior_site_tokens ALTER COLUMN domain SET DEFAULT ''''';
        END IF;
      END $$;
    `);
    await run(client, `CREATE UNIQUE INDEX IF NOT EXISTS behavior_site_tokens_site_url_uidx ON behavior_site_tokens(site_url)`);
    await run(client, `CREATE UNIQUE INDEX IF NOT EXISTS behavior_site_tokens_token_hash_uidx ON behavior_site_tokens(token_hash)`);

    // ── behavior_events / behavior_sessions / behavior_insights — org_id column ─
    // Wave 4 Lot 4B-S: add org_id to behavioral tables that were created without it.
    // Each block is wrapped in IF EXISTS so startup never raises 42P01 when the
    // behavioral module has not been deployed to this environment.
    await run(client, `
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_tables WHERE schemaname='public' AND tablename='behavior_events') THEN
          EXECUTE 'ALTER TABLE behavior_events ADD COLUMN IF NOT EXISTS org_id TEXT NOT NULL DEFAULT ''default''';
          EXECUTE 'CREATE INDEX IF NOT EXISTS behavior_events_org_id_idx ON behavior_events(org_id)';
          IF EXISTS (SELECT 1 FROM pg_tables WHERE schemaname='public' AND tablename='behavior_site_tokens') THEN
            EXECUTE $upd$
              UPDATE behavior_events be SET org_id = bst.org_id
              FROM behavior_site_tokens bst
              WHERE be.site_url = bst.site_url AND be.org_id = 'default'
                AND bst.org_id IS NOT NULL AND bst.org_id <> ''
            $upd$;
          END IF;
        END IF;
      END $$;
    `);

    await run(client, `
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_tables WHERE schemaname='public' AND tablename='behavior_sessions') THEN
          EXECUTE 'ALTER TABLE behavior_sessions ADD COLUMN IF NOT EXISTS org_id TEXT NOT NULL DEFAULT ''default''';
          EXECUTE 'CREATE INDEX IF NOT EXISTS behavior_sessions_org_id_idx ON behavior_sessions(org_id)';
          IF EXISTS (SELECT 1 FROM pg_tables WHERE schemaname='public' AND tablename='behavior_site_tokens') THEN
            EXECUTE $upd$
              UPDATE behavior_sessions bs SET org_id = bst.org_id
              FROM behavior_site_tokens bst
              WHERE bs.site_url = bst.site_url AND bs.org_id = 'default'
                AND bst.org_id IS NOT NULL AND bst.org_id <> ''
            $upd$;
          END IF;
        END IF;
      END $$;
    `);

    await run(client, `
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_tables WHERE schemaname='public' AND tablename='behavior_insights') THEN
          EXECUTE 'ALTER TABLE behavior_insights ADD COLUMN IF NOT EXISTS org_id TEXT NOT NULL DEFAULT ''default''';
          EXECUTE 'ALTER TABLE behavior_insights ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT ''open''';
          EXECUTE 'CREATE INDEX IF NOT EXISTS behavior_insights_org_id_idx ON behavior_insights(org_id)';
          IF EXISTS (SELECT 1 FROM pg_tables WHERE schemaname='public' AND tablename='behavior_site_tokens') THEN
            EXECUTE $upd$
              UPDATE behavior_insights bi SET org_id = bst.org_id
              FROM behavior_site_tokens bst
              WHERE bi.site_url = bst.site_url AND bi.org_id = 'default'
                AND bst.org_id IS NOT NULL AND bst.org_id <> ''
            $upd$;
          END IF;
        END IF;
      END $$;
    `);

    // ── traffic_losses — org_id column + FORCE RLS ────────────────────────────
    // traffic_losses existed with USING=(true) RLS; add org_id for proper isolation.
    await run(client, `
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_tables WHERE tablename = 'traffic_losses') THEN
          EXECUTE 'ALTER TABLE traffic_losses ADD COLUMN IF NOT EXISTS org_id TEXT NOT NULL DEFAULT ''default''';
          EXECUTE 'CREATE INDEX IF NOT EXISTS traffic_losses_org_id_idx ON traffic_losses(org_id)';
          EXECUTE 'ALTER TABLE traffic_losses ENABLE ROW LEVEL SECURITY';
        END IF;
      END $$;
    `);

    // ── cro_recommendations — add org_id, source, fix ai_generated type ──────
    await run(client, `
      CREATE TABLE IF NOT EXISTS cro_recommendations (
        id TEXT PRIMARY KEY, org_id TEXT NOT NULL DEFAULT 'default',
        site_url TEXT NOT NULL, page TEXT NOT NULL, type TEXT NOT NULL,
        priority TEXT NOT NULL DEFAULT 'medium', title TEXT NOT NULL,
        description TEXT, implementation TEXT, estimated_uplift REAL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'pending', ai_generated BOOLEAN DEFAULT false,
        source TEXT DEFAULT 'rules', metadata JSONB DEFAULT '{}',
        created_at TIMESTAMPTZ DEFAULT now(), updated_at TIMESTAMPTZ DEFAULT now()
      );
      ALTER TABLE cro_recommendations ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT now();
      ALTER TABLE cro_recommendations ENABLE ROW LEVEL SECURITY;
      ALTER TABLE cro_recommendations FORCE ROW LEVEL SECURITY;
    `);
    await run(client, `
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_tables WHERE schemaname='public' AND tablename='cro_recommendations') THEN
          EXECUTE 'ALTER TABLE cro_recommendations ADD COLUMN IF NOT EXISTS org_id TEXT NOT NULL DEFAULT ''default''';
          EXECUTE 'ALTER TABLE cro_recommendations ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT ''rules''';
          -- Convert ai_generated text → boolean only if still text type
          IF EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_name='cro_recommendations' AND column_name='ai_generated'
              AND data_type IN ('character varying','text')
          ) THEN
            EXECUTE 'ALTER TABLE cro_recommendations ALTER COLUMN ai_generated DROP DEFAULT';
            EXECUTE 'ALTER TABLE cro_recommendations ALTER COLUMN ai_generated TYPE BOOLEAN USING (ai_generated = ''true'')';
            EXECUTE 'ALTER TABLE cro_recommendations ALTER COLUMN ai_generated SET DEFAULT false';
            EXECUTE 'UPDATE cro_recommendations SET ai_generated = false WHERE ai_generated = true';
          END IF;
          EXECUTE 'CREATE INDEX IF NOT EXISTS cro_recommendations_org_id_idx ON cro_recommendations(org_id)';
        END IF;
      END $$;
    `);

    // ── cro_experiments — create + self-heal schema before tenant policy ──────
    // The Drizzle model and RLS migration refer to this table, but neither creates it.
    await run(client, `
      CREATE TABLE IF NOT EXISTS cro_experiments (
        id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL DEFAULT 'default',
        site_url TEXT NOT NULL,
        page TEXT NOT NULL,
        name TEXT NOT NULL,
        hypothesis TEXT,
        variant_a JSONB DEFAULT '{}',
        variant_b JSONB DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'draft',
        winner TEXT,
        conversion_a REAL,
        conversion_b REAL,
        confidence REAL,
        started_at TIMESTAMPTZ,
        ended_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await run(client, `
      ALTER TABLE cro_experiments
        ADD COLUMN IF NOT EXISTS org_id TEXT NOT NULL DEFAULT 'default',
        ADD COLUMN IF NOT EXISTS site_url TEXT NOT NULL DEFAULT '',
        ADD COLUMN IF NOT EXISTS page TEXT NOT NULL DEFAULT '/',
        ADD COLUMN IF NOT EXISTS name TEXT NOT NULL DEFAULT '',
        ADD COLUMN IF NOT EXISTS hypothesis TEXT,
        ADD COLUMN IF NOT EXISTS variant_a JSONB DEFAULT '{}',
        ADD COLUMN IF NOT EXISTS variant_b JSONB DEFAULT '{}',
        ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'draft',
        ADD COLUMN IF NOT EXISTS winner TEXT,
        ADD COLUMN IF NOT EXISTS conversion_a REAL,
        ADD COLUMN IF NOT EXISTS conversion_b REAL,
        ADD COLUMN IF NOT EXISTS confidence REAL,
        ADD COLUMN IF NOT EXISTS started_at TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS ended_at TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW()
    `);
    await run(client, `CREATE INDEX IF NOT EXISTS cro_experiments_org_id_idx ON cro_experiments(org_id)`);
    await run(client, `ALTER TABLE cro_experiments ENABLE ROW LEVEL SECURITY`);
    await run(client, `ALTER TABLE cro_experiments FORCE ROW LEVEL SECURITY`);

    // ── cro_scores / cro_experiments — add org_id ─────────────────────────────
    await run(client, `
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_tables WHERE schemaname='public' AND tablename='cro_scores') THEN
          EXECUTE 'ALTER TABLE cro_scores ADD COLUMN IF NOT EXISTS org_id TEXT NOT NULL DEFAULT ''default''';
          EXECUTE 'CREATE INDEX IF NOT EXISTS cro_scores_org_id_idx ON cro_scores(org_id)';
        END IF;
        IF EXISTS (SELECT 1 FROM pg_tables WHERE schemaname='public' AND tablename='cro_experiments') THEN
          EXECUTE 'ALTER TABLE cro_experiments ADD COLUMN IF NOT EXISTS org_id TEXT NOT NULL DEFAULT ''default''';
          EXECUTE 'CREATE INDEX IF NOT EXISTS cro_experiments_org_id_idx ON cro_experiments(org_id)';
        END IF;
      END $$;
    `);

    // ── revenue_leaks — CREATE (idempotent) + org_id self-heal ───────────────
    // Previously only added org_id IF the table existed, but never created it.
    // Routes (overview.ts, revenue-leak.ts, overview-service.ts) all query this
    // table unconditionally and fail with 42P01 on a fresh DB.
    // Schema matches the Drizzle revenueLeaksTable in lib/db/src/index.ts.
    await run(client, `
      CREATE TABLE IF NOT EXISTS revenue_leaks (
        id                     TEXT        PRIMARY KEY,
        org_id                 TEXT        NOT NULL DEFAULT 'default',
        site_url               TEXT,
        leak_type              TEXT        NOT NULL DEFAULT 'conversion',
        page                   TEXT        NOT NULL DEFAULT '/',
        title                  TEXT        NOT NULL DEFAULT '',
        description            TEXT,
        estimated_monthly_loss REAL        DEFAULT 0,
        impact_score           INTEGER     DEFAULT 50,
        fix_difficulty_min     INTEGER     DEFAULT 60,
        quick_fix              TEXT,
        status                 TEXT        NOT NULL DEFAULT 'active',
        metadata               JSONB       DEFAULT '{}',
        detected_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        resolved_at            TIMESTAMPTZ
      )
    `);
    await run(client, `ALTER TABLE revenue_leaks ADD COLUMN IF NOT EXISTS org_id TEXT NOT NULL DEFAULT 'default';`);
    await run(client, `CREATE INDEX IF NOT EXISTS revenue_leaks_org_id_idx ON revenue_leaks(org_id);`);

    // ── revenue_leak_resolutions — status for behavior-derived observations ───
    await run(client, `
      CREATE TABLE IF NOT EXISTS revenue_leak_resolutions (
        id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL DEFAULT 'default',
        site_url TEXT NOT NULL DEFAULT '',
        page TEXT NOT NULL DEFAULT '/',
        event_type TEXT NOT NULL DEFAULT 'conversion',
        resolved_observed_events INTEGER NOT NULL DEFAULT 0,
        resolved_affected_sessions INTEGER NOT NULL DEFAULT 0,
        resolved_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await run(client, `ALTER TABLE revenue_leak_resolutions ADD COLUMN IF NOT EXISTS id TEXT;`);
    await run(client, `ALTER TABLE revenue_leak_resolutions ADD COLUMN IF NOT EXISTS org_id TEXT NOT NULL DEFAULT 'default';`);
    await run(client, `ALTER TABLE revenue_leak_resolutions ADD COLUMN IF NOT EXISTS site_url TEXT NOT NULL DEFAULT '';`);
    await run(client, `ALTER TABLE revenue_leak_resolutions ADD COLUMN IF NOT EXISTS page TEXT NOT NULL DEFAULT '/';`);
    await run(client, `ALTER TABLE revenue_leak_resolutions ADD COLUMN IF NOT EXISTS event_type TEXT NOT NULL DEFAULT 'conversion';`);
    await run(client, `ALTER TABLE revenue_leak_resolutions ADD COLUMN IF NOT EXISTS resolved_observed_events INTEGER NOT NULL DEFAULT 0;`);
    await run(client, `ALTER TABLE revenue_leak_resolutions ADD COLUMN IF NOT EXISTS resolved_affected_sessions INTEGER NOT NULL DEFAULT 0;`);
    await run(client, `ALTER TABLE revenue_leak_resolutions ADD COLUMN IF NOT EXISTS resolved_at TIMESTAMPTZ NOT NULL DEFAULT NOW();`);
    await run(client, `CREATE UNIQUE INDEX IF NOT EXISTS revenue_leak_resolutions_id_idx ON revenue_leak_resolutions(id);`);
    await run(client, `CREATE INDEX IF NOT EXISTS revenue_leak_resolutions_org_id_idx ON revenue_leak_resolutions(org_id);`);

    // ── Fix RLS on behavioral/CRO tables: USING=(true) → org_id filter ───────
    // Drop both old *_isolation policies AND old tenant_* permissive bypass policies.
    // Old tenant_select/update/delete with USING(true) coexist with *_isolation ALL
    // and because PostgreSQL OR-fuses permissive policies, USING(true) wins → bypass.
    await run(client, `
      DO $$ DECLARE t TEXT; p TEXT;
      BEGIN
        FOREACH t IN ARRAY ARRAY['behavior_events','behavior_sessions','behavior_insights',
                                  'traffic_losses','cro_recommendations','cro_scores',
                                  'cro_experiments','revenue_leaks']
        LOOP
          -- Guard: skip tables that do not yet exist (prevents 42P01 relation not found).
          -- DROP POLICY IF EXISTS only suppresses a missing policy, NOT a missing table.
          IF to_regclass('public.' || t) IS NULL THEN
            CONTINUE;
          END IF;
          FOREACH p IN ARRAY ARRAY['tenant_select','tenant_insert','tenant_update','tenant_delete',
                                    'behavior_events_isolation','behavior_sessions_isolation',
                                    'behavior_insights_isolation','cro_recommendations_isolation',
                                    'cro_scores_isolation','cro_experiments_isolation',
                                    'revenue_leaks_isolation','traffic_losses_isolation']
          LOOP
            EXECUTE format('DROP POLICY IF EXISTS %I ON %I', p, t);
          END LOOP;
        END LOOP;
      END $$;
    `);
    await run(client, `
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_tables WHERE tablename = 'behavior_events' AND rowsecurity = true) THEN
          CREATE POLICY behavior_events_isolation ON behavior_events
            USING (org_id = current_setting('app.current_org_id', true));
        END IF;
      END $$;
    `);
    await run(client, `
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_tables WHERE tablename = 'behavior_sessions' AND rowsecurity = true) THEN
          CREATE POLICY behavior_sessions_isolation ON behavior_sessions
            USING (org_id = current_setting('app.current_org_id', true));
        END IF;
      END $$;
    `);
    await run(client, `
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_tables WHERE tablename = 'behavior_insights' AND rowsecurity = true) THEN
          CREATE POLICY behavior_insights_isolation ON behavior_insights
            USING (org_id = current_setting('app.current_org_id', true));
        END IF;
      END $$;
    `);
    await run(client, `
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_tables WHERE tablename = 'cro_recommendations' AND rowsecurity = true) THEN
          CREATE POLICY cro_recommendations_isolation ON cro_recommendations
            USING (org_id = current_setting('app.current_org_id', true));
        END IF;
      END $$;
    `);
    await run(client, `
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_tables WHERE tablename = 'cro_scores' AND rowsecurity = true) THEN
          CREATE POLICY cro_scores_isolation ON cro_scores
            USING (org_id = current_setting('app.current_org_id', true));
        END IF;
      END $$;
    `);
    await run(client, `
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_tables WHERE tablename = 'cro_experiments' AND rowsecurity = true) THEN
          CREATE POLICY cro_experiments_isolation ON cro_experiments
            USING (org_id = current_setting('app.current_org_id', true));
        END IF;
      END $$;
    `);
    // revenue_leaks — ENABLE + FORCE RLS + 4 tenant policies (table now always exists)
    await run(client, `ALTER TABLE revenue_leaks ENABLE ROW LEVEL SECURITY`);
    await run(client, `ALTER TABLE revenue_leaks FORCE ROW LEVEL SECURITY`);
    await run(client, `
      DO $$ BEGIN
        -- Drop old single-operation isolation policy if it exists
        DROP POLICY IF EXISTS revenue_leaks_isolation ON revenue_leaks;
        IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='revenue_leaks' AND policyname='revenue_leaks_tenant_select') THEN
          CREATE POLICY revenue_leaks_tenant_select ON revenue_leaks FOR SELECT
            USING (org_id = current_setting('app.current_org_id', true));
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='revenue_leaks' AND policyname='revenue_leaks_tenant_insert') THEN
          CREATE POLICY revenue_leaks_tenant_insert ON revenue_leaks FOR INSERT
            WITH CHECK (org_id = current_setting('app.current_org_id', true));
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='revenue_leaks' AND policyname='revenue_leaks_tenant_update') THEN
          CREATE POLICY revenue_leaks_tenant_update ON revenue_leaks FOR UPDATE
            USING  (org_id = current_setting('app.current_org_id', true))
            WITH CHECK (org_id = current_setting('app.current_org_id', true));
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='revenue_leaks' AND policyname='revenue_leaks_tenant_delete') THEN
          CREATE POLICY revenue_leaks_tenant_delete ON revenue_leaks FOR DELETE
            USING (org_id = current_setting('app.current_org_id', true));
        END IF;
      END $$;
    `);

    await run(client, `ALTER TABLE revenue_leak_resolutions ENABLE ROW LEVEL SECURITY`);
    await run(client, `ALTER TABLE revenue_leak_resolutions FORCE ROW LEVEL SECURITY`);
    await run(client, `
      DO $$ BEGIN
        DROP POLICY IF EXISTS revenue_leak_resolutions_isolation ON revenue_leak_resolutions;
        IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='revenue_leak_resolutions' AND policyname='revenue_leak_resolutions_tenant_select') THEN
          CREATE POLICY revenue_leak_resolutions_tenant_select ON revenue_leak_resolutions FOR SELECT
            USING (org_id = current_setting('app.current_org_id', true));
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='revenue_leak_resolutions' AND policyname='revenue_leak_resolutions_tenant_insert') THEN
          CREATE POLICY revenue_leak_resolutions_tenant_insert ON revenue_leak_resolutions FOR INSERT
            WITH CHECK (org_id = current_setting('app.current_org_id', true));
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='revenue_leak_resolutions' AND policyname='revenue_leak_resolutions_tenant_update') THEN
          CREATE POLICY revenue_leak_resolutions_tenant_update ON revenue_leak_resolutions FOR UPDATE
            USING  (org_id = current_setting('app.current_org_id', true))
            WITH CHECK (org_id = current_setting('app.current_org_id', true));
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='revenue_leak_resolutions' AND policyname='revenue_leak_resolutions_tenant_delete') THEN
          CREATE POLICY revenue_leak_resolutions_tenant_delete ON revenue_leak_resolutions FOR DELETE
            USING (org_id = current_setting('app.current_org_id', true));
        END IF;
      END $$;
    `);

    // ── sla_targets — cibles SLA par moniteur et par organisation ─────────────
    await run(client, `
      CREATE TABLE IF NOT EXISTS sla_targets (
        org_id TEXT NOT NULL,
        monitor_id TEXT NOT NULL,
        target_pct NUMERIC(6,3) NOT NULL CHECK (target_pct >= 90 AND target_pct <= 99.999),
        updated_by TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (org_id, monitor_id)
      )
    `);
    await run(client, `ALTER TABLE sla_targets ENABLE ROW LEVEL SECURITY`);
    await run(client, `ALTER TABLE sla_targets FORCE ROW LEVEL SECURITY`);
    await run(client, `
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='sla_targets' AND policyname='sla_targets_tenant_select') THEN
          CREATE POLICY sla_targets_tenant_select ON sla_targets FOR SELECT
            USING (org_id = current_setting('app.current_org_id', true));
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='sla_targets' AND policyname='sla_targets_tenant_insert') THEN
          CREATE POLICY sla_targets_tenant_insert ON sla_targets FOR INSERT
            WITH CHECK (org_id = current_setting('app.current_org_id', true));
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='sla_targets' AND policyname='sla_targets_tenant_update') THEN
          CREATE POLICY sla_targets_tenant_update ON sla_targets FOR UPDATE
            USING  (org_id = current_setting('app.current_org_id', true))
            WITH CHECK (org_id = current_setting('app.current_org_id', true));
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='sla_targets' AND policyname='sla_targets_tenant_delete') THEN
          CREATE POLICY sla_targets_tenant_delete ON sla_targets FOR DELETE
            USING (org_id = current_setting('app.current_org_id', true));
        END IF;
      END $$;
    `);

    // ── traffic_losses — FORCE RLS + isolation policy ─────────────────────────
    // RLS was already enabled; add FORCE RLS so superuser connections (pooler)
    // are also subject to the policy, and add the org_id isolation policy.
    await run(client, `
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_tables WHERE tablename = 'traffic_losses') THEN
          EXECUTE 'ALTER TABLE traffic_losses ENABLE ROW LEVEL SECURITY';
          EXECUTE 'ALTER TABLE traffic_losses FORCE ROW LEVEL SECURITY';
          IF NOT EXISTS (
            SELECT 1 FROM pg_policies
            WHERE tablename = 'traffic_losses' AND policyname = 'traffic_losses_isolation'
          ) THEN
            EXECUTE 'CREATE POLICY traffic_losses_isolation ON traffic_losses
              FOR ALL
              USING (org_id = current_setting(''app.current_org_id'', true))
              WITH CHECK (org_id = current_setting(''app.current_org_id'', true))';
          END IF;
        END IF;
      END $$;
    `);

    // ── funnels + funnel_steps ────────────────────────────────────────────────
    await run(client, `
      CREATE TABLE IF NOT EXISTS funnels (
        id                  UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
        org_id              TEXT         NOT NULL,
        site_url            TEXT         NOT NULL,
        name                TEXT         NOT NULL CHECK (trim(name) <> ''),
        description         TEXT,
        ga4_property_id     TEXT,
        is_open_funnel      BOOLEAN      NOT NULL DEFAULT false,
        lookback_days       INTEGER      NOT NULL DEFAULT 30
                                         CHECK (lookback_days BETWEEN 1 AND 365),
        breakdown_dimension TEXT,
        created_by          TEXT,
        created_at          TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
        updated_at          TIMESTAMPTZ  NOT NULL DEFAULT NOW()
      );
    `);
    await run(client, `
      CREATE TABLE IF NOT EXISTS funnel_steps (
        id                    UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
        org_id                TEXT         NOT NULL,
        funnel_id             UUID         NOT NULL,
        position              INTEGER      NOT NULL CHECK (position BETWEEN 1 AND 10),
        name                  TEXT         NOT NULL CHECK (trim(name) <> ''),
        event_name            TEXT,
        page_path_match_type  TEXT,
        page_path_value       TEXT,
        parameter_filters     JSONB,
        created_at            TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
        updated_at            TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
        UNIQUE (funnel_id, position)
      );
    `);
    await run(client, `CREATE INDEX IF NOT EXISTS funnels_org_id_idx          ON funnels(org_id);`);
    await run(client, `CREATE INDEX IF NOT EXISTS funnels_org_site_idx         ON funnels(org_id, site_url);`);
    await run(client, `CREATE INDEX IF NOT EXISTS funnel_steps_org_id_idx      ON funnel_steps(org_id);`);
    await run(client, `CREATE INDEX IF NOT EXISTS funnel_steps_funnel_pos_idx  ON funnel_steps(funnel_id, position);`);

    // Self-healing: add pageLocation columns to funnel_steps if missing
    await run(client, `ALTER TABLE funnel_steps ADD COLUMN IF NOT EXISTS page_location_match_type TEXT;`);
    await run(client, `ALTER TABLE funnel_steps ADD COLUMN IF NOT EXISTS page_location_value TEXT;`);

    // RLS for funnels
    await run(client, `
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_tables WHERE tablename = 'funnels') THEN
          EXECUTE 'ALTER TABLE funnels ENABLE ROW LEVEL SECURITY';
          EXECUTE 'ALTER TABLE funnels FORCE ROW LEVEL SECURITY';
        END IF;
      END $$;
    `);
    await run(client, `
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_tables WHERE tablename = 'funnels') THEN
          DROP POLICY IF EXISTS funnels_isolation ON funnels;
          DROP POLICY IF EXISTS tenant_select     ON funnels;
          DROP POLICY IF EXISTS tenant_insert     ON funnels;
          DROP POLICY IF EXISTS tenant_update     ON funnels;
          DROP POLICY IF EXISTS tenant_delete     ON funnels;
        END IF;
      END $$;
    `);
    await run(client, `
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_tables WHERE tablename = 'funnels' AND rowsecurity = true) THEN
          EXECUTE 'CREATE POLICY funnels_isolation ON funnels
            FOR ALL
            USING (org_id = current_setting(''app.current_org_id'', true))
            WITH CHECK (org_id = current_setting(''app.current_org_id'', true))';
        END IF;
      END $$;
    `);

    // RLS for funnel_steps
    await run(client, `
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_tables WHERE tablename = 'funnel_steps') THEN
          EXECUTE 'ALTER TABLE funnel_steps ENABLE ROW LEVEL SECURITY';
          EXECUTE 'ALTER TABLE funnel_steps FORCE ROW LEVEL SECURITY';
        END IF;
      END $$;
    `);
    await run(client, `
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_tables WHERE tablename = 'funnel_steps') THEN
          DROP POLICY IF EXISTS funnel_steps_isolation ON funnel_steps;
          DROP POLICY IF EXISTS tenant_select          ON funnel_steps;
          DROP POLICY IF EXISTS tenant_insert          ON funnel_steps;
          DROP POLICY IF EXISTS tenant_update          ON funnel_steps;
          DROP POLICY IF EXISTS tenant_delete          ON funnel_steps;
        END IF;
      END $$;
    `);
    await run(client, `
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_tables WHERE tablename = 'funnel_steps' AND rowsecurity = true) THEN
          EXECUTE 'CREATE POLICY funnel_steps_isolation ON funnel_steps
            FOR ALL
            USING (org_id = current_setting(''app.current_org_id'', true))
            WITH CHECK (org_id = current_setting(''app.current_org_id'', true))';
        END IF;
      END $$;
    `);

    // ── local_pack_history — persists Local Pack positions from DataForSEO/GBP scans ──
    await run(client, `
      CREATE TABLE IF NOT EXISTS local_pack_history (
        id              UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
        org_id          TEXT         NOT NULL,
        recorded_date   DATE         NOT NULL DEFAULT CURRENT_DATE,
        avg_position    NUMERIC(5,2),
        in_pack_count   INTEGER      DEFAULT 0,
        keyword_count   INTEGER      DEFAULT 0,
        source          TEXT         NOT NULL DEFAULT 'dataforseo',
        created_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW()
      );
    `);
    await run(client, `CREATE INDEX IF NOT EXISTS local_pack_history_org_date_idx ON local_pack_history(org_id, recorded_date DESC);`);
    await run(client, `CREATE UNIQUE INDEX IF NOT EXISTS local_pack_history_org_date_src_uidx ON local_pack_history(org_id, recorded_date, source);`);

    // ── overview_insights_cache — persistent AI insights cache (context-hash dedup) ──
    await run(client, `
      CREATE TABLE IF NOT EXISTS overview_insights_cache (
        org_id          TEXT         NOT NULL,
        content         TEXT         NOT NULL,
        context_hash    TEXT         NOT NULL,
        generated_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
        expires_at      TIMESTAMPTZ  NOT NULL,
        PRIMARY KEY (org_id)
      );
    `);

    // ── overview_insights_rl — PG-based rate limit + generation mutex ──────────
    await run(client, `
      CREATE TABLE IF NOT EXISTS overview_insights_rl (
        org_id        TEXT         PRIMARY KEY,
        window_start  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
        gen_count     INTEGER      NOT NULL DEFAULT 0,
        generating    BOOLEAN      NOT NULL DEFAULT FALSE,
        gen_started   TIMESTAMPTZ,
        last_gen_at   TIMESTAMPTZ
      );
    `);

    // ── pending_signups — temporary pre-registration storage (new signup flow) ──
    // New rows start with a 2-hour TTL; a created PaymentIntent/SetupIntent
    // extends its token to 7 days so Stripe webhook retries can recover safely.
    // A pending row is not an account or an active/trial customer.
    await run(client, `
      CREATE TABLE IF NOT EXISTS pending_signups (
        token        TEXT         PRIMARY KEY,
        email        TEXT         NOT NULL,
        first_name   TEXT         NOT NULL,
        last_name    TEXT         NOT NULL,
        company_name TEXT         NOT NULL,
        country      TEXT,
        address      TEXT,
        city         TEXT,
        postal_code  TEXT,
        phone        TEXT,
        vat          TEXT,
        created_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
        expires_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW() + INTERVAL '2 hours'
      );
    `);
    await run(client, `CREATE INDEX IF NOT EXISTS pending_signups_email_idx   ON pending_signups(email);`);
    await run(client, `CREATE INDEX IF NOT EXISTS pending_signups_expires_idx ON pending_signups(expires_at);`);
    await run(client, `ALTER TABLE pending_signups ADD COLUMN IF NOT EXISTS consumed_at      TIMESTAMPTZ`);
    await run(client, `ALTER TABLE pending_signups ADD COLUMN IF NOT EXISTS stripe_customer_id TEXT`);
    // Conversion B: opaque lead id carried from the outreach email to the organization.
    await run(client, `ALTER TABLE pending_signups ADD COLUMN IF NOT EXISTS fp_lid TEXT`);
    // Langue choisie a l'inscription (whitelist fp-locale.js), recopiee a l'activation
    // dans user_prefs.settings.language. Nullable : les lignes existantes restent intactes.
    await run(client, `ALTER TABLE pending_signups ADD COLUMN IF NOT EXISTS language TEXT`);
    await run(client, `ALTER TABLE organizations   ADD COLUMN IF NOT EXISTS fp_lid TEXT`);

    // ── Deduplicate & purge before creating unique index ──────────────────────
    // Step 1: Delete expired unconsumed rows. These have consumed_at IS NULL but
    // expires_at < NOW(), so they can never be used — but they DO block the unique
    // index below, causing legitimate retry attempts to fail.
    await run(client, `
      DELETE FROM pending_signups
        WHERE consumed_at IS NULL AND expires_at < NOW()
    `);
    // Step 2: Remove older duplicate non-consumed rows, keeping the most recent
    // one per email. Tie-breaker on token (lexicographic) handles rows with
    // identical created_at, ensuring exactly one survivor per email regardless.
    await run(client, `
      DELETE FROM pending_signups ps
        WHERE consumed_at IS NULL
          AND EXISTS (
            SELECT 1 FROM pending_signups ps2
             WHERE lower(ps2.email) = lower(ps.email)
               AND ps2.consumed_at IS NULL
               AND (ps2.created_at > ps.created_at
                    OR (ps2.created_at = ps.created_at AND ps2.token > ps.token))
          )
    `);
    // Step 3: Create unique index (only one unconsumed row per email at a time).
    // We intentionally bypass the run() helper here so that a failure is surfaced
    // as an explicit error log rather than a silent warn — failing to create this
    // index means the race-condition guard is not in effect.
    try {
      await client.query(`
        CREATE UNIQUE INDEX IF NOT EXISTS pending_signups_email_active_uniq
          ON pending_signups(lower(email))
          WHERE consumed_at IS NULL
      `);
      logger.info("[init] pending_signups unique email index OK");
    } catch (idxErr) {
      logger.error(
        { err: (idxErr as Error).message },
        "[init] FAILED to create pending_signups_email_active_uniq — " +
        "race-condition guard NOT active; check for remaining duplicate rows"
      );
    }

    // ── magic_link_tokens — single-use magic link storage ──────────────────────
    // Referenced by auth.ts (storeMagicToken / atomicConsumeToken / peekToken).
    // Must be created here (not only in migrations/*.sql which don't auto-run in prod).
    await run(client, `
      CREATE TABLE IF NOT EXISTS magic_link_tokens (
        token       TEXT         PRIMARY KEY,
        email       TEXT         NOT NULL,
        expires_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW() + INTERVAL '15 minutes',
        used        BOOLEAN      NOT NULL DEFAULT FALSE,
        created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW()
      );
    `);
    await run(client, `CREATE INDEX IF NOT EXISTS magic_link_tokens_email_idx ON magic_link_tokens(email);`);
    await run(client, `CREATE INDEX IF NOT EXISTS magic_link_tokens_expires_idx ON magic_link_tokens(expires_at);`);
    // Remove expired/used tokens to keep the table small
    await run(client, `
      DELETE FROM magic_link_tokens
        WHERE expires_at < NOW() - INTERVAL '1 day'
           OR used = true
    `).catch(() => { /* non-fatal cleanup */ });

    // ── activity_logs — event feed for dashboard activity panel ────────────────
    await run(client, `
      CREATE TABLE IF NOT EXISTS activity_logs (
        id          TEXT        PRIMARY KEY,
        org_id      TEXT        NOT NULL DEFAULT 'default',
        type        TEXT        NOT NULL DEFAULT 'misc',
        label       TEXT        NOT NULL DEFAULT '',
        target_id   TEXT,
        target_type TEXT,
        metadata    JSONB       NOT NULL DEFAULT '{}',
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await run(client, `CREATE INDEX IF NOT EXISTS activity_logs_org_created_idx ON activity_logs(org_id, created_at DESC);`);
    await run(client, `CREATE INDEX IF NOT EXISTS activity_logs_type_idx ON activity_logs(type);`);
    // Self-healing columns — ensure rows from older schemas are compatible
    await run(client, `ALTER TABLE activity_logs ADD COLUMN IF NOT EXISTS org_id      TEXT NOT NULL DEFAULT 'default'`);
    await run(client, `ALTER TABLE activity_logs ADD COLUMN IF NOT EXISTS target_id   TEXT`);
    await run(client, `ALTER TABLE activity_logs ADD COLUMN IF NOT EXISTS target_type TEXT`);
    await run(client, `ALTER TABLE activity_logs ADD COLUMN IF NOT EXISTS metadata    JSONB NOT NULL DEFAULT '{}'`);
    await run(client, `ALTER TABLE activity_logs ADD COLUMN IF NOT EXISTS action_key TEXT`);
    await run(client, `ALTER TABLE activity_logs ADD COLUMN IF NOT EXISTS action_params JSONB`);
    await run(client, `ALTER TABLE activity_logs ADD COLUMN IF NOT EXISTS user_id TEXT`);
    await run(client, `ALTER TABLE activity_logs ADD COLUMN IF NOT EXISTS user_name TEXT`);
    // ── RLS on activity_logs — enable inline so it takes effect on first boot ──
    // init-rls-migration runs before this table is created on the slow path;
    // adding ENABLE here ensures the table has RLS immediately after creation.
    // NO FORCE: backend accesses via raw pool.query() (superuser BYPASSRLS).
    // Tenant policies (4 × CRUD) are added by init-rls-migration on next run.
    await run(client, `ALTER TABLE activity_logs ENABLE ROW LEVEL SECURITY`);
    await run(client, `ALTER TABLE activity_logs NO FORCE ROW LEVEL SECURITY`);

    // ── user_sessions — auth session storage + self-healing columns ────────────
    // Some reset/legacy databases contain the auth code but not this table.
    // createSession() must never write an orphaned cookie, so bootstrap the full
    // table before the additive column repairs below.
    await run(client, `
      CREATE TABLE IF NOT EXISTS user_sessions (
        token       TEXT PRIMARY KEY,
        user_id     TEXT NOT NULL,
        org_id      TEXT NOT NULL DEFAULT 'default',
        email       TEXT NOT NULL,
        role        TEXT NOT NULL DEFAULT 'member',
        expires_at  TIMESTAMPTZ NOT NULL,
        created_at  TIMESTAMPTZ DEFAULT NOW(),
        user_id_v2  UUID,
        ip_address  TEXT,
        user_agent  TEXT
      )
    `);
    await run(client, `CREATE INDEX IF NOT EXISTS user_sessions_org_idx ON user_sessions(org_id)`);
    await run(client, `CREATE INDEX IF NOT EXISTS user_sessions_expiry_idx ON user_sessions(expires_at)`);
    await run(client, `ALTER TABLE user_sessions ENABLE ROW LEVEL SECURITY`);
    await run(client, `ALTER TABLE user_sessions NO FORCE ROW LEVEL SECURITY`);
    // These columns may not exist on older deployments (table was created before
    // login history and UUID user migration). Add idempotently so the INSERT in
    // sessions.ts works on both fresh and legacy schemas.
    await run(client, `ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS user_id_v2 UUID`);
    await run(client, `ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS ip_address TEXT`);
    await run(client, `ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS user_agent TEXT`);

    // ── P1-3 : schema_migrations — per-block migration tracking ───────────────
    // Tracks which migration blocks have been applied so expensive CREATE TABLE
    // blocks are skipped on subsequent boots.  Self-healing ALTER TABLE blocks
    // still run unconditionally (they are idempotent and protect against drift).
    await run(client, `
      CREATE TABLE IF NOT EXISTS schema_migrations (
        id           SERIAL      PRIMARY KEY,
        migration_id TEXT        UNIQUE NOT NULL,
        executed_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        checksum     TEXT
      )
    `);
    // ── RLS on schema_migrations — backend-only, no public policies ────────────
    // This table must never be readable by anon/authenticated (PostgREST) clients.
    // ENABLE RLS with no public policies = implicit deny-all for client roles.
    // NO FORCE: backend pool.query() uses postgres superuser (BYPASSRLS) so we
    // keep FORCE off while the app relies on raw pool.query() throughout.
    // REVOKE is belt-and-suspenders in case anon/authenticated have SELECT grants.
    await run(client, `ALTER TABLE schema_migrations ENABLE ROW LEVEL SECURITY`);
    await run(client, `ALTER TABLE schema_migrations NO FORCE ROW LEVEL SECURITY`);
    await run(client, `REVOKE ALL ON schema_migrations FROM anon`);
    await run(client, `REVOKE ALL ON schema_migrations FROM authenticated`);

    // Helper: returns true if a migration_id has already been recorded.
    const hasMigration = async (migId: string): Promise<boolean> => {
      try {
        const r = await client.query<{ c: number }>(
          `SELECT COUNT(*)::int AS c FROM schema_migrations WHERE migration_id = $1`,
          [migId],
        );
        return Number(r.rows[0]?.c ?? 0) > 0;
      } catch { return false; }
    };
    const recordMigration = async (migId: string): Promise<void> => {
      await run(client, `INSERT INTO schema_migrations (migration_id) VALUES ('${migId}') ON CONFLICT DO NOTHING`);
    };

    // ── P0-3 / P0-4 : Missing production tables ────────────────────────────────
    // All 19 tables below were used by production code but had no CREATE TABLE
    // in any init file. They are created here with correct columns + full inline
    // RLS (ENABLE, FORCE, 4 tenant policies).
    //
    // v2 supersedes v1 (which lacked RLS and had wrong github_connections schema).
    // On DBs that ran v1, the schema_migrations record is replaced by v2 so the
    // RLS and github_connections fix are applied exactly once.

    // Inline helper: ENABLE RLS + 4 org-scoped tenant policies on any TEXT-org_id table.
    // Idempotent: DROP POLICY IF EXISTS before CREATE.
    // NOTE: We do NOT set FORCE ROW LEVEL SECURITY here — the 19 new tables are accessed
    // by several services via raw pool/client.query() (no withOrgDb GUC setup).
    // FORCE would deny all access for those services under a non-BYPASSRLS application role.
    // The 4 agent tables (in init-agent-tables.ts) that use req.orgDb/withOrgDb keep FORCE.
    const applyTenantRls = async (t: string): Promise<void> => {
      const GUC = `current_setting('app.current_org_id', true)`;
      await run(client, `ALTER TABLE "${t}" ENABLE ROW LEVEL SECURITY`);
      for (const [op, cmd] of [
        ["select", `FOR SELECT USING     (COALESCE(org_id,'default') = ${GUC})`],
        ["insert", `FOR INSERT WITH CHECK (COALESCE(org_id,'default') = ${GUC})`],
        ["update", `FOR UPDATE USING     (COALESCE(org_id,'default') = ${GUC})`],
        ["delete", `FOR DELETE USING     (COALESCE(org_id,'default') = ${GUC})`],
      ] as [string, string][]) {
        await run(client, `DROP   POLICY IF EXISTS "tenant_${op}" ON "${t}"`);
        await run(client, `CREATE POLICY           "tenant_${op}" ON "${t}" ${cmd}`);
      }
    };

    // org_settings is also a tenant-scoped table. Do not FORCE RLS here:
    // legacy profile/billing compatibility paths still use raw pool queries.
    await applyTenantRls("org_settings");

    // ── gsc_keyword_data : absente de la production (le bloc v3 ci-dessous y est deja
    // enregistre comme applique et n'y est jamais rejoue). Lue par Organic Campaign
    // Tracker, Forecasting et gsc-service. Additif et idempotent ; schema identique a
    // celui du bloc v3 (CREATE ... IF NOT EXISTS : sans effet quand la table existe deja).
    await run(client, `
      CREATE TABLE IF NOT EXISTS gsc_keyword_data (
        id          TEXT        PRIMARY KEY DEFAULT gen_random_uuid()::text,
        org_id      TEXT        NOT NULL DEFAULT 'default',
        keyword     TEXT        NOT NULL DEFAULT '',
        date        TEXT        NOT NULL DEFAULT '',
        impressions INTEGER     NOT NULL DEFAULT 0,
        clicks      INTEGER     NOT NULL DEFAULT 0,
        ctr         REAL        NOT NULL DEFAULT 0,
        position    REAL        NOT NULL DEFAULT 0,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await run(client, `CREATE UNIQUE INDEX IF NOT EXISTS gsc_keyword_data_org_kw_date_idx ON gsc_keyword_data(org_id, keyword, date)`);
    await run(client, `CREATE INDEX IF NOT EXISTS gsc_keyword_data_org_idx ON gsc_keyword_data(org_id)`);
    await applyTenantRls("gsc_keyword_data");

    // ── gsc_page_data : absente de la production (meme cause que gsc_keyword_data : le
    // bloc v3 y est deja enregistre comme applique). Ecrite par gsc-service.ts syncGSCData,
    // lue par SEO Content Decay Radar, Agency Portfolio Priorities et les mots-cles/pages.
    // Additif et idempotent ; schema identique a celui du bloc v3.
    await run(client, `
      CREATE TABLE IF NOT EXISTS gsc_page_data (
        id          TEXT        PRIMARY KEY DEFAULT gen_random_uuid()::text,
        org_id      TEXT        NOT NULL DEFAULT 'default',
        page        TEXT        NOT NULL DEFAULT '',
        date        TEXT        NOT NULL DEFAULT '',
        impressions INTEGER     NOT NULL DEFAULT 0,
        clicks      INTEGER     NOT NULL DEFAULT 0,
        ctr         REAL        NOT NULL DEFAULT 0,
        position    REAL        NOT NULL DEFAULT 0,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await run(client, `CREATE UNIQUE INDEX IF NOT EXISTS gsc_page_data_org_page_date_idx ON gsc_page_data(org_id, page, date)`);
    await run(client, `CREATE INDEX IF NOT EXISTS gsc_page_data_org_idx ON gsc_page_data(org_id)`);
    await applyTenantRls("gsc_page_data");

    // ── Local Domination Maps : local_opportunities et local_visibility_scores ──
    // Lues par GET /api/local-maps/opportunities et /visibility-scores
    // (SELECT * ... WHERE org_id=$1 ORDER BY score DESC / created_at DESC) et listees dans
    // init-rls-migration.ts, mais aucun CREATE TABLE n'existait : relation absente (HTTP 500).
    // Additif et idempotent, hors du bloc v3 (jamais rejoue sur une base deja migree).
    await run(client, `
      CREATE TABLE IF NOT EXISTS local_opportunities (
        id               TEXT        PRIMARY KEY DEFAULT gen_random_uuid()::text,
        org_id           TEXT        NOT NULL DEFAULT 'default',
        location_id      TEXT,
        keyword          TEXT,
        title            TEXT        NOT NULL DEFAULT '',
        description      TEXT,
        opportunity_type TEXT        NOT NULL DEFAULT 'general',
        score            INTEGER     NOT NULL DEFAULT 0,
        status           TEXT        NOT NULL DEFAULT 'open',
        data             JSONB       NOT NULL DEFAULT '{}',
        created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await run(client, `CREATE INDEX IF NOT EXISTS local_opportunities_org_score_idx ON local_opportunities(org_id, score DESC)`);
    await applyTenantRls("local_opportunities");
    await run(client, `
      CREATE TABLE IF NOT EXISTS local_visibility_scores (
        id          TEXT        PRIMARY KEY DEFAULT gen_random_uuid()::text,
        org_id      TEXT        NOT NULL DEFAULT 'default',
        location_id TEXT,
        heatmap_id  TEXT,
        keyword     TEXT,
        score       INTEGER     NOT NULL DEFAULT 0,
        avg_rank    REAL,
        coverage    REAL,
        details     JSONB       NOT NULL DEFAULT '{}',
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await run(client, `CREATE INDEX IF NOT EXISTS local_visibility_scores_org_idx ON local_visibility_scores(org_id, created_at DESC)`);
    await applyTenantRls("local_visibility_scores");

    // Enterprise Permissions : couleur des roles personnalises. Hors du bloc
    // migre (deja applique en production) ; la table peut ne pas exister encore
    // sur une base neuve, ou le bloc v3 ajoute la colonne lui-meme.
    await run(client, `
      DO $$ BEGIN
        IF to_regclass('public.roles') IS NOT NULL THEN
          ALTER TABLE roles ADD COLUMN IF NOT EXISTS color TEXT;
        END IF;
      END $$
    `);

    // ── Add-ons du lot 1 : tables additives et idempotentes ───────────────────
    // Hors du bloc `missing-production-tables-v3` : ce bloc est enregistre dans
    // schema_migrations et n'est jamais rejoue sur une base de production deja
    // migree. Ici tout s'execute a chaque migration (CREATE ... IF NOT EXISTS).
    // Tables vides et inoffensives tant que l'add-on n'est pas vendu.
    // [lot1:organicCampaignTracker]
    await run(client, `
      CREATE TABLE IF NOT EXISTS organic_campaign_goals (
        id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL,
        keyword TEXT NOT NULL,
        target_position REAL NOT NULL CHECK (target_position > 0),
        minimum_clicks INTEGER NOT NULL CHECK (minimum_clicks >= 0),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (org_id, keyword)
      )
    `);
    await run(client, `CREATE INDEX IF NOT EXISTS organic_campaign_goals_org_idx ON organic_campaign_goals(org_id)`);
    await applyTenantRls("organic_campaign_goals");

    // [lot1:technicalSeoFixVerification]
    await run(client, `
      CREATE TABLE IF NOT EXISTS technical_seo_fix_verifications (
        id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL,
        url TEXT NOT NULL,
        before_audit_id TEXT NOT NULL,
        after_audit_id TEXT NOT NULL,
        before_issue_count INTEGER NOT NULL,
        after_issue_count INTEGER NOT NULL,
        status TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (org_id, before_audit_id, after_audit_id)
      )
    `);
    await run(client, `CREATE INDEX IF NOT EXISTS technical_seo_fix_verifications_org_created_idx ON technical_seo_fix_verifications(org_id, created_at DESC)`);
    await applyTenantRls("technical_seo_fix_verifications");

    // [lot1:seoChangeImpact]
    await run(client, `
      CREATE TABLE IF NOT EXISTS seo_change_impact_settings (
        org_id TEXT PRIMARY KEY,
        settings JSONB NOT NULL DEFAULT '{"lookbackDays":30,"minimumScoreChange":0}'::jsonb,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await applyTenantRls("seo_change_impact_settings");

    // [lot1:conversionOpportunityEngine]
    await run(client, `
      CREATE TABLE IF NOT EXISTS conversion_opportunity_settings (
        org_id TEXT PRIMARY KEY,
        settings JSONB NOT NULL DEFAULT '{}'::jsonb,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await applyTenantRls("conversion_opportunity_settings");

    // ── Add-ons du lot 2 : tables additives et idempotentes (hors bloc v3, comme le lot 1) ──
    // [lot2:agencyPortfolioPriorities]
    await run(client, `
      CREATE TABLE IF NOT EXISTS agency_portfolio_priority_settings (
        org_id TEXT PRIMARY KEY,
        settings JSONB NOT NULL DEFAULT '{"priorityWeights":{}}'::jsonb,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await run(client, `CREATE INDEX IF NOT EXISTS agency_portfolio_priority_settings_updated_idx ON agency_portfolio_priority_settings(updated_at)`);
    await applyTenantRls("agency_portfolio_priority_settings");

    // [lot2:localLandingOpportunities]
    await run(client, `
      CREATE TABLE IF NOT EXISTS local_landing_opportunity_settings (
        org_id TEXT PRIMARY KEY,
        settings JSONB NOT NULL DEFAULT '{"services":[],"locations":[],"minimumImpressions":10,"maximumPosition":30}'::jsonb,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await applyTenantRls("local_landing_opportunity_settings");

    // [lot2:localPresenceOptimizer]
    await run(client, `
      CREATE TABLE IF NOT EXISTS local_presence_settings (
        org_id TEXT PRIMARY KEY,
        settings JSONB NOT NULL DEFAULT '{}'::jsonb,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await applyTenantRls("local_presence_settings");

    // [lot2:gbpPerformanceLeads]
    await run(client, `
      CREATE TABLE IF NOT EXISTS gbp_performance_settings (
        org_id TEXT PRIMARY KEY,
        settings JSONB NOT NULL DEFAULT '{"locationId":null,"periodDays":30,"goals":{},"alertDropPercent":20}'::jsonb,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await applyTenantRls("gbp_performance_settings");

    if (!await hasMigration("missing-production-tables-v3")) {
      // Supersede v1 and v2 (v2 had wrong schemas + FORCE RLS for raw-pool services)
      await run(client, `DELETE FROM schema_migrations WHERE migration_id IN ('missing-production-tables-v1','missing-production-tables-v2')`);

      // ── P0-4 : github_connections — exact schema from github-service.ts ─────
      // The service does: INSERT (org_id, github_user_id[number], login, name,
      // email, avatar_url, access_token, scope, connected_at) … ON CONFLICT (org_id)
      // DO UPDATE. Therefore: org_id TEXT UNIQUE (one connection per org),
      // github_user_id BIGINT (GitHub API returns numeric IDs).
      //
      // Approach: CREATE TABLE IF NOT EXISTS for fresh installs.
      // For existing tables with wrong column types, use safe in-place ALTER rather
      // than DROP TABLE which would destroy production OAuth connections.
      await run(client, `
        CREATE TABLE IF NOT EXISTS github_connections (
          id             BIGSERIAL   PRIMARY KEY,
          org_id         TEXT        NOT NULL UNIQUE DEFAULT 'default',
          github_user_id BIGINT      NOT NULL DEFAULT 0,
          login          TEXT,
          name           TEXT,
          email          TEXT,
          avatar_url     TEXT,
          access_token   TEXT,
          scope          TEXT,
          connected_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at     TIMESTAMPTZ
        )
      `);
      // Safe in-place repair: if org_id is UUID, cast to TEXT preserving data.
      await run(client, `
        DO $$ BEGIN
          IF EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_schema='public' AND table_name='github_connections'
              AND column_name='org_id' AND data_type='uuid'
          ) THEN
            ALTER TABLE github_connections
              ALTER COLUMN org_id TYPE TEXT USING org_id::text;
          END IF;
        END $$
      `);
      // If github_user_id is TEXT, cast to BIGINT; rows where cast fails default to 0.
      await run(client, `
        DO $$ BEGIN
          IF EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_schema='public' AND table_name='github_connections'
              AND column_name='github_user_id' AND data_type='text'
          ) THEN
            ALTER TABLE github_connections
              ALTER COLUMN github_user_id TYPE BIGINT
                USING CASE WHEN github_user_id ~ '^[0-9]+$'
                           THEN github_user_id::BIGINT ELSE 0 END;
          END IF;
        END $$
      `);
      await run(client, `CREATE INDEX IF NOT EXISTS github_connections_org_idx ON github_connections(org_id)`);
      await applyTenantRls("github_connections");

      // ── permission_logs ─────────────────────────────────────────────────────
      await run(client, `
        CREATE TABLE IF NOT EXISTS permission_logs (
          id         TEXT        PRIMARY KEY,
          org_id     TEXT        NOT NULL DEFAULT 'default',
          user_id    TEXT,
          resource   TEXT        NOT NULL DEFAULT '',
          action     TEXT        NOT NULL DEFAULT '',
          allowed    BOOLEAN     NOT NULL DEFAULT false,
          reason     TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await run(client, `CREATE INDEX IF NOT EXISTS permission_logs_org_idx ON permission_logs(org_id, created_at DESC)`);
      await applyTenantRls("permission_logs");

      // ── report_templates ────────────────────────────────────────────────────
      await run(client, `
        CREATE TABLE IF NOT EXISTS report_templates (
          id                       TEXT        PRIMARY KEY,
          org_id                   TEXT        NOT NULL DEFAULT 'default',
          name                     TEXT        NOT NULL DEFAULT '',
          logo_url                 TEXT,
          primary_color            TEXT,
          secondary_color          TEXT,
          font                     TEXT,
          footer_text              TEXT,
          header_text              TEXT,
          hide_flowpoint_branding  BOOLEAN     NOT NULL DEFAULT false,
          is_default               BOOLEAN     NOT NULL DEFAULT false,
          created_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at               TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await run(client, `CREATE INDEX IF NOT EXISTS report_templates_org_idx ON report_templates(org_id)`);
      await applyTenantRls("report_templates");

      // ── google_reviews ──────────────────────────────────────────────────────
      await run(client, `
        CREATE TABLE IF NOT EXISTS google_reviews (
          id                TEXT        PRIMARY KEY,
          org_id            TEXT        NOT NULL DEFAULT 'default',
          location_id       TEXT,
          review_id         TEXT        NOT NULL DEFAULT '',
          reviewer_name     TEXT,
          reviewer_photo    TEXT,
          rating            INTEGER,
          comment           TEXT,
          create_time       TEXT,
          update_time       TEXT,
          owner_reply       TEXT,
          reply_comment     TEXT,
          reply_updated_at  TIMESTAMPTZ
        )
      `);
      await run(client, `CREATE UNIQUE INDEX IF NOT EXISTS google_reviews_review_org_idx ON google_reviews(review_id, org_id)`);
      await run(client, `CREATE INDEX IF NOT EXISTS google_reviews_org_loc_idx ON google_reviews(org_id, location_id)`);
      await applyTenantRls("google_reviews");

      // ── gbp_profiles — queried by overview-service.ts and client-mode-service.ts ─
      // Populated by GBP sync (google-service.ts). Contains aggregate review stats
      // and profile completion percentage per org (one row per org, upserted on sync).
      await run(client, `
        CREATE TABLE IF NOT EXISTS gbp_profiles (
          id               TEXT        PRIMARY KEY DEFAULT gen_random_uuid()::text,
          org_id           TEXT        NOT NULL DEFAULT 'default',
          location_id      TEXT,
          location_name    TEXT,
          avg_rating       REAL,
          review_count     INTEGER     NOT NULL DEFAULT 0,
          unanswered_count INTEGER     NOT NULL DEFAULT 0,
          completion_pct   REAL,
          updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await run(client, `CREATE UNIQUE INDEX IF NOT EXISTS gbp_profiles_org_idx ON gbp_profiles(org_id)`);
      await applyTenantRls("gbp_profiles");

      // ── gbp_posts — GBP post drafts, scheduling, and provider receipt ─────────
      await run(client, `
        CREATE TABLE IF NOT EXISTS gbp_posts (
          id             TEXT        PRIMARY KEY,
          org_id         TEXT        NOT NULL DEFAULT 'default',
          location_id    TEXT,
          location_name  TEXT,
          post_type      TEXT        NOT NULL DEFAULT 'STANDARD',
          title          TEXT,
          content        TEXT        NOT NULL DEFAULT '',
          cta_type       TEXT,
          cta_url        TEXT,
          media_urls     JSONB       NOT NULL DEFAULT '[]',
          event_title    TEXT,
          event_start    TIMESTAMPTZ,
          event_end      TIMESTAMPTZ,
          offer_code     TEXT,
           offer_terms    TEXT,
          status         TEXT        NOT NULL DEFAULT 'draft',
          scheduled_at   TIMESTAMPTZ,
           approved_at    TIMESTAMPTZ,
          published_at   TIMESTAMPTZ,
          google_post_id TEXT,
          seo_keywords   JSONB       NOT NULL DEFAULT '[]',
           generation_options JSONB   NOT NULL DEFAULT '{}',
          ai_generated   BOOLEAN     NOT NULL DEFAULT false,
          views          INTEGER     NOT NULL DEFAULT 0,
          clicks         INTEGER     NOT NULL DEFAULT 0,
          calls          INTEGER     NOT NULL DEFAULT 0,
          created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await run(client, `CREATE INDEX IF NOT EXISTS gbp_posts_org_idx ON gbp_posts(org_id, created_at DESC)`);
      // D-01 : raison explicite d'un échec de publication (code stable + message affichable en UI).
      await run(client, `ALTER TABLE gbp_posts ADD COLUMN IF NOT EXISTS last_error_code TEXT`);
      await run(client, `ALTER TABLE gbp_posts ADD COLUMN IF NOT EXISTS last_error_message TEXT`);
      // Planificateur : lecture des posts programmés échus.
      await run(client, `CREATE INDEX IF NOT EXISTS gbp_posts_due_idx ON gbp_posts(scheduled_at) WHERE status = 'scheduled'`);
      await applyTenantRls("gbp_posts");

      // ── dataforseo_quota (composite PK; no surrogate id) ────────────────────
      await run(client, `
        CREATE TABLE IF NOT EXISTS dataforseo_quota (
          org_id        TEXT    NOT NULL DEFAULT 'default',
          date          DATE    NOT NULL DEFAULT CURRENT_DATE,
          requests_used INTEGER NOT NULL DEFAULT 0,
          created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          PRIMARY KEY (org_id, date)
        )
      `);
      await applyTenantRls("dataforseo_quota");
      await applyTenantRls("ai_market_reports");

      // ── roles ───────────────────────────────────────────────────────────────
      await run(client, `
        CREATE TABLE IF NOT EXISTS roles (
          id          TEXT        PRIMARY KEY,
          org_id      TEXT        NOT NULL DEFAULT 'default',
          name        TEXT        NOT NULL DEFAULT '',
          description TEXT,
          is_system   BOOLEAN     NOT NULL DEFAULT false,
          permissions JSONB       NOT NULL DEFAULT '[]',
          created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await run(client, `ALTER TABLE roles ADD COLUMN IF NOT EXISTS color TEXT`);
      await run(client, `CREATE INDEX IF NOT EXISTS roles_org_idx ON roles(org_id)`);
      await applyTenantRls("roles");

      // ── gsc_sites — gsc-service.ts discover INSERT uses permission_level ──────
      await run(client, `
        CREATE TABLE IF NOT EXISTS gsc_sites (
          id               TEXT        PRIMARY KEY,
          org_id           TEXT        NOT NULL DEFAULT 'default',
          site_url         TEXT        NOT NULL DEFAULT '',
          display_name     TEXT,
          permission_level TEXT,
          is_active        BOOLEAN     NOT NULL DEFAULT true,
          created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await run(client, `CREATE UNIQUE INDEX IF NOT EXISTS gsc_sites_org_url_idx ON gsc_sites(org_id, site_url)`);
      await applyTenantRls("gsc_sites");

      // ── gsc_keyword_data — written by gsc-service.ts syncGSCData ─────────────
      await run(client, `
        CREATE TABLE IF NOT EXISTS gsc_keyword_data (
          id          TEXT        PRIMARY KEY DEFAULT gen_random_uuid()::text,
          org_id      TEXT        NOT NULL DEFAULT 'default',
          keyword     TEXT        NOT NULL DEFAULT '',
          date        TEXT        NOT NULL DEFAULT '',
          impressions INTEGER     NOT NULL DEFAULT 0,
          clicks      INTEGER     NOT NULL DEFAULT 0,
          ctr         REAL        NOT NULL DEFAULT 0,
          position    REAL        NOT NULL DEFAULT 0,
          created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await run(client, `CREATE UNIQUE INDEX IF NOT EXISTS gsc_keyword_data_org_kw_date_idx ON gsc_keyword_data(org_id, keyword, date)`);
      await run(client, `CREATE INDEX IF NOT EXISTS gsc_keyword_data_org_idx ON gsc_keyword_data(org_id)`);
      await applyTenantRls("gsc_keyword_data");

      // ── gsc_page_data — written by gsc-service.ts syncGSCData ─────────────────
      await run(client, `
        CREATE TABLE IF NOT EXISTS gsc_page_data (
          id          TEXT        PRIMARY KEY DEFAULT gen_random_uuid()::text,
          org_id      TEXT        NOT NULL DEFAULT 'default',
          page        TEXT        NOT NULL DEFAULT '',
          date        TEXT        NOT NULL DEFAULT '',
          impressions INTEGER     NOT NULL DEFAULT 0,
          clicks      INTEGER     NOT NULL DEFAULT 0,
          ctr         REAL        NOT NULL DEFAULT 0,
          position    REAL        NOT NULL DEFAULT 0,
          created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await run(client, `CREATE UNIQUE INDEX IF NOT EXISTS gsc_page_data_org_page_date_idx ON gsc_page_data(org_id, page, date)`);
      await run(client, `CREATE INDEX IF NOT EXISTS gsc_page_data_org_idx ON gsc_page_data(org_id)`);
      await applyTenantRls("gsc_page_data");

      // ── gsc_sync_logs — written by gsc-service.ts after each sync ─────────────
      await run(client, `
        CREATE TABLE IF NOT EXISTS gsc_sync_logs (
          id          TEXT        PRIMARY KEY DEFAULT gen_random_uuid()::text,
          org_id      TEXT        NOT NULL DEFAULT 'default',
          site_url    TEXT        NOT NULL DEFAULT '',
          rows_synced INTEGER     NOT NULL DEFAULT 0,
          synced_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await run(client, `CREATE INDEX IF NOT EXISTS gsc_sync_logs_org_idx ON gsc_sync_logs(org_id)`);
      await applyTenantRls("gsc_sync_logs");

      // GSC OAuth credentials and one-time state are isolated from google_tokens
      // (the shared GBP/GA4 connection). Schema is idempotent; never run against
      // production without explicit database-isolation approval.
      await run(client, `
        CREATE TABLE IF NOT EXISTS gsc_oauth_states (
          state_hash TEXT PRIMARY KEY,
          org_id TEXT NOT NULL,
          expires_at TIMESTAMPTZ NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await run(client, `CREATE INDEX IF NOT EXISTS gsc_oauth_states_expiry_idx ON gsc_oauth_states(expires_at)`);
      await applyTenantRls("gsc_oauth_states");
      await run(client, `
        CREATE TABLE IF NOT EXISTS gsc_oauth_tokens (
          org_id TEXT PRIMARY KEY,
          property_url TEXT NOT NULL,
          account_email TEXT NOT NULL,
          access_token TEXT NOT NULL,
          refresh_token TEXT NOT NULL,
          expires_at TIMESTAMPTZ NOT NULL,
          scopes JSONB NOT NULL DEFAULT '[]'::jsonb,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await applyTenantRls("gsc_oauth_tokens");

      // ── reviews ─────────────────────────────────────────────────────────────
      await run(client, `
        CREATE TABLE IF NOT EXISTS reviews (
          id         TEXT        PRIMARY KEY,
          org_id     TEXT        NOT NULL DEFAULT 'default',
          author     TEXT,
          rating     INTEGER,
          text       TEXT,
          sentiment  TEXT,
          platform   TEXT        NOT NULL DEFAULT 'google',
          replied    BOOLEAN     NOT NULL DEFAULT false,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await run(client, `CREATE INDEX IF NOT EXISTS reviews_org_idx ON reviews(org_id, created_at DESC)`);
      await applyTenantRls("reviews");

      // ── crm_sync_logs — crm-service.ts uses records_processed/created/failed ─
      await run(client, `
        CREATE TABLE IF NOT EXISTS crm_sync_logs (
          id                  TEXT        PRIMARY KEY,
          org_id              TEXT        NOT NULL DEFAULT 'default',
          crm_integration_id  TEXT,
          provider            TEXT,
          direction           TEXT        NOT NULL DEFAULT 'import',
          entity_type         TEXT,
          status              TEXT        NOT NULL DEFAULT 'pending',
          count               INTEGER     NOT NULL DEFAULT 0,
          records_processed   INTEGER     NOT NULL DEFAULT 0,
          records_created     INTEGER     NOT NULL DEFAULT 0,
          records_updated     INTEGER     NOT NULL DEFAULT 0,
          records_failed      INTEGER     NOT NULL DEFAULT 0,
          duration_ms         INTEGER,
          error               TEXT,
          started_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          completed_at        TIMESTAMPTZ
        )
      `);
      await run(client, `CREATE INDEX IF NOT EXISTS crm_sync_logs_org_idx ON crm_sync_logs(org_id, started_at DESC)`);
      await applyTenantRls("crm_sync_logs");

      // ── automation_templates — schema derived from production DB inspection ───
      // integrations-service.ts queries: active=true ORDER BY popularity DESC
      // NOT NULL cols that need defaults: platform, category, trigger_event, action_type
      await run(client, `
        CREATE TABLE IF NOT EXISTS automation_templates (
          id              TEXT        PRIMARY KEY,
          org_id          TEXT        NOT NULL DEFAULT 'default',
          name            TEXT        NOT NULL DEFAULT '',
          description     TEXT,
          platform        TEXT        NOT NULL DEFAULT 'custom',
          category        TEXT        NOT NULL DEFAULT 'general',
          trigger_event   TEXT        NOT NULL DEFAULT '',
          action_type     TEXT        NOT NULL DEFAULT '',
          config_template JSONB                DEFAULT '{}',
          icon            TEXT                 DEFAULT '⚡',
          color           TEXT                 DEFAULT '#2563EB',
          popularity      INTEGER              DEFAULT 0,
          plan_required   TEXT                 DEFAULT 'Standard',
          active          BOOLEAN              DEFAULT true,
          created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await run(client, `CREATE INDEX IF NOT EXISTS automation_templates_org_idx ON automation_templates(org_id)`);
      await applyTenantRls("automation_templates");

      // ── local_heatmaps — local-maps-service.ts INSERT columns ────────────────
      await run(client, `
        CREATE TABLE IF NOT EXISTS local_heatmaps (
          id          TEXT        PRIMARY KEY,
          org_id      TEXT        NOT NULL DEFAULT 'default',
          location_id TEXT,
          name        TEXT,
          keyword     TEXT,
          center_lat  REAL,
          center_lng  REAL,
          lat         REAL,
          lng         REAL,
          radius_km   REAL,
          grid_size   INTEGER     NOT NULL DEFAULT 5,
          status      TEXT        NOT NULL DEFAULT 'pending',
          results     JSONB       NOT NULL DEFAULT '[]',
          created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await run(client, `CREATE INDEX IF NOT EXISTS local_heatmaps_org_idx ON local_heatmaps(org_id, created_at DESC)`);
      await applyTenantRls("local_heatmaps");

      // ── competitor_map_results — real DataForSEO Maps discoveries ───────────
      await run(client, `
        CREATE TABLE IF NOT EXISTS competitor_map_results (
          id TEXT PRIMARY KEY, org_id TEXT NOT NULL DEFAULT 'default',
          keyword TEXT NOT NULL, location TEXT NOT NULL, place_id TEXT NOT NULL,
          name TEXT NOT NULL, address TEXT, category TEXT, rating REAL,
          review_count INTEGER NOT NULL DEFAULT 0, rank INTEGER,
          photo_url TEXT, authority_score INTEGER NOT NULL DEFAULT 0,
          source TEXT NOT NULL DEFAULT 'dataforseo_maps', fetched_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          UNIQUE(org_id, keyword, location, place_id)
        )
      `);
      await run(client, `CREATE INDEX IF NOT EXISTS competitor_map_results_org_idx ON competitor_map_results(org_id, fetched_at DESC)`);
      await applyTenantRls("competitor_map_results");

      // ── login_audits — sso-service.ts INSERT uses method, failure_reason ─────
      await run(client, `
        CREATE TABLE IF NOT EXISTS login_audits (
          id             TEXT        PRIMARY KEY,
          org_id         TEXT        NOT NULL DEFAULT 'default',
          user_id        TEXT,
          email          TEXT,
          action         TEXT        NOT NULL DEFAULT 'login',
          method         TEXT,
          ip             TEXT,
          user_agent     TEXT,
          success        BOOLEAN     NOT NULL DEFAULT true,
          failure_reason TEXT,
          created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await run(client, `CREATE INDEX IF NOT EXISTS login_audits_org_idx ON login_audits(org_id, created_at DESC)`);
      await run(client, `CREATE INDEX IF NOT EXISTS login_audits_email_idx ON login_audits(email)`);
      await applyTenantRls("login_audits");

      // ── crm_integrations — crm-service.ts INSERT/UPDATE columns ─────────────
      await run(client, `
        CREATE TABLE IF NOT EXISTS crm_integrations (
          id                TEXT        PRIMARY KEY,
          org_id            TEXT        NOT NULL DEFAULT 'default',
          provider          TEXT        NOT NULL DEFAULT '',
          name              TEXT,
          status            TEXT        NOT NULL DEFAULT 'active',
          access_token      TEXT,
          refresh_token     TEXT,
          token_expires_at  TIMESTAMPTZ,
          portal_id         TEXT,
          scope             TEXT,
          instance_url      TEXT,
          metadata          JSONB       NOT NULL DEFAULT '{}',
          last_sync_at      TIMESTAMPTZ,
          last_sync_status  TEXT,
          synced_contacts   INTEGER     NOT NULL DEFAULT 0,
          connected_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await run(client, `CREATE UNIQUE INDEX IF NOT EXISTS crm_integrations_org_provider_idx ON crm_integrations(org_id, provider)`);
      await applyTenantRls("crm_integrations");

      // ── CRM : etat OAuth (usage unique), contacts synchronises, evenements webhook dedupliques ──
      await run(client, `
        CREATE TABLE IF NOT EXISTS crm_oauth_states (
          state_hash TEXT        PRIMARY KEY,
          org_id     TEXT        NOT NULL,
          provider   TEXT        NOT NULL,
          expires_at TIMESTAMPTZ NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await run(client, `CREATE INDEX IF NOT EXISTS crm_oauth_states_expiry_idx ON crm_oauth_states(expires_at)`);
      await applyTenantRls("crm_oauth_states");
      await run(client, `
        CREATE TABLE IF NOT EXISTS crm_contacts (
          id                  TEXT        PRIMARY KEY,
          org_id              TEXT        NOT NULL DEFAULT 'default',
          provider            TEXT        NOT NULL DEFAULT '',
          external_id         TEXT        NOT NULL DEFAULT '',
          name                TEXT,
          email               TEXT,
          phone               TEXT,
          status              TEXT,
          source              TEXT,
          external_updated_at TEXT,
          synced_at           TIMESTAMPTZ,
          created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await run(client, `CREATE UNIQUE INDEX IF NOT EXISTS crm_contacts_org_provider_ext_idx ON crm_contacts(org_id, provider, external_id)`);
      await run(client, `CREATE INDEX IF NOT EXISTS crm_contacts_org_created_idx ON crm_contacts(org_id, created_at DESC)`);
      await applyTenantRls("crm_contacts");
      // Une seule synchronisation `running` par integration (verrou sans course).
      await run(client, `CREATE UNIQUE INDEX IF NOT EXISTS crm_sync_logs_one_running_idx ON crm_sync_logs(crm_integration_id) WHERE status = 'running'`);
      await run(client, `
        CREATE TABLE IF NOT EXISTS crm_webhook_events (
          provider    TEXT        NOT NULL,
          event_id    TEXT        NOT NULL,
          org_id      TEXT        NOT NULL DEFAULT 'default',
          received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          PRIMARY KEY (provider, event_id)
        )
      `);
      await applyTenantRls("crm_webhook_events");

      // ── google_locations ────────────────────────────────────────────────────
      await run(client, `
        CREATE TABLE IF NOT EXISTS google_locations (
          id              TEXT        PRIMARY KEY,
          org_id          TEXT        NOT NULL DEFAULT 'default',
          location_id     TEXT,
          name            TEXT        NOT NULL DEFAULT '',
          primary_category TEXT,
          rating          REAL,
          reviews_count   INTEGER     NOT NULL DEFAULT 0,
          phone           TEXT,
          website         TEXT,
          lat             REAL,
          lng             REAL,
          raw_data        JSONB       NOT NULL DEFAULT '{}',
          last_sync_at    TIMESTAMPTZ
        )
      `);
      await run(client, `CREATE INDEX IF NOT EXISTS google_locations_org_idx ON google_locations(org_id)`);
      await applyTenantRls("google_locations");

      // ── GBP Performance & Leads configuration — per-organization settings ───
      await run(client, `
        CREATE TABLE IF NOT EXISTS gbp_performance_settings (
          org_id      TEXT        PRIMARY KEY,
          settings    JSONB       NOT NULL DEFAULT '{"locationId":null,"periodDays":30,"goals":{},"alertDropPercent":20}'::jsonb,
          updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await applyTenantRls("gbp_performance_settings");

      await run(client, `
        CREATE TABLE IF NOT EXISTS local_presence_settings (
          org_id TEXT PRIMARY KEY,
          settings JSONB NOT NULL DEFAULT '{}'::jsonb,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await applyTenantRls("local_presence_settings");

      await run(client, `
        CREATE TABLE IF NOT EXISTS local_landing_opportunity_settings (
          org_id TEXT PRIMARY KEY,
          settings JSONB NOT NULL DEFAULT '{"services":[],"locations":[],"minimumImpressions":10,"maximumPosition":30}'::jsonb,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await applyTenantRls("local_landing_opportunity_settings");

      await run(client, `
        CREATE TABLE IF NOT EXISTS seo_change_impact_settings (
          org_id TEXT PRIMARY KEY,
          settings JSONB NOT NULL DEFAULT '{"lookbackDays":30,"minimumScoreChange":0}'::jsonb,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await applyTenantRls("seo_change_impact_settings");
      await run(client, `
        CREATE TABLE IF NOT EXISTS agency_portfolio_priority_settings (
          org_id TEXT PRIMARY KEY,
          settings JSONB NOT NULL DEFAULT '{"priorityWeights":{}}'::jsonb,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await run(client, `CREATE INDEX IF NOT EXISTS agency_portfolio_priority_settings_updated_idx ON agency_portfolio_priority_settings(updated_at)`);
      await applyTenantRls("agency_portfolio_priority_settings");
      await run(client, `
        CREATE TABLE IF NOT EXISTS technical_seo_fix_verifications (
          id TEXT PRIMARY KEY,
          org_id TEXT NOT NULL,
          url TEXT NOT NULL,
          before_audit_id TEXT NOT NULL,
          after_audit_id TEXT NOT NULL,
          before_issue_count INTEGER NOT NULL,
          after_issue_count INTEGER NOT NULL,
          status TEXT NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          UNIQUE (org_id, before_audit_id, after_audit_id)
        )
      `);
      await run(client, `CREATE INDEX IF NOT EXISTS technical_seo_fix_verifications_org_created_idx ON technical_seo_fix_verifications(org_id, created_at DESC)`);
      await applyTenantRls("technical_seo_fix_verifications");
      await run(client, `
        CREATE TABLE IF NOT EXISTS organic_campaign_goals (
          id TEXT PRIMARY KEY,
          org_id TEXT NOT NULL,
          keyword TEXT NOT NULL,
          target_position REAL NOT NULL CHECK (target_position > 0),
          minimum_clicks INTEGER NOT NULL CHECK (minimum_clicks >= 0),
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          UNIQUE (org_id, keyword)
        )
      `);
      await run(client, `CREATE INDEX IF NOT EXISTS organic_campaign_goals_org_idx ON organic_campaign_goals(org_id)`);
      await applyTenantRls("organic_campaign_goals");

      // ── org_auth_config — sso-service.ts ON CONFLICT(org_id) uses these columns ─
      await run(client, `
        CREATE TABLE IF NOT EXISTS org_auth_config (
          id                TEXT        PRIMARY KEY,
          org_id            TEXT        NOT NULL UNIQUE DEFAULT 'default',
          provider          TEXT,
          client_id         TEXT,
          client_secret     TEXT,
          metadata_url      TEXT,
          enabled           BOOLEAN     NOT NULL DEFAULT false,
          sso_required      BOOLEAN     NOT NULL DEFAULT false,
          allow_magic_link  BOOLEAN     NOT NULL DEFAULT true,
          allow_password    BOOLEAN     NOT NULL DEFAULT true,
          session_ttl_hours INTEGER     NOT NULL DEFAULT 24,
          mfa_enabled       BOOLEAN     NOT NULL DEFAULT false,
          allowed_domains   TEXT[]      NOT NULL DEFAULT '{}',
          created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await applyTenantRls("org_auth_config");

      // ── google_accounts ─────────────────────────────────────────────────────
      await run(client, `
        CREATE TABLE IF NOT EXISTS google_accounts (
          id            TEXT        PRIMARY KEY,
          org_id        TEXT        NOT NULL UNIQUE DEFAULT 'default',
          google_id     TEXT,
          email         TEXT,
          access_token  TEXT,
          refresh_token TEXT,
          token_expiry  TIMESTAMPTZ,
          scopes        JSONB       NOT NULL DEFAULT '[]',
          connected_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at    TIMESTAMPTZ
        )
      `);
      await applyTenantRls("google_accounts");

      // ── sso_providers — sso-service.ts uses: type,name,client_id,issuer,default_role ─
      await run(client, `
        CREATE TABLE IF NOT EXISTS sso_providers (
          id           TEXT        PRIMARY KEY,
          org_id       TEXT        NOT NULL DEFAULT 'default',
          type         TEXT        NOT NULL DEFAULT 'saml',
          name         TEXT,
          client_id    TEXT,
          issuer       TEXT,
          enabled      BOOLEAN     NOT NULL DEFAULT true,
          default_role TEXT        NOT NULL DEFAULT 'member',
          created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      // Reconciliation de la colonne legacy `provider`.
      // migrations/002_dashboard_tables.sql cree sso_providers avec
      // `provider TEXT NOT NULL` — un schema anterieur au contrat actuel.
      // sso-service.ts insere (id, org_id, type, name, client_id, issuer,
      // enabled, default_role, created_at) et ne renseigne PAS `provider` :
      // sur toute base issue de ces migrations, la creation d'un fournisseur
      // SSO echoue en 23502 (verifie). La colonne et ses donnees sont
      // conservees ; seule la contrainte NOT NULL est levee.
      await run(client, `
        DO $$
        BEGIN
          IF EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = 'sso_providers'
              AND column_name = 'provider' AND is_nullable = 'NO'
          ) THEN
            ALTER TABLE public.sso_providers ALTER COLUMN provider DROP NOT NULL;
            RAISE NOTICE '[init-data-tables] sso_providers.provider : NOT NULL leve (colonne legacy conservee)';
          END IF;
        END $$
      `);
      await run(client, `CREATE INDEX IF NOT EXISTS sso_providers_org_idx ON sso_providers(org_id)`);
      await applyTenantRls("sso_providers");

      // ── ga4_properties — ga4-service.ts uses property_name; ON CONFLICT(org_id) ─
      await run(client, `
        CREATE TABLE IF NOT EXISTS ga4_properties (
          id            TEXT        PRIMARY KEY,
          org_id        TEXT        NOT NULL UNIQUE DEFAULT 'default',
          account_id    TEXT,
          property_id   TEXT        NOT NULL DEFAULT '',
          property_name TEXT,
          is_active     BOOLEAN     NOT NULL DEFAULT true,
          website_url   TEXT,
          created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await run(client, `CREATE UNIQUE INDEX IF NOT EXISTS ga4_properties_org_idx ON ga4_properties(org_id)`);
      await applyTenantRls("ga4_properties");

      // Verify all 19 tables exist, have RLS enabled, and have all 4 tenant policies
      // before recording the migration. run() swallows individual DDL errors; this
      // spot-check prevents permanently marking a partial migration as complete.
      const VERIFY_TABLES = [
        "github_connections","permission_logs","report_templates","google_reviews",
        "gbp_posts","dataforseo_quota","roles","gsc_sites","reviews","crm_sync_logs",
        "automation_templates","local_heatmaps","login_audits","crm_integrations",
        "google_locations","org_auth_config","google_accounts","sso_providers","ga4_properties",
      ];
      // Also spot-check required columns for the tables with the most critical schema fixes.
      const VERIFY_COLUMNS: Record<string, string[]> = {
        sso_providers:    ["type","name","client_id","issuer","default_role"],
        org_auth_config:  ["sso_required","allow_magic_link","allow_password","session_ttl_hours","mfa_enabled"],
        login_audits:     ["method","failure_reason"],
        ga4_properties:   ["property_name"],
        gsc_sites:        ["permission_level"],
        gbp_posts:        ["published_at","generation_options","offer_terms","approved_at"],
        local_heatmaps:   ["location_id","center_lat","radius_km","status"],
        crm_integrations: ["name","status","token_expires_at","portal_id","metadata"],
        crm_sync_logs:       ["records_processed","records_created","records_failed","duration_ms"],
        github_connections:  ["github_user_id","login","connected_at"],
        automation_templates:["active","popularity"],
      };
      const failures: string[] = [];
      for (const t of VERIFY_TABLES) {
        // Table existence
        const te = await client.query<{ e: boolean }>(
          `SELECT to_regclass($1) IS NOT NULL AS e`, [`public.${t}`]
        );
        if (!te.rows[0]?.e) { failures.push(`${t}:missing`); continue; }
        // RLS enabled (not FORCE — these tables use raw pool queries)
        const rlsr = await client.query<{ rls: boolean }>(
          `SELECT c.relrowsecurity AS rls FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'public' AND c.relname = $1`, [t]
        );
        if (!rlsr.rows[0]?.rls) failures.push(`${t}:rls_not_enabled`);
        // All 4 tenant policies
        const pr = await client.query<{ cnt: number }>(
          `SELECT COUNT(*)::int AS cnt FROM pg_policies
           WHERE schemaname='public' AND tablename=$1
             AND policyname LIKE 'tenant_%'`, [t]
        );
        if (Number(pr.rows[0]?.cnt) < 4) failures.push(`${t}:policies_${pr.rows[0]?.cnt}`);
        // Column spot-check
        const reqCols = VERIFY_COLUMNS[t];
        if (reqCols?.length) {
          const colr = await client.query<{ column_name: string }>(
            `SELECT column_name FROM information_schema.columns
             WHERE table_schema='public' AND table_name=$1`, [t]
          );
          const colSet = new Set(colr.rows.map((r: { column_name: string }) => r.column_name));
          for (const col of reqCols) {
            if (!colSet.has(col)) failures.push(`${t}:missing_col_${col}`);
          }
        }
      }
      if (failures.length > 0) {
        logger.warn({ failures }, "[init-data-tables] missing-production-tables-v3: verification failed — NOT recording, will retry on next boot");
      } else {
        await recordMigration("missing-production-tables-v3");
        logger.info("[init-data-tables] missing-production-tables-v3: 19 tables, RLS, policies, and columns verified ✓");
      }
    } else {
      logger.info("[init-data-tables] missing-production-tables-v3: already applied — skipping");
    }

    // GBP settings were added to the versioned block after some databases had
    // already recorded v3. Reconcile them here on full initialization; the
    // startup fast path runs the same helper directly from index.ts.
    await ensureGbpPerformanceSettingsSchema(client);
    // Replacement add-on tables were added to the versioned block after v3 was
    // already recorded on some databases (beta): reconcile them on every full init.
    await ensureReplacementAddonTables(client);

    // ── Self-heal: competitor_map_results ──────────────────────────────────────
    // This table was added to the missing-production-tables-v3 block AFTER some
    // deployments had already recorded v3 in schema_migrations, so the gated
    // CREATE was skipped forever on those DBs (prod 500 on GET
    // /api/local-maps/competitors). Always-run CREATE IF NOT EXISTS repairs it.
    await run(client, `
      CREATE TABLE IF NOT EXISTS competitor_map_results (
        id TEXT PRIMARY KEY, org_id TEXT NOT NULL DEFAULT 'default',
        keyword TEXT NOT NULL, location TEXT NOT NULL, place_id TEXT NOT NULL,
        name TEXT NOT NULL, address TEXT, category TEXT, rating REAL,
        review_count INTEGER NOT NULL DEFAULT 0, rank INTEGER,
        photo_url TEXT, authority_score INTEGER NOT NULL DEFAULT 0,
        source TEXT NOT NULL DEFAULT 'dataforseo_maps', fetched_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE(org_id, keyword, location, place_id)
      )
    `);
    await run(client, `CREATE INDEX IF NOT EXISTS competitor_map_results_org_idx ON competitor_map_results(org_id, fetched_at DESC)`);
    await run(client, `ALTER TABLE competitor_map_results ENABLE ROW LEVEL SECURITY`);
    await run(client, `ALTER TABLE competitor_map_results NO FORCE ROW LEVEL SECURITY`);

    // ── Self-healing column additions for tables created by v1/v2 migrations ──
    // These always run (idempotent ADD COLUMN IF NOT EXISTS) to repair existing
    // installs that had the old incomplete schemas from v1/v2 migrations.
    // automation_templates: self-heal all columns, including NOT NULL ones that
    // need backfill before the constraint can be enforced.
    await run(client, `ALTER TABLE automation_templates ADD COLUMN IF NOT EXISTS active         BOOLEAN DEFAULT true`);
    await run(client, `ALTER TABLE automation_templates ADD COLUMN IF NOT EXISTS popularity     INTEGER DEFAULT 0`);
    await run(client, `ALTER TABLE automation_templates ADD COLUMN IF NOT EXISTS platform       TEXT`);
    await run(client, `ALTER TABLE automation_templates ADD COLUMN IF NOT EXISTS trigger_event  TEXT`);
    await run(client, `ALTER TABLE automation_templates ADD COLUMN IF NOT EXISTS action_type    TEXT`);
    await run(client, `ALTER TABLE automation_templates ADD COLUMN IF NOT EXISTS config_template JSONB DEFAULT '{}'`);
    await run(client, `ALTER TABLE automation_templates ADD COLUMN IF NOT EXISTS icon           TEXT DEFAULT '⚡'`);
    await run(client, `ALTER TABLE automation_templates ADD COLUMN IF NOT EXISTS color          TEXT DEFAULT '#2563EB'`);
    await run(client, `ALTER TABLE automation_templates ADD COLUMN IF NOT EXISTS plan_required  TEXT DEFAULT 'Standard'`);
    // Backfill NULLs before setting NOT NULL + DEFAULT
    await run(client, `UPDATE automation_templates SET platform='custom'      WHERE platform      IS NULL`);
    await run(client, `UPDATE automation_templates SET trigger_event=''       WHERE trigger_event IS NULL`);
    await run(client, `UPDATE automation_templates SET action_type=''         WHERE action_type   IS NULL`);
    await run(client, `ALTER TABLE automation_templates ALTER COLUMN platform      SET DEFAULT 'custom'`);
    await run(client, `ALTER TABLE automation_templates ALTER COLUMN trigger_event SET DEFAULT ''`);
    await run(client, `ALTER TABLE automation_templates ALTER COLUMN action_type   SET DEFAULT ''`);
    // sso_providers: keep provider_type for historical fixtures/API clients and
    // add the current service columns. This self-heal must run even when the
    // missing-production-tables migration marker already exists.
    await run(client, `
      CREATE TABLE IF NOT EXISTS sso_providers (
        id            TEXT PRIMARY KEY,
        org_id        TEXT NOT NULL DEFAULT 'default',
        provider_type TEXT,
        type          TEXT NOT NULL DEFAULT 'saml',
        name          TEXT,
        client_id     TEXT,
        issuer        TEXT,
        enabled       BOOLEAN NOT NULL DEFAULT true,
        default_role  TEXT NOT NULL DEFAULT 'member',
        created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await run(client, `CREATE INDEX IF NOT EXISTS sso_providers_org_idx ON sso_providers(org_id)`);
    await applyTenantRls("sso_providers");
    await run(client, `ALTER TABLE sso_providers ADD COLUMN IF NOT EXISTS type         TEXT NOT NULL DEFAULT 'saml'`);
    await run(client, `ALTER TABLE sso_providers ADD COLUMN IF NOT EXISTS provider_type TEXT`);
    await run(client, `ALTER TABLE sso_providers ADD COLUMN IF NOT EXISTS name         TEXT`);
    await run(client, `ALTER TABLE sso_providers ADD COLUMN IF NOT EXISTS client_id    TEXT`);
    await run(client, `ALTER TABLE sso_providers ADD COLUMN IF NOT EXISTS issuer       TEXT`);
    await run(client, `ALTER TABLE sso_providers ADD COLUMN IF NOT EXISTS default_role TEXT NOT NULL DEFAULT 'member'`);
    // org_auth_config: new SSO config columns
    await run(client, `ALTER TABLE org_auth_config ADD COLUMN IF NOT EXISTS sso_required      BOOLEAN NOT NULL DEFAULT false`);
    await run(client, `ALTER TABLE org_auth_config ADD COLUMN IF NOT EXISTS allow_magic_link  BOOLEAN NOT NULL DEFAULT true`);
    await run(client, `ALTER TABLE org_auth_config ADD COLUMN IF NOT EXISTS allow_password    BOOLEAN NOT NULL DEFAULT true`);
    await run(client, `ALTER TABLE org_auth_config ADD COLUMN IF NOT EXISTS session_ttl_hours INTEGER NOT NULL DEFAULT 24`);
    await run(client, `ALTER TABLE org_auth_config ADD COLUMN IF NOT EXISTS mfa_enabled       BOOLEAN NOT NULL DEFAULT false`);
    await run(client, `ALTER TABLE org_auth_config ADD COLUMN IF NOT EXISTS allowed_domains   TEXT[]  NOT NULL DEFAULT '{}'`);
    // login_audits: method + failure_reason
    await run(client, `ALTER TABLE login_audits ADD COLUMN IF NOT EXISTS method         TEXT`);
    await run(client, `ALTER TABLE login_audits ADD COLUMN IF NOT EXISTS failure_reason TEXT`);
    // ga4_properties: property_name (service uses instead of display_name) + UNIQUE(org_id) for ON CONFLICT
    await run(client, `ALTER TABLE ga4_properties ADD COLUMN IF NOT EXISTS property_name TEXT`);
    await run(client, `CREATE UNIQUE INDEX IF NOT EXISTS ga4_properties_org_idx ON ga4_properties(org_id)`);
    // google_product_connections: ensure table exists + RLS (for installs created before this migration)
    await run(client, `
      CREATE TABLE IF NOT EXISTS google_product_connections (
        org_id     TEXT        NOT NULL,
        product    TEXT        NOT NULL,
        connected  BOOLEAN     NOT NULL DEFAULT true,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (org_id, product)
      )
    `);
    await run(client, `ALTER TABLE google_product_connections ENABLE ROW LEVEL SECURITY`);
    await run(client, `ALTER TABLE google_product_connections FORCE ROW LEVEL SECURITY`);
    await run(client, `
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='google_product_connections' AND policyname='tenant_select') THEN
          CREATE POLICY tenant_select ON google_product_connections FOR SELECT TO PUBLIC
            USING (org_id = current_setting('app.current_org_id', true));
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='google_product_connections' AND policyname='tenant_insert') THEN
          CREATE POLICY tenant_insert ON google_product_connections FOR INSERT TO PUBLIC
            WITH CHECK (org_id = current_setting('app.current_org_id', true));
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='google_product_connections' AND policyname='tenant_update') THEN
          CREATE POLICY tenant_update ON google_product_connections FOR UPDATE TO PUBLIC
            USING (org_id = current_setting('app.current_org_id', true));
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename='google_product_connections' AND policyname='tenant_delete') THEN
          CREATE POLICY tenant_delete ON google_product_connections FOR DELETE TO PUBLIC
            USING (org_id = current_setting('app.current_org_id', true));
        END IF;
      END $$
    `);
    // gsc_sites: permission_level
    await run(client, `ALTER TABLE gsc_sites ADD COLUMN IF NOT EXISTS permission_level TEXT`);
    // gbp_posts: published_at
    await run(client, `ALTER TABLE gbp_posts ADD COLUMN IF NOT EXISTS published_at TIMESTAMPTZ`);
    await run(client, `ALTER TABLE gbp_posts ADD COLUMN IF NOT EXISTS google_post_id TEXT`);
    await run(client, `ALTER TABLE gbp_posts ADD COLUMN IF NOT EXISTS generation_options JSONB NOT NULL DEFAULT '{}'`);
    await run(client, `ALTER TABLE gbp_posts ADD COLUMN IF NOT EXISTS offer_terms TEXT`);
    await run(client, `ALTER TABLE gbp_posts ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ`);
    // local_heatmaps: full new column set
    await run(client, `ALTER TABLE local_heatmaps ADD COLUMN IF NOT EXISTS location_id TEXT`);
    await run(client, `ALTER TABLE local_heatmaps ADD COLUMN IF NOT EXISTS name        TEXT`);
    await run(client, `ALTER TABLE local_heatmaps ADD COLUMN IF NOT EXISTS center_lat  REAL`);
    await run(client, `ALTER TABLE local_heatmaps ADD COLUMN IF NOT EXISTS center_lng  REAL`);
    await run(client, `ALTER TABLE local_heatmaps ADD COLUMN IF NOT EXISTS radius_km   REAL`);
    await run(client, `ALTER TABLE local_heatmaps ADD COLUMN IF NOT EXISTS status      TEXT NOT NULL DEFAULT 'pending'`);
    // crm_integrations: all service columns
    await run(client, `ALTER TABLE crm_integrations ADD COLUMN IF NOT EXISTS name             TEXT`);
    await run(client, `ALTER TABLE crm_integrations ADD COLUMN IF NOT EXISTS status           TEXT NOT NULL DEFAULT 'active'`);
    await run(client, `ALTER TABLE crm_integrations ADD COLUMN IF NOT EXISTS token_expires_at TIMESTAMPTZ`);
    await run(client, `ALTER TABLE crm_integrations ADD COLUMN IF NOT EXISTS portal_id        TEXT`);
    await run(client, `ALTER TABLE crm_integrations ADD COLUMN IF NOT EXISTS scope            TEXT`);
    await run(client, `ALTER TABLE crm_integrations ADD COLUMN IF NOT EXISTS metadata         JSONB NOT NULL DEFAULT '{}'`);
    await run(client, `ALTER TABLE crm_integrations ADD COLUMN IF NOT EXISTS last_sync_at     TIMESTAMPTZ`);
    await run(client, `ALTER TABLE crm_integrations ADD COLUMN IF NOT EXISTS last_sync_status TEXT`);
    await run(client, `ALTER TABLE crm_integrations ADD COLUMN IF NOT EXISTS synced_contacts  INTEGER NOT NULL DEFAULT 0`);
    // crm_sync_logs: records columns
    await run(client, `ALTER TABLE crm_sync_logs ADD COLUMN IF NOT EXISTS records_processed INTEGER NOT NULL DEFAULT 0`);
    await run(client, `ALTER TABLE crm_sync_logs ADD COLUMN IF NOT EXISTS records_created   INTEGER NOT NULL DEFAULT 0`);
    await run(client, `ALTER TABLE crm_sync_logs ADD COLUMN IF NOT EXISTS records_updated   INTEGER NOT NULL DEFAULT 0`);
    await run(client, `ALTER TABLE crm_sync_logs ADD COLUMN IF NOT EXISTS records_failed    INTEGER NOT NULL DEFAULT 0`);
    await run(client, `ALTER TABLE crm_sync_logs ADD COLUMN IF NOT EXISTS duration_ms       INTEGER`);
    // ── keyword_clusters / keyword_opportunities ──────────────────────────────
    //
    // DEFAUT MESURE LE 18/10/2026 sur la base de test construite depuis zero.
    // Les ALTER qui suivent supposaient ces deux tables existantes. Or elles
    // n'etaient creees QUE dans `migrations/005_missing_tables.sql`, et les
    // fichiers `migrations/*.sql` ne sont executes par rien : ni par le
    // demarrage, ni par `migrate.mjs` (qui ne les mentionne que dans un
    // commentaire). Sur une base qui n'herite pas du schema historique, les
    // tables n'existaient donc jamais.
    //
    // Consequence reelle, pas theorique : les journaux Render affichaient
    // « relation "keyword_opportunities" does not exist » a chaque ALTER, et
    // `routes/keywords.ts` fait `SELECT * FROM keyword_opportunities` puis une
    // jointure sur `keyword_clusters` sans aucune garde — ces points d'entree
    // echouaient donc en 500.
    //
    // Definitions reprises a l'identique de 005_missing_tables.sql, pour que la
    // base construite ici soit celle que le reste du code attend. Les ALTER
    // ci-dessous ajoutent ensuite les colonnes des versions ulterieures.
    await run(client, `CREATE TABLE IF NOT EXISTS keyword_clusters (
      id          TEXT        PRIMARY KEY,
      org_id      TEXT        NOT NULL DEFAULT 'default',
      name        TEXT        NOT NULL,
      description TEXT,
      intent      TEXT,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
    await run(client, `CREATE TABLE IF NOT EXISTS keyword_opportunities (
      id                TEXT        PRIMARY KEY,
      org_id            TEXT        NOT NULL DEFAULT 'default',
      type              TEXT                 DEFAULT 'ranking_gap',
      keyword           TEXT,
      title             TEXT,
      description       TEXT,
      opportunity_score INTEGER              DEFAULT 0,
      search_volume     INTEGER              DEFAULT 0,
      difficulty        INTEGER              DEFAULT 0,
      created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
    await run(client, `CREATE INDEX IF NOT EXISTS keyword_clusters_org_idx      ON keyword_clusters(org_id)`);
    await run(client, `CREATE INDEX IF NOT EXISTS keyword_opportunities_org_idx ON keyword_opportunities(org_id)`);

    // keyword_clusters: columns required by AI clustering persistence (keyword-engine.generateClusters)
    await run(client, `ALTER TABLE keyword_clusters ADD COLUMN IF NOT EXISTS keywords       JSONB`);
    await run(client, `ALTER TABLE keyword_clusters ADD COLUMN IF NOT EXISTS keyword_count  INTEGER DEFAULT 0`);
    await run(client, `ALTER TABLE keyword_clusters ADD COLUMN IF NOT EXISTS avg_position   REAL`);
    await run(client, `ALTER TABLE keyword_clusters ADD COLUMN IF NOT EXISTS avg_volume     INTEGER DEFAULT 0`);
    await run(client, `ALTER TABLE keyword_clusters ADD COLUMN IF NOT EXISTS avg_difficulty INTEGER DEFAULT 0`);
    await run(client, `ALTER TABLE keyword_clusters ADD COLUMN IF NOT EXISTS total_volume   INTEGER DEFAULT 0`);
    await run(client, `ALTER TABLE keyword_clusters ADD COLUMN IF NOT EXISTS ai_summary     TEXT`);
    await run(client, `ALTER TABLE keyword_clusters ADD COLUMN IF NOT EXISTS color          TEXT DEFAULT '#2563EB'`);
    await run(client, `ALTER TABLE keyword_clusters ADD COLUMN IF NOT EXISTS updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()`);
    // keyword_opportunities: columns required by generateOpportunities persistence
    await run(client, `ALTER TABLE keyword_opportunities ADD COLUMN IF NOT EXISTS search_volume      INTEGER DEFAULT 0`);
    await run(client, `ALTER TABLE keyword_opportunities ADD COLUMN IF NOT EXISTS difficulty         INTEGER DEFAULT 0`);
    await run(client, `ALTER TABLE keyword_opportunities ADD COLUMN IF NOT EXISTS cpc                NUMERIC DEFAULT 0`);
    await run(client, `ALTER TABLE keyword_opportunities ADD COLUMN IF NOT EXISTS intent             TEXT`);
    await run(client, `ALTER TABLE keyword_opportunities ADD COLUMN IF NOT EXISTS opportunity_score  INTEGER DEFAULT 0`);
    await run(client, `ALTER TABLE keyword_opportunities ADD COLUMN IF NOT EXISTS type               TEXT NOT NULL DEFAULT 'quick_win'`);
    await run(client, `ALTER TABLE keyword_opportunities ADD COLUMN IF NOT EXISTS current_position   INTEGER`);
    await run(client, `ALTER TABLE keyword_opportunities ADD COLUMN IF NOT EXISTS potential_position INTEGER`);
    await run(client, `ALTER TABLE keyword_opportunities ADD COLUMN IF NOT EXISTS estimated_traffic  INTEGER DEFAULT 0`);
    await run(client, `ALTER TABLE keyword_opportunities ADD COLUMN IF NOT EXISTS ai_explanation     TEXT`);
    await run(client, `ALTER TABLE keyword_opportunities ADD COLUMN IF NOT EXISTS status             TEXT DEFAULT 'new'`);
    await run(client, `ALTER TABLE keyword_opportunities ADD COLUMN IF NOT EXISTS updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()`);
    logger.info("[init-data-tables] self-healing column ALTERs for v1/v2 schema gaps done");

    // ── Remove FORCE ROW LEVEL SECURITY from all raw-pool-accessed tables ─────
    // These 19 tables were set to FORCE RLS by the v2 migration but are accessed
    // via raw pool.query() without withOrgDb in several services (sso, crm, ga4,
    // gsc, gbp-posting, local-maps). FORCE would break every query under a
    // non-BYPASSRLS application role. This runs every boot (idempotent).
    for (const _t of [
      "github_connections","permission_logs","report_templates","google_reviews",
      "gbp_posts","dataforseo_quota","roles","gsc_sites","reviews","crm_sync_logs",
      "automation_templates","local_heatmaps","login_audits","crm_integrations",
      "google_locations","org_auth_config","google_accounts","sso_providers","ga4_properties",
      // Lot 2 : routes/gbp-performance.ts lit et ecrit gbp_performance_settings via pool.query() brut.
      "gbp_performance_settings",
    ]) {
      await run(client, `ALTER TABLE "${_t}" ENABLE ROW LEVEL SECURITY`);
      await run(client, `ALTER TABLE "${_t}" NO FORCE ROW LEVEL SECURITY`);
    }
    logger.info("[init-data-tables] NO FORCE RLS applied to 19 raw-pool tenant tables");

    // ── P0-5 self-healing ALTERs — always run (idempotent, protect drift) ────
    // org_addons.activated_at — used by billing addons service
    await run(client, `ALTER TABLE org_addons ADD COLUMN IF NOT EXISTS activated_at TIMESTAMPTZ`);
    // org_addons.quantity — durable per-pack quantity for QTY_ADDONS (monitorsPack10/50, extraSeats…)
    await run(client, `ALTER TABLE org_addons ADD COLUMN IF NOT EXISTS quantity INTEGER NOT NULL DEFAULT 1`);
    // org_addons.metadata — used by activateAddon (source tag) and reconcile Phase-3 Guard-C
    await run(client, `ALTER TABLE org_addons ADD COLUMN IF NOT EXISTS metadata JSONB NOT NULL DEFAULT '{}'::jsonb`);
    // org_addons.updated_at / created_at — Drizzle schema expects these; missing in some prod deployments
    await run(client, `ALTER TABLE org_addons ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`);
    await run(client, `ALTER TABLE org_addons ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`);
    // ai_monthly_usage extra columns (already in block above but repeat for safety)
    await run(client, `ALTER TABLE ai_monthly_usage ADD COLUMN IF NOT EXISTS credits_used NUMERIC    NOT NULL DEFAULT 0`);
    await run(client, `ALTER TABLE ai_monthly_usage ADD COLUMN IF NOT EXISTS cost_eur     NUMERIC    NOT NULL DEFAULT 0`);
    await run(client, `ALTER TABLE ai_monthly_usage ADD COLUMN IF NOT EXISTS tokens_used  BIGINT     NOT NULL DEFAULT 0`);
    await run(client, `ALTER TABLE ai_monthly_usage ADD COLUMN IF NOT EXISTS reset_at     TIMESTAMPTZ`);
    await run(client, `ALTER TABLE ai_monthly_usage ADD COLUMN IF NOT EXISTS updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()`);
    // ai_usage_logs — all columns written by ai-engine.ts
    await run(client, `ALTER TABLE ai_usage_logs ADD COLUMN IF NOT EXISTS user_id          UUID`);
    await run(client, `ALTER TABLE ai_usage_logs ADD COLUMN IF NOT EXISTS provider         TEXT`);
    await run(client, `ALTER TABLE ai_usage_logs ADD COLUMN IF NOT EXISTS credits_used     NUMERIC`);
    await run(client, `ALTER TABLE ai_usage_logs ADD COLUMN IF NOT EXISTS credits_debited  NUMERIC`);
    await run(client, `ALTER TABLE ai_usage_logs ADD COLUMN IF NOT EXISTS tokens_in        INTEGER`);
    await run(client, `ALTER TABLE ai_usage_logs ADD COLUMN IF NOT EXISTS tokens_out       INTEGER`);
    await run(client, `ALTER TABLE ai_usage_logs ADD COLUMN IF NOT EXISTS cached_tokens    INTEGER`);
    await run(client, `ALTER TABLE ai_usage_logs ADD COLUMN IF NOT EXISTS cost_eur         NUMERIC`);
    await run(client, `ALTER TABLE ai_usage_logs ADD COLUMN IF NOT EXISTS real_cost_eur    NUMERIC`);
    await run(client, `ALTER TABLE ai_usage_logs ADD COLUMN IF NOT EXISTS latency_ms       INTEGER`);
    await run(client, `ALTER TABLE ai_usage_logs ADD COLUMN IF NOT EXISTS duration_ms      INTEGER`);
    await run(client, `ALTER TABLE ai_usage_logs ADD COLUMN IF NOT EXISTS success          BOOLEAN`);
    await run(client, `ALTER TABLE ai_usage_logs ADD COLUMN IF NOT EXISTS metadata         JSONB`);
    await run(client, `ALTER TABLE ai_usage_logs ADD COLUMN IF NOT EXISTS idempotency_key  TEXT`);

    // ── fix-org-uuid-relations-v1 — one-time migration, fixes 3 boot SQL errors ─
    // Error 1 (42804): ai_usage_logs_org_id_fkey type mismatch UUID vs TEXT
    // Error 2 (0A000): org_addons ALTER COLUMN TYPE blocked by RLS policies
    // Error 3 (42804): TEXT email inserted into UUID organizations.id (fixed in public-billing.ts)
    //
    // Guarded by schema_migrations — runs exactly once.
    // Each DO block checks the current column type, so individual steps are
    // idempotent if a previous partial run already converted some columns.
    if (!await hasMigration("fix-org-uuid-relations-v1")) {
      // Retry-on-next-boot: use client.query() directly so errors are not swallowed.
      // If any step throws, the migration is NOT recorded — the next boot will retry.
      // Only after ALL steps succeed is the migration marker written (idempotency guard).
      let _migOk = false;
      try {
      // Session-scoped temp table holds old_id→new_id mapping across DO blocks.
      // No ON COMMIT DROP — persists for the lifetime of this pool connection.
      await client.query(`
        CREATE TEMP TABLE IF NOT EXISTS _fp_uuid_map (
          old_id TEXT NOT NULL,
          new_id UUID NOT NULL
        )
      `);

      // Step A: organizations.id TEXT→UUID
      // If organizations.id is TEXT (legacy/fresh-DB scenario), generate canonical
      // UUIDs for any non-UUID rows (email addresses, 'default', slugs),
      // propagate to dependent TEXT org_id columns, then ALTER the PK to UUID.
      await client.query(`
        DO $org_uuid_fix$
        DECLARE col_type TEXT;
        BEGIN
          SELECT data_type INTO col_type
          FROM information_schema.columns
          WHERE table_schema='public' AND table_name='organizations' AND column_name='id';

          IF col_type = 'text' THEN
            -- Build old→new mapping for non-UUID ids
            INSERT INTO _fp_uuid_map (old_id, new_id)
            SELECT id, gen_random_uuid()
            FROM organizations
            WHERE id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';

            IF EXISTS (SELECT 1 FROM _fp_uuid_map) THEN
              -- Propagate new UUIDs to all TEXT org_id columns before PK change
              UPDATE org_settings         SET org_id = m.new_id::text FROM _fp_uuid_map m WHERE org_settings.org_id        = m.old_id;
              UPDATE org_addons           SET org_id = m.new_id::text FROM _fp_uuid_map m WHERE org_addons.org_id          = m.old_id;
              UPDATE org_checklist        SET org_id = m.new_id::text FROM _fp_uuid_map m WHERE org_checklist.org_id       = m.old_id;
              UPDATE org_secrets          SET org_id = m.new_id::text FROM _fp_uuid_map m WHERE org_secrets.org_id         = m.old_id;
              UPDATE team_members         SET org_id = m.new_id::text FROM _fp_uuid_map m WHERE team_members.org_id        = m.old_id;
              UPDATE ai_usage_logs        SET org_id = m.new_id::text FROM _fp_uuid_map m WHERE ai_usage_logs.org_id       = m.old_id;
              UPDATE ai_monthly_usage     SET org_id = m.new_id::text FROM _fp_uuid_map m WHERE ai_monthly_usage.org_id    = m.old_id;
              UPDATE ai_credit_purchases  SET org_id = m.new_id::text FROM _fp_uuid_map m WHERE ai_credit_purchases.org_id = m.old_id;
              -- Update organizations.id itself (must be last)
              UPDATE organizations SET id = m.new_id::text FROM _fp_uuid_map m WHERE organizations.id = m.old_id;
            END IF;

            -- Drop ALL FK constraints referencing organizations(id) BEFORE type change.
            -- PostgreSQL refuses ALTER COLUMN TYPE on a PK that is still referenced by FKs.
            ALTER TABLE IF EXISTS org_settings  DROP CONSTRAINT IF EXISTS org_settings_org_id_fkey;
            ALTER TABLE IF EXISTS org_checklist DROP CONSTRAINT IF EXISTS org_checklist_org_id_fkey;
            ALTER TABLE IF EXISTS org_secrets   DROP CONSTRAINT IF EXISTS org_secrets_org_id_fkey;
            ALTER TABLE IF EXISTS team_members  DROP CONSTRAINT IF EXISTS team_members_org_id_fkey;
            ALTER TABLE IF EXISTS org_addons    DROP CONSTRAINT IF EXISTS org_addons_org_id_fkey;

            -- All id values are now valid UUID strings — safe to cast
            ALTER TABLE organizations ALTER COLUMN id TYPE UUID USING id::uuid;
            ALTER TABLE organizations ALTER COLUMN id SET DEFAULT gen_random_uuid();
          END IF;
        END $org_uuid_fix$;
      `);

      // Step B: org_addons.org_id TEXT→UUID with RLS dance (Error 2 fix)
      // RLS policies that reference org_id block ALTER COLUMN TYPE (SQLSTATE 0A000).
      // Solution: drop policies, alter, recreate with ::text cast for GUC compat.
      await client.query(`
        DO $org_addons_uuid$
        DECLARE col_type TEXT;
        BEGIN
          SELECT data_type INTO col_type
          FROM information_schema.columns
          WHERE table_schema='public' AND table_name='org_addons' AND column_name='org_id';

          IF col_type IN ('text','character varying') THEN
            -- Drop RLS policies that block ALTER COLUMN TYPE (Error 2)
            DROP POLICY IF EXISTS rls_org_isolation ON org_addons;
            DROP POLICY IF EXISTS tenant_select      ON org_addons;
            DROP POLICY IF EXISTS tenant_insert      ON org_addons;
            DROP POLICY IF EXISTS tenant_update      ON org_addons;
            DROP POLICY IF EXISTS tenant_delete      ON org_addons;
            -- Drop FK before type change
            ALTER TABLE org_addons DROP CONSTRAINT IF EXISTS org_addons_org_id_fkey;
            -- Apply mapping from Step A (in case org_addons was updated there)
            UPDATE org_addons oa SET org_id = m.new_id::text
              FROM _fp_uuid_map m WHERE oa.org_id = m.old_id;
            -- Delete rows whose org_id cannot be cast to UUID (legacy 'default' sentinel)
            DELETE FROM org_addons
            WHERE org_id IS NOT NULL
              AND org_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
            -- Drop DEFAULT before type change ('default' TEXT cannot auto-cast to UUID)
            ALTER TABLE org_addons ALTER COLUMN org_id DROP DEFAULT;
            -- Cast TEXT → UUID
            ALTER TABLE org_addons ALTER COLUMN org_id TYPE UUID USING org_id::uuid;
            -- Recreate FK to organizations(id)
            ALTER TABLE org_addons
              ADD CONSTRAINT org_addons_org_id_fkey
              FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE;
            -- Recreate RLS policies; compare via ::text cast so GUC TEXT value works
            CREATE POLICY tenant_select ON org_addons FOR SELECT
              USING     (org_id::text = current_setting('app.current_org_id', true));
            CREATE POLICY tenant_insert ON org_addons FOR INSERT
              WITH CHECK(org_id::text = current_setting('app.current_org_id', true));
            CREATE POLICY tenant_update ON org_addons FOR UPDATE
              USING     (org_id::text = current_setting('app.current_org_id', true));
            CREATE POLICY tenant_delete ON org_addons FOR DELETE
              USING     (org_id::text = current_setting('app.current_org_id', true));
          END IF;
        END $org_addons_uuid$;
      `);

      // Step C: ai_usage_logs.org_id TEXT→UUID + FK to organizations(id) (Error 1 fix)
      await client.query(`
        DO $ai_logs_uuid$
        DECLARE col_type TEXT; org_col_type TEXT;
        BEGIN
          SELECT data_type INTO col_type
          FROM information_schema.columns
          WHERE table_schema='public' AND table_name='ai_usage_logs' AND column_name='org_id';

          SELECT data_type INTO org_col_type
          FROM information_schema.columns
          WHERE table_schema='public' AND table_name='organizations' AND column_name='id';

          IF col_type IN ('text','character varying') THEN
            -- RLS dance: policies referencing org_id block ALTER COLUMN TYPE (0A000).
            -- Drop ONLY the 4 tenant policies + legacy isolation policy, recreate after cast.
            DROP POLICY IF EXISTS tenant_select     ON ai_usage_logs;
            DROP POLICY IF EXISTS tenant_insert     ON ai_usage_logs;
            DROP POLICY IF EXISTS tenant_update     ON ai_usage_logs;
            DROP POLICY IF EXISTS tenant_delete     ON ai_usage_logs;
            DROP POLICY IF EXISTS rls_org_isolation ON ai_usage_logs;
            -- Drop FK if present (recreated below once column is UUID)
            ALTER TABLE ai_usage_logs DROP CONSTRAINT IF EXISTS ai_usage_logs_org_id_fkey;
            UPDATE ai_usage_logs SET org_id = m.new_id::text
              FROM _fp_uuid_map m WHERE ai_usage_logs.org_id = m.old_id;
            DELETE FROM ai_usage_logs
            WHERE org_id IS NOT NULL
              AND org_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
            ALTER TABLE ai_usage_logs ALTER COLUMN org_id DROP DEFAULT;
            ALTER TABLE ai_usage_logs ALTER COLUMN org_id TYPE UUID USING NULLIF(org_id, '')::uuid;
            DROP INDEX IF EXISTS ai_usage_logs_org_idx;
            CREATE INDEX IF NOT EXISTS ai_usage_logs_org_created_idx
              ON ai_usage_logs(org_id, created_at DESC);
            -- Only add FK when organizations.id is also UUID (prevents SQLSTATE 42804)
            IF org_col_type = 'uuid' AND NOT EXISTS (
              SELECT 1 FROM information_schema.table_constraints
              WHERE table_name='ai_usage_logs' AND constraint_name='ai_usage_logs_org_id_fkey'
                AND constraint_type='FOREIGN KEY'
            ) THEN
              ALTER TABLE ai_usage_logs
                ADD CONSTRAINT ai_usage_logs_org_id_fkey
                FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE;
            END IF;
            -- Recreate the 4 tenant policies; ::text cast so the TEXT GUC still compares
            CREATE POLICY tenant_select ON ai_usage_logs FOR SELECT
              USING     (org_id::text = current_setting('app.current_org_id', true));
            CREATE POLICY tenant_insert ON ai_usage_logs FOR INSERT
              WITH CHECK(org_id::text = current_setting('app.current_org_id', true));
            CREATE POLICY tenant_update ON ai_usage_logs FOR UPDATE
              USING     (org_id::text = current_setting('app.current_org_id', true));
            CREATE POLICY tenant_delete ON ai_usage_logs FOR DELETE
              USING     (org_id::text = current_setting('app.current_org_id', true));
          END IF;
        END $ai_logs_uuid$;
      `);

      // Step D: ai_monthly_usage.org_id TEXT→UUID + FK + RLS policy recreation.
      // The four tenant policies depend on org_id and must be removed before the
      // type cast.  The entire DO block is transactional: a failure restores the
      // original policies and column definition instead of leaving partial state.
      await client.query(`
        DO $ai_monthly_uuid$
        DECLARE col_type TEXT; org_col_type TEXT;
        BEGIN
          SELECT data_type INTO col_type
          FROM information_schema.columns
          WHERE table_schema='public' AND table_name='ai_monthly_usage' AND column_name='org_id';

          SELECT data_type INTO org_col_type
          FROM information_schema.columns
          WHERE table_schema='public' AND table_name='organizations' AND column_name='id';

          IF col_type IN ('text','character varying') THEN
            DROP POLICY IF EXISTS tenant_select ON ai_monthly_usage;
            DROP POLICY IF EXISTS tenant_insert ON ai_monthly_usage;
            DROP POLICY IF EXISTS tenant_update ON ai_monthly_usage;
            DROP POLICY IF EXISTS tenant_delete ON ai_monthly_usage;
            ALTER TABLE ai_monthly_usage DROP CONSTRAINT IF EXISTS ai_monthly_usage_org_id_fkey;
            UPDATE ai_monthly_usage SET org_id = m.new_id::text
              FROM _fp_uuid_map m WHERE ai_monthly_usage.org_id = m.old_id;
            DELETE FROM ai_monthly_usage
            WHERE org_id IS NOT NULL
              AND org_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
            ALTER TABLE ai_monthly_usage ALTER COLUMN org_id DROP DEFAULT;
            ALTER TABLE ai_monthly_usage ALTER COLUMN org_id TYPE UUID USING NULLIF(org_id, '')::uuid;
            IF org_col_type = 'uuid' THEN
              ALTER TABLE ai_monthly_usage
                ADD CONSTRAINT ai_monthly_usage_org_id_fkey
                FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE;
            END IF;
            CREATE POLICY tenant_select ON ai_monthly_usage FOR SELECT
              USING     (org_id::text = current_setting('app.current_org_id', true));
            CREATE POLICY tenant_insert ON ai_monthly_usage FOR INSERT
              WITH CHECK(org_id::text = current_setting('app.current_org_id', true));
            CREATE POLICY tenant_update ON ai_monthly_usage FOR UPDATE
              USING     (org_id::text = current_setting('app.current_org_id', true));
            CREATE POLICY tenant_delete ON ai_monthly_usage FOR DELETE
              USING     (org_id::text = current_setting('app.current_org_id', true));
          END IF;
        END $ai_monthly_uuid$;
      `);

      // Step E: ai_credit_purchases.org_id TEXT→UUID + FK + RLS policy recreation.
      await client.query(`
        DO $ai_credits_uuid$
        DECLARE col_type TEXT; org_col_type TEXT;
        BEGIN
          SELECT data_type INTO col_type
          FROM information_schema.columns
          WHERE table_schema='public' AND table_name='ai_credit_purchases' AND column_name='org_id';

          SELECT data_type INTO org_col_type
          FROM information_schema.columns
          WHERE table_schema='public' AND table_name='organizations' AND column_name='id';

          IF col_type IN ('text','character varying') THEN
            DROP POLICY IF EXISTS tenant_select ON ai_credit_purchases;
            DROP POLICY IF EXISTS tenant_insert ON ai_credit_purchases;
            DROP POLICY IF EXISTS tenant_update ON ai_credit_purchases;
            DROP POLICY IF EXISTS tenant_delete ON ai_credit_purchases;
            ALTER TABLE ai_credit_purchases DROP CONSTRAINT IF EXISTS ai_credit_purchases_org_id_fkey;
            UPDATE ai_credit_purchases SET org_id = m.new_id::text
              FROM _fp_uuid_map m WHERE ai_credit_purchases.org_id = m.old_id;
            DELETE FROM ai_credit_purchases
            WHERE org_id IS NOT NULL
              AND org_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
            ALTER TABLE ai_credit_purchases ALTER COLUMN org_id DROP DEFAULT;
            ALTER TABLE ai_credit_purchases ALTER COLUMN org_id TYPE UUID USING NULLIF(org_id, '')::uuid;
            IF org_col_type = 'uuid' THEN
              ALTER TABLE ai_credit_purchases
                ADD CONSTRAINT ai_credit_purchases_org_id_fkey
                FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE;
            END IF;
            CREATE POLICY tenant_select ON ai_credit_purchases FOR SELECT
              USING     (org_id::text = current_setting('app.current_org_id', true));
            CREATE POLICY tenant_insert ON ai_credit_purchases FOR INSERT
              WITH CHECK(org_id::text = current_setting('app.current_org_id', true));
            CREATE POLICY tenant_update ON ai_credit_purchases FOR UPDATE
              USING     (org_id::text = current_setting('app.current_org_id', true));
            CREATE POLICY tenant_delete ON ai_credit_purchases FOR DELETE
              USING     (org_id::text = current_setting('app.current_org_id', true));
          END IF;
        END $ai_credits_uuid$;
      `);

        _migOk = true;
      } catch (migErr: unknown) {
        logger.error({ err: migErr }, "[init-data-tables] fix-org-uuid-relations-v1 migration FAILED — will retry on next boot");
      }
      if (_migOk) {
        await recordMigration("fix-org-uuid-relations-v1");
        logger.info("[init-data-tables] fix-org-uuid-relations-v1 migration complete ✓");
      }
    }

    // Suivi des remboursements de credits IA (ai-credit-refunds.ts) : journal d'audit
    // `refund_adjustment`, cumulatif par achat, cle = refund id Stripe (idempotence).
    // Idempotent ; sans donnee personnelle (identifiants Stripe et montants seulement).
    await client.query(`
        CREATE TABLE IF NOT EXISTS ai_credit_refunds (
          refund_id                  TEXT PRIMARY KEY,
          purchase_id                TEXT NOT NULL,
          org_id                     UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
          payment_intent             TEXT,
          charge_id                  TEXT,
          refund_amount_cents        BIGINT NOT NULL,
          status                     TEXT NOT NULL,
          refund_status              TEXT,
          kind                       TEXT NOT NULL DEFAULT 'refund_adjustment',
          credits_target             INTEGER NOT NULL DEFAULT 0,
          credits_removed            INTEGER NOT NULL DEFAULT 0,
          credits_shortfall          INTEGER NOT NULL DEFAULT 0,
          cumulative_refunded_cents  BIGINT NOT NULL DEFAULT 0,
          cumulative_credits_removed INTEGER NOT NULL DEFAULT 0,
          livemode                   BOOLEAN,
          created_at                 TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at                 TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_ai_credit_refunds_purchase ON ai_credit_refunds(purchase_id);
        CREATE INDEX IF NOT EXISTS idx_ai_credit_refunds_org ON ai_credit_refunds(org_id, created_at DESC);
        ALTER TABLE ai_credit_refunds ENABLE ROW LEVEL SECURITY;
        ALTER TABLE ai_credit_refunds FORCE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS tenant_select ON ai_credit_refunds;
        DROP POLICY IF EXISTS tenant_insert ON ai_credit_refunds;
        DROP POLICY IF EXISTS tenant_update ON ai_credit_refunds;
        DROP POLICY IF EXISTS tenant_delete ON ai_credit_refunds;
        CREATE POLICY tenant_select ON ai_credit_refunds FOR SELECT
          USING     (org_id::text = current_setting('app.current_org_id', true));
        CREATE POLICY tenant_insert ON ai_credit_refunds FOR INSERT
          WITH CHECK(org_id::text = current_setting('app.current_org_id', true));
        CREATE POLICY tenant_update ON ai_credit_refunds FOR UPDATE
          USING     (org_id::text = current_setting('app.current_org_id', true));
        CREATE POLICY tenant_delete ON ai_credit_refunds FOR DELETE
          USING     (org_id::text = current_setting('app.current_org_id', true));
      `);

    // ── P1-2 : ai_usage_logs org_id type fix (idempotent fallback guard) ────────
    // Runs only if fix-org-uuid-relations-v1 failed or hasn't run yet.
    // Guards FK creation on organizations.id being UUID to prevent SQLSTATE 42804.
    await run(client, `
      DO $$
      DECLARE col_type TEXT; org_col_type TEXT;
      BEGIN
        SELECT data_type INTO col_type
        FROM information_schema.columns
        WHERE table_schema='public' AND table_name='ai_usage_logs' AND column_name='org_id';

        SELECT data_type INTO org_col_type
        FROM information_schema.columns
        WHERE table_schema='public' AND table_name='organizations' AND column_name='id';

        IF col_type = 'text' THEN
          -- RLS dance: policies referencing org_id block ALTER COLUMN TYPE (0A000).
          DROP POLICY IF EXISTS tenant_select     ON ai_usage_logs;
          DROP POLICY IF EXISTS tenant_insert     ON ai_usage_logs;
          DROP POLICY IF EXISTS tenant_update     ON ai_usage_logs;
          DROP POLICY IF EXISTS tenant_delete     ON ai_usage_logs;
          DROP POLICY IF EXISTS rls_org_isolation ON ai_usage_logs;
          ALTER TABLE ai_usage_logs DROP CONSTRAINT IF EXISTS ai_usage_logs_org_id_fkey;
          -- Remove legacy rows whose org_id cannot be cast to UUID
          DELETE FROM ai_usage_logs
          WHERE org_id IS NOT NULL
            AND org_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            AND org_id NOT IN ('default', '');
          -- NULL-ify the sentinel values before casting
          UPDATE ai_usage_logs SET org_id = NULL WHERE org_id IN ('default', '');
          -- Drop the DEFAULT before casting (TEXT default cannot auto-cast to UUID)
          ALTER TABLE ai_usage_logs ALTER COLUMN org_id DROP DEFAULT;
          -- Cast column type ('' → NULL, valid UUID strings cast cleanly)
          ALTER TABLE ai_usage_logs ALTER COLUMN org_id TYPE UUID USING NULLIF(org_id, '')::uuid;
          -- Recreate org index (name may vary across schema generations)
          DROP INDEX IF EXISTS ai_usage_logs_org_idx;
          CREATE INDEX IF NOT EXISTS ai_usage_logs_org_created_idx
            ON ai_usage_logs(org_id, created_at DESC);
          -- Only add FK when organizations.id is also UUID (prevents SQLSTATE 42804)
          IF org_col_type = 'uuid' AND NOT EXISTS (
            SELECT 1 FROM information_schema.table_constraints
            WHERE table_name='ai_usage_logs' AND constraint_name='ai_usage_logs_org_id_fkey'
              AND constraint_type='FOREIGN KEY'
          ) THEN
            ALTER TABLE ai_usage_logs
              ADD CONSTRAINT ai_usage_logs_org_id_fkey
              FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE;
          END IF;
          -- Recreate the 4 tenant policies; ::text cast so the TEXT GUC still compares
          CREATE POLICY tenant_select ON ai_usage_logs FOR SELECT
            USING     (org_id::text = current_setting('app.current_org_id', true));
          CREATE POLICY tenant_insert ON ai_usage_logs FOR INSERT
            WITH CHECK(org_id::text = current_setting('app.current_org_id', true));
          CREATE POLICY tenant_update ON ai_usage_logs FOR UPDATE
            USING     (org_id::text = current_setting('app.current_org_id', true));
          CREATE POLICY tenant_delete ON ai_usage_logs FOR DELETE
            USING     (org_id::text = current_setting('app.current_org_id', true));
        END IF;
      END $$;
    `);

    // Same cast for ai_monthly_usage if it has TEXT org_id
    await run(client, `
      DO $$
      DECLARE col_type TEXT;
      BEGIN
        SELECT data_type INTO col_type
        FROM information_schema.columns
        WHERE table_schema='public' AND table_name='ai_monthly_usage' AND column_name='org_id';

        IF col_type = 'text' THEN
          DELETE FROM ai_monthly_usage
          WHERE org_id IS NOT NULL
            AND org_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            AND org_id NOT IN ('default', '');
          UPDATE ai_monthly_usage SET org_id = NULL WHERE org_id IN ('default', '');
          ALTER TABLE ai_monthly_usage ALTER COLUMN org_id DROP DEFAULT;
          ALTER TABLE ai_monthly_usage ALTER COLUMN org_id TYPE UUID USING org_id::uuid;
        END IF;
      END $$;
    `);

    // ── user_activity_days — one row per org per day for accurate streak ─────────
    // PK (org_id, user_id, day) ensures idempotent upsert on every dashboard request.
    await run(client, `
      CREATE TABLE IF NOT EXISTS user_activity_days (
        org_id  TEXT NOT NULL DEFAULT 'default',
        user_id TEXT NOT NULL DEFAULT 'default',
        day     DATE NOT NULL,
        PRIMARY KEY (org_id, user_id, day)
      )
    `);
    await run(client, `CREATE INDEX IF NOT EXISTS user_activity_days_org_idx ON user_activity_days(org_id, day DESC)`);
    await run(client, `ALTER TABLE user_activity_days ENABLE ROW LEVEL SECURITY`);
    await run(client, `ALTER TABLE user_activity_days NO FORCE ROW LEVEL SECURITY`);
    await run(client, `DROP POLICY IF EXISTS "uad_select" ON "user_activity_days"`);
    await run(client, `DROP POLICY IF EXISTS "uad_insert" ON "user_activity_days"`);
    await run(client, `DROP POLICY IF EXISTS "uad_delete" ON "user_activity_days"`);
    await run(client, `CREATE POLICY "uad_select" ON "user_activity_days" FOR SELECT USING (COALESCE(org_id,'default') = current_setting('app.current_org_id', true))`);
    await run(client, `CREATE POLICY "uad_insert" ON "user_activity_days" FOR INSERT WITH CHECK (COALESCE(org_id,'default') = current_setting('app.current_org_id', true))`);
    await run(client, `CREATE POLICY "uad_delete" ON "user_activity_days" FOR DELETE USING (COALESCE(org_id,'default') = current_setting('app.current_org_id', true))`);
    // NOTE: the one-time self-heal DELETE (user_id = org_id) has been removed.
    // recordActivityDay() now always uses the real userId; running a broad DELETE
    // on every restart was wiping valid streak rows after each deploy.

    // ── member_activity_days — per-member streak tracking (one row per user per day) ──
    await run(client, `
      CREATE TABLE IF NOT EXISTS member_activity_days (
        org_id  TEXT NOT NULL,
        user_id TEXT NOT NULL,
        day     DATE NOT NULL,
        PRIMARY KEY (org_id, user_id, day)
      )
    `);
    await run(client, `CREATE INDEX IF NOT EXISTS member_activity_days_org_user_idx ON member_activity_days(org_id, user_id, day DESC)`);
    await run(client, `ALTER TABLE member_activity_days ENABLE ROW LEVEL SECURITY`);
    await run(client, `ALTER TABLE member_activity_days NO FORCE ROW LEVEL SECURITY`);
    await run(client, `DROP POLICY IF EXISTS "mad_select" ON "member_activity_days"`);
    await run(client, `DROP POLICY IF EXISTS "mad_insert" ON "member_activity_days"`);
    await run(client, `CREATE POLICY "mad_select" ON "member_activity_days" FOR SELECT USING (COALESCE(org_id,'default') = current_setting('app.current_org_id', true))`);
    await run(client, `CREATE POLICY "mad_insert" ON "member_activity_days" FOR INSERT WITH CHECK (COALESCE(org_id,'default') = current_setting('app.current_org_id', true))`);
    // Consolidate the former per-member duplicate into the canonical table.
    // Legacy org-id-as-user rows are intentionally excluded because they have
    // no safe user attribution.
    await run(client, `
      INSERT INTO user_activity_days (org_id, user_id, day)
      SELECT org_id, user_id, day
      FROM member_activity_days
      WHERE user_id <> org_id
        AND user_id NOT IN ('', 'default', 'service', 'system')
        AND user_id NOT LIKE 'apikey:%'
      ON CONFLICT (org_id, user_id, day) DO NOTHING
    `);

    // ── team_channels — persisted channel registry for team chat ─────────────────
    // Channels survive even when they have zero messages.
    await run(client, `
      CREATE TABLE IF NOT EXISTS team_channels (
        org_id     TEXT        NOT NULL DEFAULT 'default',
        name       TEXT        NOT NULL,
        created_by TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (org_id, name)
      )
    `);
    await run(client, `CREATE INDEX IF NOT EXISTS team_channels_org_idx ON team_channels(org_id)`);
    // Back-fill: persist every channel that already has messages
    await run(client, `
      INSERT INTO team_channels (org_id, name, created_by, created_at)
      SELECT DISTINCT org_id, channel, 'system', NOW()
      FROM team_messages
      WHERE NOT EXISTS (
        SELECT 1 FROM team_channels tc
        WHERE tc.org_id = team_messages.org_id AND tc.name = team_messages.channel
      )
      ON CONFLICT (org_id, name) DO NOTHING
    `);
    await run(client, `ALTER TABLE team_channels ENABLE ROW LEVEL SECURITY`);
    await run(client, `ALTER TABLE team_channels NO FORCE ROW LEVEL SECURITY`);
    await run(client, `DROP POLICY IF EXISTS "tc_select" ON "team_channels"`);
    await run(client, `DROP POLICY IF EXISTS "tc_insert" ON "team_channels"`);
    await run(client, `DROP POLICY IF EXISTS "tc_update" ON "team_channels"`);
    await run(client, `DROP POLICY IF EXISTS "tc_delete" ON "team_channels"`);
    await run(client, `CREATE POLICY "tc_select" ON "team_channels" FOR SELECT USING (COALESCE(org_id,'default') = current_setting('app.current_org_id', true))`);
    await run(client, `CREATE POLICY "tc_insert" ON "team_channels" FOR INSERT WITH CHECK (COALESCE(org_id,'default') = current_setting('app.current_org_id', true))`);
    await run(client, `CREATE POLICY "tc_update" ON "team_channels" FOR UPDATE USING (COALESCE(org_id,'default') = current_setting('app.current_org_id', true))`);
    await run(client, `CREATE POLICY "tc_delete" ON "team_channels" FOR DELETE USING (COALESCE(org_id,'default') = current_setting('app.current_org_id', true))`);

    // ── local_seo_ranking_history — persists each ranking search result ────────
    await run(client, `
      CREATE TABLE IF NOT EXISTS local_seo_ranking_history (
        id           TEXT        PRIMARY KEY,
        org_id       TEXT        NOT NULL DEFAULT 'default',
        keyword      TEXT        NOT NULL,
        location     TEXT        NOT NULL,
        results      JSONB       NOT NULL DEFAULT '[]',
        searched_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await run(client, `CREATE INDEX IF NOT EXISTS lsrh_org_idx ON local_seo_ranking_history(org_id, searched_at DESC)`);
    await run(client, `ALTER TABLE local_seo_ranking_history ENABLE ROW LEVEL SECURITY`);
    await run(client, `ALTER TABLE local_seo_ranking_history NO FORCE ROW LEVEL SECURITY`);
    await run(client, `DROP POLICY IF EXISTS "lsrh_select" ON "local_seo_ranking_history"`);
    await run(client, `DROP POLICY IF EXISTS "lsrh_insert" ON "local_seo_ranking_history"`);
    await run(client, `DROP POLICY IF EXISTS "lsrh_delete" ON "local_seo_ranking_history"`);
    await run(client, `CREATE POLICY "lsrh_select" ON "local_seo_ranking_history" FOR SELECT USING (COALESCE(org_id,'default') = current_setting('app.current_org_id', true))`);
    await run(client, `CREATE POLICY "lsrh_insert" ON "local_seo_ranking_history" FOR INSERT WITH CHECK (COALESCE(org_id,'default') = current_setting('app.current_org_id', true))`);
    await run(client, `CREATE POLICY "lsrh_delete" ON "local_seo_ranking_history" FOR DELETE USING (COALESCE(org_id,'default') = current_setting('app.current_org_id', true))`);

    // ── custom_dashboards — user-created dashboards in Data Explorer ─────────
    await run(client, `
      CREATE TABLE IF NOT EXISTS custom_dashboards (
        id           TEXT        PRIMARY KEY,
        org_id       TEXT        NOT NULL DEFAULT 'default',
        name         TEXT        NOT NULL,
        description  TEXT        NOT NULL DEFAULT '',
        widgets      JSONB       NOT NULL DEFAULT '[]',
        icon         TEXT        NOT NULL DEFAULT '📊',
        color        TEXT        NOT NULL DEFAULT '#2563EB',
        created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await run(client, `ALTER TABLE custom_dashboards ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT ''`);
    await run(client, `ALTER TABLE custom_dashboards ADD COLUMN IF NOT EXISTS widgets JSONB NOT NULL DEFAULT '[]'`);
    await run(client, `ALTER TABLE custom_dashboards ADD COLUMN IF NOT EXISTS icon TEXT NOT NULL DEFAULT '📊'`);
    await run(client, `ALTER TABLE custom_dashboards ADD COLUMN IF NOT EXISTS color TEXT NOT NULL DEFAULT '#2563EB'`);
    await run(client, `ALTER TABLE custom_dashboards ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`);
    await run(client, `CREATE INDEX IF NOT EXISTS cd_org_idx ON custom_dashboards(org_id, created_at DESC)`);
    await run(client, `ALTER TABLE custom_dashboards ENABLE ROW LEVEL SECURITY`);
    await run(client, `ALTER TABLE custom_dashboards NO FORCE ROW LEVEL SECURITY`);
    await run(client, `DROP POLICY IF EXISTS "cd_select" ON "custom_dashboards"`);
    await run(client, `DROP POLICY IF EXISTS "cd_insert" ON "custom_dashboards"`);
    await run(client, `DROP POLICY IF EXISTS "cd_update" ON "custom_dashboards"`);
    await run(client, `DROP POLICY IF EXISTS "cd_delete" ON "custom_dashboards"`);
    await run(client, `CREATE POLICY "cd_select" ON "custom_dashboards" FOR SELECT USING (COALESCE(org_id,'default') = current_setting('app.current_org_id', true))`);
    await run(client, `CREATE POLICY "cd_insert" ON "custom_dashboards" FOR INSERT WITH CHECK (COALESCE(org_id,'default') = current_setting('app.current_org_id', true))`);
    await run(client, `CREATE POLICY "cd_update" ON "custom_dashboards" FOR UPDATE USING (COALESCE(org_id,'default') = current_setting('app.current_org_id', true))`);
    await run(client, `CREATE POLICY "cd_delete" ON "custom_dashboards" FOR DELETE USING (COALESCE(org_id,'default') = current_setting('app.current_org_id', true))`);

    // ── Timezone migration — fix invalid French city labels stored in DB ───────
    // Postgres raises 22023 when AT TIME ZONE receives a non-IANA timezone string
    // (e.g. "Bruxelles" instead of "Europe/Brussels").  This migration corrects
    // both the user_prefs JSONB field and the organizations.timezone column.
    await run(client, `
      UPDATE user_prefs
      SET settings = jsonb_set(settings, '{timezone}', '"Europe/Brussels"')
      WHERE (settings->>'timezone') IN (
        'Bruxelles','bruxelles','Brussels','brussels',
        'Belgique','belgique','Belgium','belgium'
      )
    `);
    await run(client, `
      UPDATE organizations
      SET timezone = 'Europe/Brussels'
      WHERE timezone IN (
        'Bruxelles','bruxelles','Brussels','brussels',
        'Belgique','belgique','Belgium','belgium'
      )
    `);
    await run(client, `
      UPDATE org_settings
      SET timezone = 'Europe/Brussels'
      WHERE timezone IN (
        'Bruxelles','bruxelles','Brussels','brussels',
        'Belgique','belgique','Belgium','belgium'
      )
    `);
    // Also fix any other bare city labels that PostgreSQL won't accept
    await run(client, `
      UPDATE user_prefs
      SET settings = settings - 'timezone'
      WHERE settings ? 'timezone'
        AND (settings->>'timezone') NOT LIKE '%/%'
        AND (settings->>'timezone') NOT IN ('UTC','utc','GMT','gmt')
        AND (settings->>'timezone') != ''
    `);

    // ── Seller Attribution (beta) ─────────────────────────────────────────────
    await run(client, `
      CREATE TABLE IF NOT EXISTS sellers (
        id          TEXT PRIMARY KEY DEFAULT gen_random_uuid()::TEXT,
        seller_code TEXT UNIQUE NOT NULL,
        name        TEXT,
        email       TEXT,
        status      TEXT NOT NULL DEFAULT 'active',
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    // Quand un vendeur a cesse d'etre actif. `updated_at` ne pouvait pas servir :
    // il bouge a chaque changement de nom ou d'email, et daterait une perte le
    // jour d'une correction de libelle. Nullable et renseigne seulement a la
    // transition : les desactivations anterieures a cette colonne ne sont pas
    // datables, et le rapport le dit plutot que de deviner une date.
    await run(client, `ALTER TABLE sellers ADD COLUMN IF NOT EXISTS deactivated_at TIMESTAMPTZ;`);
    await run(client, `CREATE INDEX IF NOT EXISTS sellers_deactivated_at_idx ON sellers(deactivated_at);`);
    await run(client, `
      CREATE TABLE IF NOT EXISTS seller_commissions (
        id                          TEXT PRIMARY KEY DEFAULT gen_random_uuid()::TEXT,
        seller_id                   TEXT NOT NULL REFERENCES sellers(id),
        org_id                      TEXT NOT NULL,
        customer_email              TEXT NOT NULL,
        stripe_customer_id          TEXT,
        stripe_subscription_id      TEXT,
        stripe_checkout_session_id  TEXT,
        stripe_invoice_id           TEXT,
        stripe_payment_intent_id    TEXT,
        plan                        TEXT NOT NULL,
        eligible_amount_cents       INTEGER NOT NULL DEFAULT 0,
        commission_rate_bps         INTEGER NOT NULL DEFAULT 3500,
        commission_amount_cents     INTEGER NOT NULL DEFAULT 0,
        currency                    TEXT NOT NULL DEFAULT 'eur',
        status                      TEXT NOT NULL DEFAULT 'pending',
        attribution_method          TEXT NOT NULL DEFAULT 'ref_link',
        attributed_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        earned_at                   TIMESTAMPTZ,
        paid_at                     TIMESTAMPTZ,
        created_at                  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CONSTRAINT uq_seller_commissions_org UNIQUE (org_id)
      )
    `);
    // Self-heal: add seller_id columns to existing tables
    await run(client, `ALTER TABLE pending_signups    ADD COLUMN IF NOT EXISTS seller_id TEXT`);
    await run(client, `ALTER TABLE organizations      ADD COLUMN IF NOT EXISTS seller_id TEXT`);
    await run(client, `ALTER TABLE organizations      ADD COLUMN IF NOT EXISTS seller_attribution_method TEXT NOT NULL DEFAULT 'ref_link'`);
    await run(client, `
      UPDATE organizations o SET seller_attribution_method = 'manual'
       FROM seller_commissions sc
      WHERE sc.org_id = o.id::text AND sc.attribution_method = 'manual'`);
    // Self-heal: add paid_by / notes to seller_commissions
    await run(client, `ALTER TABLE seller_commissions ADD COLUMN IF NOT EXISTS paid_by TEXT`);
    await run(client, `ALTER TABLE seller_commissions ADD COLUMN IF NOT EXISTS notes   TEXT`);

    // ── Seller financial ledger (append-only, idempotent source keys) ────────
    await run(client, `
      CREATE TABLE IF NOT EXISTS seller_financial_ledger (
        id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::TEXT,
        seller_id TEXT NOT NULL REFERENCES sellers(id),
        org_id TEXT,
        event_type TEXT NOT NULL,
        source_key TEXT NOT NULL UNIQUE,
        amount_cents INTEGER NOT NULL DEFAULT 0,
        currency TEXT NOT NULL DEFAULT 'eur',
        commission_id TEXT,
        stripe_invoice_id TEXT,
        stripe_payment_intent_id TEXT,
        stripe_charge_id TEXT,
        stripe_refund_id TEXT,
        stripe_subscription_id TEXT,
        metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
        occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await run(client, `
      DO $$ BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
           WHERE conname = 'seller_financial_ledger_event_type_ck'
        ) THEN
          ALTER TABLE seller_financial_ledger ADD CONSTRAINT seller_financial_ledger_event_type_ck
            CHECK (event_type IN ('payment_received','refund','commission_generated',
                                  'commission_paid','commission_reversed','commission_clawback'));
        END IF;
      END $$`);
    await run(client, `CREATE INDEX IF NOT EXISTS seller_financial_ledger_seller_idx ON seller_financial_ledger(seller_id, occurred_at DESC)`);
    await run(client, `CREATE INDEX IF NOT EXISTS seller_financial_ledger_org_idx ON seller_financial_ledger(org_id, occurred_at DESC)`);
    await run(client, `CREATE INDEX IF NOT EXISTS seller_financial_ledger_stripe_idx ON seller_financial_ledger(stripe_invoice_id, stripe_payment_intent_id, stripe_charge_id)`);
    await run(client, `DROP POLICY IF EXISTS seller_financial_ledger_app_user_all ON public.seller_financial_ledger`);
    await run(client, `ALTER TABLE public.seller_financial_ledger ENABLE ROW LEVEL SECURITY`);
    await run(client, `ALTER TABLE public.seller_financial_ledger FORCE ROW LEVEL SECURITY`);
    await run(client, `
      INSERT INTO seller_financial_ledger
        (seller_id, org_id, event_type, source_key, amount_cents, currency, commission_id,
         stripe_invoice_id, stripe_subscription_id, metadata, occurred_at)
      SELECT seller_id, org_id, 'commission_generated', 'commission-generated:existing:' || id,
             commission_amount_cents, currency, id, stripe_invoice_id, stripe_subscription_id,
             jsonb_build_object('backfilled', true), COALESCE(earned_at, created_at)
        FROM seller_commissions
       ON CONFLICT (source_key) DO NOTHING`);
    await run(client, `
      INSERT INTO seller_financial_ledger
        (seller_id, org_id, event_type, source_key, amount_cents, currency, commission_id, metadata, occurred_at)
      SELECT seller_id, org_id, 'commission_paid', 'commission-paid:existing:' || id,
             commission_amount_cents, currency, id,
             jsonb_build_object('backfilled', true, 'paid_by', paid_by, 'notes', notes),
             COALESCE(paid_at, created_at)
        FROM seller_commissions WHERE status = 'paid'
       ON CONFLICT (source_key) DO NOTHING`);

    // ── RLS: sellers + seller_commissions ────────────────────────────────────
    // DDL must run outside any transaction (PgBouncer auto-commit rule).
    // These statements are idempotent: IF NOT EXISTS / DO NOTHING equivalent
    // handled by Postgres silently ignoring ENABLE on an already-enabled table
    // and the IF NOT EXISTS on CREATE POLICY.
    await run(client, `ALTER TABLE public.sellers ENABLE ROW LEVEL SECURITY`);
    await run(client, `ALTER TABLE public.seller_commissions ENABLE ROW LEVEL SECURITY`);
    await run(client, `
      DO $$ BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_policies
          WHERE schemaname='public' AND tablename='sellers' AND policyname='sellers_app_user_all'
        ) THEN
          CREATE POLICY sellers_app_user_all ON public.sellers
            FOR ALL TO app_user USING (true) WITH CHECK (true);
        END IF;
      END $$`);
    // seller_commissions porte org_id et a deja les quatre policies tenant_* qui
    // l'isolent. Une policy FOR ALL USING (true) s'y ajoutait pour app_user : les
    // PERMISSIVE s'additionnent en OR, elle ANNULAIT donc les quatre autres et
    // ouvrait les commissions de toutes les organisations a tout porteur du role.
    // Elle n'est plus creee, et la reparation ci-dessous la retire des bases ou
    // elle existe deja — `IF NOT EXISTS` protegeait la creation, donc une base
    // existante aurait garde la version fautive indefiniment.
    await run(client, `DROP POLICY IF EXISTS seller_commissions_app_user_all ON public.seller_commissions`);
    await run(client, `
      DO $$ BEGIN
        -- Meme nature : l'INSERT de google_product_connections acceptait n'importe
        -- quel org_id alors que SELECT, UPDATE et DELETE isolaient. Une organisation
        -- pouvait donc ecrire une connexion attribuee a une autre.
        IF EXISTS (
          SELECT 1 FROM pg_policies
          WHERE schemaname='public' AND tablename='google_product_connections'
            AND policyname='tenant_insert' AND COALESCE(with_check,'') = 'true'
        ) THEN
          DROP POLICY tenant_insert ON public.google_product_connections;
          CREATE POLICY tenant_insert ON public.google_product_connections FOR INSERT TO PUBLIC
            WITH CHECK (org_id = current_setting('app.current_org_id', true));
        END IF;
      END $$`);
    await run(client, `
      ALTER TABLE public.seller_commissions
        ALTER COLUMN commission_rate_bps SET DEFAULT 3500
    `);

    logger.info("[init-data-tables] all tables, schema_migrations, missing-production-tables, P0-5 ALTERs, P1-2 type fixes done");
  } catch (err) {
    logger.error({ err }, "[init-data-tables] Unexpected error");
    throw err;
  } finally {
    client.release();
  }
}

interface DbClient {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  query<T extends Record<string, unknown> = Record<string, unknown>>(queryText: string, values?: any[]): Promise<{ rows: T[]; rowCount: number | null }>;
  release(err?: boolean | Error): void;
}

type PoolClient = DbClient;
