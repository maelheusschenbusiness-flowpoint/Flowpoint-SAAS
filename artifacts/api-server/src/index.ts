import { env } from "./lib/env.js";
import { logger } from "./lib/logger.js";
import { getStripeKey } from "./services/stripe-factory.js";
import { enforceSecurityConfig } from "./lib/security-config.js";
import app from "./app.js";
import { pool, probeAppUserRole } from "@workspace/db";
import { initMissionsTables } from "./services/init-missions.js";
import { initAutomationTables } from "./services/init-automation.js";
import { initMonitorsTables } from "./services/init-monitors.js";
import { initDataTables } from "./services/init-data-tables.js";
import { initMarketIntelTables } from "./services/init-market-intel-tables.js";
import { initContentStrategistTables } from "./services/init-content-strategist-tables.js";
import { initRlsSetup } from "./services/init-rls-setup.js";
import { runRlsMigrationIfNeeded } from "./services/init-rls-migration.js";
import { ensureOrganizationsTenantPolicy } from "./services/init-organizations-rls-policy.js";
import { ensureUsersTenantPolicy } from "./services/init-users-rls-policy.js";
import { ensureRlsCoveragePolicies } from "./services/init-rls-coverage-policies.js";
import { ensureCompetitorMapResultsTenantPolicies } from "./services/init-competitor-map-results-rls-policy.js";
import { ensureActivityLogsTenantPolicies } from "./services/init-activity-logs-rls-policy.js";
import { ensureBsOwnershipSchema } from "./services/init-bs-ownership.js";
import { initAiMigration } from "./services/init-ai-migration.js";
import { initPhase1Users } from "./services/init-phase1-users.js";
import { initAgentTables } from "./services/init-agent-tables.js";
import { initBehavioralCroTables } from "./services/init-behavioral-cro-tables.js";
import { loadBehavioralCorsAllowlist } from "./routes/behavioral.js";
import { initCrmTables } from "./services/init-crm-tables.js";
import { initGbpPostingTables } from "./services/init-gbp-posting-tables.js";
import { assertMigrationsIntact } from "./services/reconcile-migrations.js";
import { startBackgroundJobs } from "./services/background-jobs.js";
import { startPoolMonitor } from "./services/pool-monitor.js";
import { runCriticalStartupStep, getErrorCode, getSafeErrorMessage } from "./lib/startup-retry.js";

const PORT = env.PORT;

// C-15 : garde-fous de configuration de securite, avant toute ouverture de port.
enforceSecurityConfig(logger);

// ── Schema health check ────────────────────────────────────────────────────────
//
// When the Render Pre-Deploy Command (`node dist/migrate.mjs`) has already run
// all migrations, the web process only needs a DB ping + app_user probe before
// it can open the port.  Full init (which can take 10-30 s) is skipped.
//
// Fallback: if core tables are absent (local dev, first deploy without
// Pre-Deploy command), the full init sequence runs as before.
//
// Sentinel: presence of the `audits` table indicates migrations have run.
// ──────────────────────────────────────────────────────────────────────────────
async function schemaAlreadyMigrated(): Promise<boolean> {
  try {
    const { rows } = await pool.query<{ exists: boolean }>(
      `SELECT to_regclass('public.audits') IS NOT NULL AS exists`
    );
    return rows[0]?.exists === true;
  } catch {
    return false;
  }
}

async function main() {
  // ── 0-pre. Google Maps key audit ───────────────────────────────────────────
  //
  // GOOGLE_MAPS_API_KEY  = server key (API-restricted, no referer restriction)
  //                        used by Geocoding/Places/Distance Matrix/photo proxy.
  // GOOGLE_MAPS_PUBLIC_KEY = browser key (referer-restricted), the ONLY key
  //                        /api/maps/config may ever serialize to the frontend.
  // The two MUST be distinct credentials. This block never logs key values —
  // only presence and equality.
  {
    const serverKey = process.env["GOOGLE_MAPS_API_KEY"] ?? "";
    const browserKey = process.env["GOOGLE_MAPS_PUBLIC_KEY"] ?? "";
    if (!serverKey) {
      logger.warn("[Maps] GOOGLE_MAPS_API_KEY not set — Geocoding/Places/Distance Matrix disabled");
    }
    if (serverKey && browserKey && serverKey === browserKey) {
      logger.warn("[Maps] GOOGLE_MAPS_API_KEY and GOOGLE_MAPS_PUBLIC_KEY are identical — the server key must be a separate, non-referer-restricted credential");
    }
  }

  // ── 0. Stripe configuration safety guard ──────────────────────────────────
  //
  // Refuse to start if NODE_ENV=production is active with test-mode Stripe
  // credentials.  This catches STRIPE_TEST_MODE=true accidentally left in the
  // shared environment — a misconfiguration that would silently reject every
  // real payment.
  //
  // Rules:
  //   • active secret key  starts with sk_test_ → fatal
  //   • publishable key    starts with pk_test_ → fatal
  //   • Log mode (LIVE/TEST) at startup — never log key values
  // ────────────────────────────────────────────────────────────────────────────
  {
    const activeKey  = getStripeKey();
    const pubKey     = process.env["STRIPE_PUBLISHABLE_KEY"] ?? "";
    const isTestKey  = activeKey.startsWith("sk_test_");
    const isTestPub  = pubKey.startsWith("pk_test_");
    const isProd     = env.NODE_ENV === "production";

    if (isProd && isTestKey) {
      logger.fatal(
        "[Stripe] FATAL: NODE_ENV=production but the active Stripe secret key " +
        "starts with sk_test_. Remove STRIPE_TEST_MODE from the shared " +
        "environment before deploying. Server will not start."
      );
      process.exit(1);
    }
    if (isProd && isTestPub) {
      logger.fatal(
        "[Stripe] FATAL: NODE_ENV=production but STRIPE_PUBLISHABLE_KEY " +
        "starts with pk_test_. Set STRIPE_PUBLISHABLE_KEY to a pk_live_ " +
        "value before deploying. Server will not start."
      );
      process.exit(1);
    }

    // Safe startup log — mode only, never the key value
    const stripeMode   = isTestKey ? "TEST" : "LIVE";
    const webhookSec   = process.env["STRIPE_WEBHOOK_SECRET"]
                      || process.env["STRIPE_WEBHOOK_SECRET_RENDER"]
                      || "";
    const webhookMode  = webhookSec
      ? (isTestKey ? "TEST (test-endpoint secret active)" : "LIVE")
      : "NOT CONFIGURED";
    const pubDisplay   = pubKey
      ? pubKey.slice(0, 7) + "…"   // e.g. "pk_live"  —  prefix only
      : "not set";

    logger.info(
      `[Stripe] mode: ${stripeMode} | webhook: ${webhookMode} | publishable: ${pubDisplay}`
    );
  }

  // 1. Verify the DB is reachable before any init that assumes a connection.
  await runCriticalStartupStep("database connection", async () => {
    await pool.query("SELECT 1");
    logger.info("Database connection OK");
  });

  // 1b. Migration 020 (colonnes UTM du tunnel) : appliquee ici, car le service Render
  // n'a pas d'etape Pre-Deploy. Non fatale : sans elle, l'attribution repond 503 explicite.
  await import("./services/funnel-events.js")
    .then(({ assurerColonnesUtm }) => assurerColonnesUtm())
    .then((r) => logger.info({ etat: r.etat, colonnes: "colonnes" in r ? r.colonnes : [] }, "[startup] funnel_events utm columns"))
    .catch((err) => logger.error({ code: getErrorCode(err), message: getSafeErrorMessage(err) }, "[startup] funnel_events utm columns NOT ensured"));

  // 1c. Migration 021 (etapes du tunnel acceptees par la contrainte) : meme raison que 1b. Non fatale, mais
  // sans elle les etapes recentes seraient refusees par la base puis perdues sans bruit.
  await import("./services/funnel-events.js")
    .then(({ assurerEtapesTunnel }) => assurerEtapesTunnel())
    .then((r) => logger.info({ etat: r.etat }, "[startup] funnel_events etapes"))
    .catch((err) => logger.error({ code: getErrorCode(err), message: getSafeErrorMessage(err) }, "[startup] funnel_events etapes NOT ensured"));

  // 2. Check if Pre-Deploy already ran all migrations (fast path for Render).
  const migrated = await schemaAlreadyMigrated();

  if (migrated) {
    // ── Fast path: Pre-Deploy has already run. ─────────────────────────────
    // Only probe the app_user role (cheap: 2 queries) so withOrgDb() knows
    // whether to use SET ROLE or GUC-only mode.
    logger.info("[startup] Schema already migrated — skipping full init (Pre-Deploy completed)");
    await runCriticalStartupStep("app_user role probe", probeAppUserRole);
    // Non critique : sans cette politique l'etat reste celui d'avant (mode GUC seul).
    await ensureOrganizationsTenantPolicy(pool).catch((err) =>
      logger.warn({ err }, "[startup] organizations RLS policy not applied (non-fatal)"));
    await ensureUsersTenantPolicy(pool).catch((err) =>
      logger.warn({ err }, "[startup] users RLS policy not applied (non-fatal)"));
    await ensureRlsCoveragePolicies(pool).then((r) => {
      if (r.applied.length || r.errors.length) logger.info({ applied: r.applied, errors: r.errors }, "[startup] RLS coverage policies");
    }).catch((err) => logger.warn({ err }, "[startup] RLS coverage policies not applied (non-fatal)"));
    await ensureCompetitorMapResultsTenantPolicies(pool).catch((err) =>
      logger.warn({ err }, "[startup] competitor_map_results RLS policies not applied (non-fatal)"));
    await ensureActivityLogsTenantPolicies(pool).catch((err) =>
      logger.warn({ err }, "[startup] activity_logs RLS policies not applied (non-fatal)"));
    // Always run phase1-users on fast-path: adds first_name/last_name/status columns.
    // NEVER fatal — a warning is enough; the inline self-heal in finalize-checkout is the real gate.
    try { await initPhase1Users(); } catch (_p1Err) {
      logger.warn({ err: _p1Err }, "[startup] phase1-users on fast-path failed (non-fatal)");
    }
    // Always add new billing columns even on fast-path (idempotent: IF NOT EXISTS)
    await runCriticalStartupStep("billing-trial-columns", async () => {
      const client = await pool.connect();
      try {
        await client.query(`ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS trial_consumed_at TIMESTAMPTZ`);
        await client.query(`ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS trial_started_at  TIMESTAMPTZ`);
        // user_sessions: ip_address + user_agent needed for login history feature
        await client.query(`ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS ip_address TEXT`);
        await client.query(`ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS user_agent TEXT`);
        logger.info("[startup] billing trial columns + user_sessions(ip+ua) ensured");
      } finally { client.release(); }
    }).catch((err: unknown) => {
      logger.warn({ err }, "[startup] billing-trial-columns step failed (non-fatal — columns may already exist)");
    });

    // New signup flow: pre-registration table + extended org_settings columns (idempotent)
    await runCriticalStartupStep("new-signup-schema", async () => {
      const client = await pool.connect();
      try {
        // Extended org_settings columns for full billing address
        await client.query(`ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS postal_code TEXT`);
        await client.query(`ALTER TABLE org_settings ADD COLUMN IF NOT EXISTS vat         TEXT`);
        // Temporary pre-registration storage (expires after 2 hours, no account until payment)
        await client.query(`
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
          )
        `);
        await client.query(`CREATE INDEX IF NOT EXISTS pending_signups_email_idx   ON pending_signups(email)`);
        await client.query(`CREATE INDEX IF NOT EXISTS pending_signups_expires_idx ON pending_signups(expires_at)`);
        // consumed_at: set when webhook/checkout-complete successfully created the account
        await client.query(`ALTER TABLE pending_signups ADD COLUMN IF NOT EXISTS consumed_at TIMESTAMPTZ`);
        // stripe_customer_id: stored after first Stripe Customer creation so retries reuse the same customer
        await client.query(`ALTER TABLE pending_signups ADD COLUMN IF NOT EXISTS stripe_customer_id TEXT`);
        // fp_lid: Conversion B opaque lead id (22 chars), copied to organizations.fp_lid on activation
        await client.query(`ALTER TABLE pending_signups ADD COLUMN IF NOT EXISTS fp_lid TEXT`);
        // SECURITY: RLS enabled with no public policies → deny-all for anon/authenticated.
        // Backend pool.query() uses BYPASSRLS superuser and is unaffected.
        // This prevents the `token` column from being exposed via PostgREST.
        await client.query(`ALTER TABLE pending_signups ENABLE ROW LEVEL SECURITY`);
        await client.query(`ALTER TABLE pending_signups FORCE ROW LEVEL SECURITY`);

        // ── Race-condition guard: unique index on active (non-consumed) email rows ──
        // Step 1: purge expired unconsumed rows — they block the index but are unusable.
        await client.query(`DELETE FROM pending_signups WHERE consumed_at IS NULL AND expires_at < NOW()`).catch(() => {});
        // Step 2: deduplicate, keeping the most recent non-consumed row per email.
        //         Tie-breaker on token (lexicographic) handles equal created_at timestamps.
        await client.query(`
          DELETE FROM pending_signups ps
          WHERE consumed_at IS NULL
            AND EXISTS (
              SELECT 1 FROM pending_signups ps2
              WHERE lower(ps2.email) = lower(ps.email)
                AND ps2.consumed_at IS NULL
                AND (ps2.created_at > ps.created_at
                     OR (ps2.created_at = ps.created_at AND ps2.token > ps.token))
            )
        `).catch(() => {});
        // Step 3: create unique index (one active row per email).
        //         Failure is surfaced as an ERROR log; startup continues but the guard
        //         is inactive — operators must resolve remaining duplicates manually.
        try {
          await client.query(`
            CREATE UNIQUE INDEX IF NOT EXISTS pending_signups_email_active_uniq
              ON pending_signups(lower(email))
              WHERE consumed_at IS NULL
          `);
        } catch (_idxErr) {
          logger.error(
            { err: (_idxErr as Error).message },
            "[startup] CRITICAL: pending_signups_email_active_uniq index creation FAILED — " +
            "concurrent-signup race-condition guard NOT active; manual deduplication required"
          );
        }

        // ── magic_link_tokens: single-use token table for magic-link auth ─────────
        // Referenced by auth.ts (storeMagicToken / atomicConsumeToken / peekToken).
        // Must be self-healed here; migrations/*.sql don't auto-run in production.
        await client.query(`
          CREATE TABLE IF NOT EXISTS magic_link_tokens (
            token       TEXT         PRIMARY KEY,
            email       TEXT         NOT NULL,
            expires_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW() + INTERVAL '15 minutes',
            used        BOOLEAN      NOT NULL DEFAULT FALSE,
            created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW()
          )
        `);
        await client.query(`CREATE INDEX IF NOT EXISTS magic_link_tokens_email_idx   ON magic_link_tokens(email)`).catch(() => {});
        await client.query(`CREATE INDEX IF NOT EXISTS magic_link_tokens_expires_idx ON magic_link_tokens(expires_at)`).catch(() => {});
        // Opportunistic cleanup of spent tokens (non-fatal)
        await client.query(
          `DELETE FROM magic_link_tokens WHERE expires_at < NOW() - INTERVAL '1 day' OR used = true`
        ).catch(() => {});
        // checkout_post_tokens: single-use token created by webhook after org creation.
        // SECURITY: token_hash = SHA256(stripe_session_id) — raw session ID never stored in plaintext.
        // Expiry: 15 minutes (spec requirement). Row is DELETED on consumption (not merely flagged).
        // Migration: if old schema (stripe_session_id PK, no token_hash column) exists, drop + recreate.
        await client.query(`
          DO $$ BEGIN
            IF NOT EXISTS (
              SELECT 1 FROM information_schema.columns
              WHERE table_name = 'checkout_post_tokens' AND column_name = 'token_hash'
            ) THEN
              DROP TABLE IF EXISTS checkout_post_tokens;
            END IF;
          END $$
        `);
        await client.query(`
          CREATE TABLE IF NOT EXISTS checkout_post_tokens (
            token_hash         TEXT        PRIMARY KEY,           -- SHA256(stripe_session_id)
            stripe_session_id  TEXT        UNIQUE NOT NULL,       -- kept for Stripe event idempotency
            stripe_event_id    TEXT,
            org_id             TEXT        NOT NULL,
            email              TEXT        NOT NULL,
            pre_register_token TEXT,
            created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            expires_at         TIMESTAMPTZ NOT NULL DEFAULT NOW() + INTERVAL '15 minutes'
          )
        `);
        await client.query(`CREATE INDEX IF NOT EXISTS cpt_org_idx     ON checkout_post_tokens(org_id)`);
        await client.query(`CREATE INDEX IF NOT EXISTS cpt_expires_idx ON checkout_post_tokens(expires_at)`);
        // SECURITY: RLS enabled with no public policies → deny-all for anon/authenticated.
        // Backend pool.query() uses BYPASSRLS superuser and is unaffected.
        // token_hash (SHA256 of Stripe session ID) must never be accessible via PostgREST.
        await client.query(`ALTER TABLE checkout_post_tokens ENABLE ROW LEVEL SECURITY`);
        await client.query(`ALTER TABLE checkout_post_tokens FORCE ROW LEVEL SECURITY`);
        // Appartenance des moniteurs Better Stack (isolation multi-locataire du compte partage).
        // Best-effort : si la table manque, le service Better Stack refuse toute operation client.
        try {
          await ensureBsOwnershipSchema(client);
          logger.info("[startup] bs_monitor_ownership ensured");
        } catch (err: unknown) {
          logger.error({ err }, "[startup] bs_monitor_ownership ABSENTE — Better Stack refusera toute operation client");
        }
        logger.info("[startup] new-signup-schema ensured (pending_signups, checkout_post_tokens, postal_code, vat)");
      } finally { client.release(); }
    }).catch((err: unknown) => {
      logger.warn({ err }, "[startup] new-signup-schema step failed (non-fatal)");
    });

    // Missions schema self-heal — runs on every boot so new columns added after initial
    // Pre-Deploy are applied to existing Render instances (all statements are idempotent).
    await runCriticalStartupStep("init-missions", initMissionsTables)
      .catch((err: unknown) => {
        logger.warn({ err }, "[startup] init-missions step failed (non-fatal)");
      });

    // Phase 1 — New user architecture (non-destructive, runs on every boot)
    await runCriticalStartupStep("phase1-users", initPhase1Users)
      .catch((err: unknown) => {
        logger.warn({ err }, "[startup] phase1-users step failed (non-fatal)");
      });

    // Automation schema self-heal — legacy Render DBs miss last_run_at/runs_count
    // on automation_workflows, which made every workflow run report failure.
    await runCriticalStartupStep("init-automation", initAutomationTables)
      .catch((err: unknown) => {
        logger.warn({ err }, "[startup] init-automation step failed (non-fatal)");
      });

    // AI Agents Phase 1 — tables agent (idempotent, doit tourner à chaque boot)
    await runCriticalStartupStep("init-agent-tables", initAgentTables)
      .catch((err: unknown) => {
        logger.warn({ err }, "[startup] init-agent-tables step failed (non-fatal)");
      });

    // P0-5 / P0-3 / P1-2 / P1-3 : run full initDataTables on fast path too.
    // All statements are IF NOT EXISTS / idempotent. The schema_migrations table
    // added inside initDataTables ensures expensive CREATE TABLE blocks are skipped
    // on subsequent boots once the tables exist.
    await runCriticalStartupStep("init-data-tables", initDataTables)
      .catch((err: unknown) => {
        logger.warn({ err }, "[startup] init-data-tables step failed (non-fatal)");
      });
    // Mode strict (FP_MIGRATIONS_STRICT=1) : refuse de demarrer si un fichier de migration enregistre au registre
    // schema_migrations a ete modifie apres application (docs/MIGRATIONS-RECONCILIATION.md). Inactif par defaut.
    if (process.env["FP_MIGRATIONS_STRICT"] === "1") {
      try {
        await assertMigrationsIntact(pool, new URL("../migrations/", import.meta.url));
      } catch (err: unknown) {
        logger.error({ err }, "[startup] FP_MIGRATIONS_STRICT : migration modifiee apres application — arret");
        process.exit(1);
      }
    }
    await runCriticalStartupStep("init-gbp-posting-tables", initGbpPostingTables)
      .catch((err: unknown) => {
        logger.warn({ err }, "[startup] init-gbp-posting-tables step failed (non-fatal)");
      });
    await runCriticalStartupStep("init-market-intel-tables", initMarketIntelTables)
      .catch((err: unknown) => {
        logger.warn({ err }, "[startup] init-market-intel-tables step failed (non-fatal)");
      });
    await runCriticalStartupStep("init-content-strategist-tables", initContentStrategistTables)
      .catch((err: unknown) => {
        logger.warn({ err }, "[startup] init-content-strategist-tables step failed (non-fatal)");
      });

    // CRM Integrations : tables OAuth/contacts/webhooks (additif, idempotent)
    await runCriticalStartupStep("init-crm-tables", initCrmTables)
      .catch((err: unknown) => {
        logger.warn({ err }, "[startup] init-crm-tables step failed (non-fatal)");
      });

    // Behavioral AI / AI CRO / Revenue Leak : tables absentes de la production, puis
    // allowlist CORS des sites enregistres (sinon vide apres chaque redemarrage).
    await runCriticalStartupStep("init-behavioral-cro-tables", initBehavioralCroTables)
      .then(() => loadBehavioralCorsAllowlist())
      .catch((err: unknown) => {
        logger.warn({ err }, "[startup] behavioral tables / CORS allowlist step failed (non-fatal)");
      });

    // P0-5 : initAiMigration was previously only run on the full path.
    // Add it here so ai_recommendations / ai_workspace_profiles etc. are always present.
    await runCriticalStartupStep("AI migration", initAiMigration)
      .catch((err: unknown) => {
        // Non-fatal for the rest of the app, but AI POST endpoints are gated on
        // isAiMigrationComplete() and will return 503 AI_SCHEMA_NOT_READY until
        // a successful run — quota/usage writes can never silently break.
        logger.error({ err }, "[startup] AI migration FAILED — AI endpoints disabled (503 AI_SCHEMA_NOT_READY) until schema is repaired");
      });

    // AI Agents Phase 3 — colonnes calendrier IA (idempotent: IF NOT EXISTS)
    await runCriticalStartupStep("calendar-phase3-columns", async () => {
      const client = await pool.connect();
      try {
        await client.query(`ALTER TABLE calendar_events ADD COLUMN IF NOT EXISTS updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()`);
        await client.query(`ALTER TABLE calendar_events ADD COLUMN IF NOT EXISTS priority         TEXT        NOT NULL DEFAULT 'normal'`);
        await client.query(`ALTER TABLE calendar_events ADD COLUMN IF NOT EXISTS color            TEXT        NOT NULL DEFAULT ''`);
        await client.query(`ALTER TABLE calendar_events ADD COLUMN IF NOT EXISTS reminder         INTEGER     NOT NULL DEFAULT 0`);
        await client.query(`ALTER TABLE calendar_events ADD COLUMN IF NOT EXISTS linked_mission_id TEXT`);
        await client.query(`ALTER TABLE calendar_events ADD COLUMN IF NOT EXISTS rrule TEXT`);
        await client.query(`CREATE INDEX IF NOT EXISTS calendar_events_date_org_idx ON calendar_events(org_id, date)`);
        logger.info("[startup] calendar_events Phase 3 columns ensured (updated_at, priority, color, reminder, linked_mission_id, rrule)");
      } finally { client.release(); }
    }).catch((err: unknown) => {
      logger.warn({ err }, "[startup] calendar-phase3-columns step failed (non-fatal)");
    });
  } else {
    // ── Full init path: local dev or first deploy without Pre-Deploy. ──────
    logger.info("[startup] Core tables absent — running full init sequence");

    await runCriticalStartupStep("init-rls-setup", initRlsSetup);
    await runCriticalStartupStep("app_user role probe", probeAppUserRole);
    // Non critique : sans cette politique l'etat reste celui d'avant (mode GUC seul).
    await ensureOrganizationsTenantPolicy(pool).catch((err) =>
      logger.warn({ err }, "[startup] organizations RLS policy not applied (non-fatal)"));
    await ensureUsersTenantPolicy(pool).catch((err) =>
      logger.warn({ err }, "[startup] users RLS policy not applied (non-fatal)"));
    await ensureRlsCoveragePolicies(pool).then((r) => {
      if (r.applied.length || r.errors.length) logger.info({ applied: r.applied, errors: r.errors }, "[startup] RLS coverage policies");
    }).catch((err) => logger.warn({ err }, "[startup] RLS coverage policies not applied (non-fatal)"));
    await ensureCompetitorMapResultsTenantPolicies(pool).catch((err) =>
      logger.warn({ err }, "[startup] competitor_map_results RLS policies not applied (non-fatal)"));
    await ensureActivityLogsTenantPolicies(pool).catch((err) =>
      logger.warn({ err }, "[startup] activity_logs RLS policies not applied (non-fatal)"));
    await runCriticalStartupStep("rls-migration", runRlsMigrationIfNeeded);
    // init-data-tables MUST run first: creates organizations, users, org_settings
    // and all core tables that init-missions/automation/monitors depend on.
    await runCriticalStartupStep("init-data-tables", initDataTables);
    // La table competitor_map_results n'existe qu'apres init-data-tables : (re)tente la politique ici.
    await ensureCompetitorMapResultsTenantPolicies(pool).catch((err) =>
      logger.warn({ err }, "[startup] competitor_map_results RLS policies not applied (non-fatal)"));
    await runCriticalStartupStep("init-behavioral-cro-tables", initBehavioralCroTables)
      .then(() => loadBehavioralCorsAllowlist())
      .catch((err: unknown) => {
        logger.warn({ err }, "[startup] behavioral tables / CORS allowlist step failed (non-fatal)");
      });
    await runCriticalStartupStep("init-crm-tables", initCrmTables)
      .catch((err: unknown) => {
        logger.warn({ err }, "[startup] init-crm-tables step failed (non-fatal)");
      });
    await runCriticalStartupStep("init-gbp-posting-tables", initGbpPostingTables).catch(() => {});
    await runCriticalStartupStep("init-market-intel-tables", initMarketIntelTables);
    await runCriticalStartupStep("init-content-strategist-tables", initContentStrategistTables);
    await runCriticalStartupStep("init-missions",   initMissionsTables);
    await runCriticalStartupStep("init-automation", initAutomationTables);
    await runCriticalStartupStep("init-monitors",   initMonitorsTables);
    await runCriticalStartupStep("AI migration", initAiMigration);

    // Phase 1 — New user architecture (non-destructive, runs after full init)
    await runCriticalStartupStep("phase1-users", initPhase1Users)
      .catch((err: unknown) => {
        logger.warn({ err }, "[startup] phase1-users step failed (non-fatal)");
      });

    // AI Agents Phase 1 — tables agent (idempotent)
    await runCriticalStartupStep("init-agent-tables", initAgentTables)
      .catch((err: unknown) => {
        logger.warn({ err }, "[startup] init-agent-tables step failed (non-fatal)");
      });
  }

  // ── Optional: Resend email config check (non-blocking, log only) ─────────────
  (async () => {
    const resendKey  = process.env["RESEND_API_KEY"];
    const resendFrom = process.env["RESEND_FROM"] || "FlowPoint <noreply@flowpoint.pro>";
    if (!resendKey) {
      logger.warn("[Resend] RESEND_API_KEY is not set — magic-link emails will fail (503)");
      return;
    }
    const addrMatch = resendFrom.match(/<([^>]+)>/) ?? resendFrom.match(/(\S+@\S+)/);
    const fromAddr  = addrMatch?.[1] ?? resendFrom;
    const domain    = fromAddr.split("@")[1] ?? "";
    logger.info(`[Resend] Configured from="${resendFrom}" domain="${domain}" — verify SPF/DKIM in Resend dashboard if emails fail`);
    try {
      const resp = await fetch("https://api.resend.com/domains", {
        headers: { Authorization: `Bearer ${resendKey}` },
      });
      if (!resp.ok) {
        logger.warn({ status: resp.status }, "[Resend] Could not list domains — check RESEND_API_KEY");
        return;
      }
      const body = (await resp.json()) as { data?: Array<{ name: string; status: string }> };
      const domains: Array<{ name: string; status: string }> = body.data ?? [];
      const matched = domains.find(d => domain.endsWith(d.name));
      if (!matched) {
        logger.warn(`[Resend] Domain "${domain}" is NOT in your Resend account.`);
      } else if (matched.status !== "verified") {
        logger.warn(`[Resend] Domain "${matched.name}" found but status="${matched.status}" (not verified).`);
      } else {
        logger.info(`[Resend] Domain "${matched.name}" is verified ✓ — email delivery should work.`);
      }
    } catch {
      logger.debug("[Resend] Domain check skipped (network error — non-critical)");
    }
  })();

  // ── All critical steps succeeded — safe to open port and start crons ────────
  const server = app.listen(PORT, () => {
    logger.info(`FlowPoint API listening on port ${PORT} (${env.NODE_ENV})`);
    startPoolMonitor();
    startBackgroundJobs(pool);
  });

  async function shutdown(signal: string) {
    logger.info({ signal }, "Shutdown signal received");
    server.close(async () => {
      try { await pool.end(); } catch {}
      logger.info("Server closed");
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000);
  }

  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT",  () => void shutdown("SIGINT"));
}

// ── Global unhandled rejection / uncaught exception guards ───────────────────
// Node 20 exits by default on any unhandled rejection. Background async work
// (deferred usage recording, SSE cleanup, cron callbacks) must never crash the
// server. Log the rejection loudly so we can trace the root cause, but keep
// the process alive so in-flight requests are not dropped.
process.on("unhandledRejection", (reason: unknown, promise: Promise<unknown>) => {
  logger.error(
    {
      reason: reason instanceof Error
        ? { message: reason.message, stack: reason.stack, code: (reason as NodeJS.ErrnoException).code }
        : String(reason),
      promise: String(promise),
    },
    "[CRITICAL] Unhandled promise rejection — server kept alive; fix the root cause",
  );
});

process.on("uncaughtException", (err: Error) => {
  logger.error(
    { message: err.message, stack: err.stack, code: (err as NodeJS.ErrnoException).code },
    "[CRITICAL] Uncaught exception — server kept alive",
  );
});

main().catch((err: unknown) => {
  logger.error(
    {
      code:    getErrorCode(err),
      message: getSafeErrorMessage(err),
    },
    "Fatal startup error — process will exit",
  );
  process.exit(1);
});
