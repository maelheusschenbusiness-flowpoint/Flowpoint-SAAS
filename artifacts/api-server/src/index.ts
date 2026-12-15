import { env } from "./lib/env.js";
import { logger } from "./lib/logger.js";
import { enforceSecurityConfig } from "./lib/security-config.js";
import { getPublishableKey, getStripeKey, getStripeKeyPairMode } from "./services/stripe-factory.js";
import { plansRepliantSurPrixLive } from "./lib/plans.js";
import { verifierCibleBase, lireCible, decrireCibleSurement } from "./services/garde-cible-base.js";
import { attestResolvedPool } from "./services/db-startup-attestation.js";
import app from "./app.js";
import { pool, probeAppUserRole } from "@workspace/db";
import { initMissionsTables } from "./services/init-missions.js";
import { initAutomationTables } from "./services/init-automation.js";
import { initMonitorsTables } from "./services/init-monitors.js";
import { initDataTables } from "./services/init-data-tables.js";
import { initRlsSetup } from "./services/init-rls-setup.js";
import { runRlsMigrationIfNeeded } from "./services/init-rls-migration.js";
import { ensureCheckoutPostTokensSchema } from "./services/init-checkout-post-tokens.js";
import { ensureBsOwnershipSchema } from "./services/init-bs-ownership.js";
import { initAiMigration } from "./services/init-ai-migration.js";
import { initPhase1Users } from "./services/init-phase1-users.js";
import { reportSchemaGateStatus } from "./services/schema-gate-status.js";
import { initAgentTables } from "./services/init-agent-tables.js";
import { ensureGbpPerformanceSettingsSchema } from "./services/init-gbp-performance-settings.js";
import { ensureGscOAuthSchema } from "./services/init-gsc-oauth-schema.js";
import { ensureReplacementAddonTables } from "./services/init-replacement-addon-tables.js";
import { startMonitorCron } from "./services/monitor-cron.js";
import { startPoolMonitor } from "./services/pool-monitor.js";
import { startGBPPostScheduler } from "./services/gbp-posting-service.js";
import { runCriticalStartupStep, getErrorCode, getSafeErrorMessage } from "./lib/startup-retry.js";

import { fetchBorne, DELAIS } from "./lib/fetch-borne.js";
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

  // ── 0 bis. La base visee est-elle bien celle de ce service ? ──────────────
  //
  // Ce serveur modifie le schema a chaque demarrage (initDataTables,
  // initRlsSetup, runRlsMigrationIfNeeded, initPhase1Users, reconcileSchema).
  // Un DATABASE_URL copie d'un service a l'autre suffirait donc a reecrire le
  // schema d'une base qui n'est pas la sienne. La garde arrive avant toute
  // ecriture, et avant meme la premiere connexion.
  {
    const isRenderTest =
      process.env["RENDER_SERVICE_NAME"]?.trim().toLowerCase() === "flowpoint-test" ||
      process.env["RENDER_GIT_BRANCH"] === "Test-Replit";
    try {
      if (isRenderTest) {
        const attestation = await attestResolvedPool(pool);
        process.stdout.write(`${JSON.stringify(attestation)}\n`);
        if (attestation.status !== "PASS") {
          process.exit(1);
        }
      } else {
        const { verifiee, cible } = verifierCibleBase();
        if (verifiee && cible) {
          logger.info(`[Base] cible declaree confirmee : ${decrireCibleSurement(cible)}`);
        } else {
          logger.warn(
            "[Base] DB_HOTE_ATTENDU non posee — cible non attestee."
          );
        }
      }
    } catch (err) {
      logger.fatal("[Base] FATAL : la cible de base ne correspond pas a la declaration.");
      process.exit(1);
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
    const keyPair    = getStripeKeyPairMode(activeKey);
    const pubKey     = getPublishableKey(activeKey);
    const isTestKey  = keyPair.secretMode === "TEST";
    const isTestPub  = keyPair.publishableMode === "TEST";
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
        "[Stripe] FATAL: NODE_ENV=production but the resolved publishable key " +
        "is in TEST mode. Set STRIPE_PUBLISHABLE_KEY or PUBLIC_STRIPE_API_KEY " +
        "to a pk_live_ value before deploying. Server will not start."
      );
      process.exit(1);
    }

    // Safe startup log — mode only, never the key value
    const stripeMode   = keyPair.secretMode;
    // Le journal applique la meme isolation que le routeur : une seule cle
    // de signature est choisie selon le mode de la cle Stripe active.
    const isLiveKey    = activeKey.startsWith("sk_live_");
    const webhookSec   = isTestKey
      ? process.env["STRIPE_TEST_WEBHOOK_SECRET"]
      : isLiveKey
        ? (process.env["STRIPE_WEBHOOK_SECRET"] || process.env["STRIPE_WEBHOOK_SECRET_RENDER"])
        : "";
    const webhookMode  = webhookSec
      ? (isTestKey ? "TEST" : "LIVE")
      : "NOT CONFIGURED";
    const pubDisplay   = pubKey
      ? `${keyPair.publishableMode} (${pubKey.slice(0, 7)}…)`
      : keyPair.publishableMode;

    logger.info(
      `[Stripe] mode: ${stripeMode} | webhook: ${webhookMode} | publishable: ${pubDisplay}`
    );

    // En mode test, un plan sans STRIPE_TEST_PRICE_ID_* retombe sur son prix
    // LIVE. Stripe refuse alors la session Checkout (« No such price … exists
    // in live mode »). Mesure du 18/10/2026 sur flowpoint-test : `pro` et
    // `ultra` etaient dans ce cas, et seul `standard` fonctionnait. Rien ne le
    // signalait avant l'echec cote Stripe.
    const replis = plansRepliantSurPrixLive(activeKey);
    if (replis.length > 0) {
      logger.error(
        {
          plans:               replis.map((r) => r.plan),
          variablesAttendues:  replis.map((r) => r.variableAttendue),
        },
        "[Stripe] MODE TEST : " + replis.length + " plan(s) retombent sur un prix LIVE. " +
        "Stripe refusera leur session Checkout. Posez : " +
        replis.map((r) => r.variableAttendue).join(", ")
      );
    }
  }

  // 1. Verify the DB is reachable before any init that assumes a connection.
  await runCriticalStartupStep("database connection", async () => {
    await pool.query("SELECT 1");
    logger.info("Database connection OK");
  });

  // 2. Check if Pre-Deploy already ran all migrations (fast path for Render).
  const migrated = await schemaAlreadyMigrated();

  if (migrated) {
    // ── Fast path: Pre-Deploy has already run. ─────────────────────────────
    // Only probe the app_user role (cheap: 2 queries) so withOrgDb() knows
    // whether to use SET ROLE or GUC-only mode.
    // Ce chemin est choisi sur un seul signal : la table `audits` existe. Cela
    // ne dit RIEN de l'execution de migrate.mjs — l'ancien message affirmait
    // « Pre-Deploy completed », ce qui est faux sur un service sans Pre-Deploy
    // configure (cas constate en production le 13/10/2026).
    logger.info("[startup] table `audits` presente — init complet non rejoue (voir [schema-gate] pour l'etat reel de la porte)");
    await runCriticalStartupStep("app_user role probe", probeAppUserRole);
    // initDataTables is intentionally skipped on this fast path. Keep this
    // small add-on schema repair on every startup so a stale migration marker
    // cannot leave GBP settings unavailable.
    await runCriticalStartupStep("GBP performance settings schema", async () => {
      const client = await pool.connect();
      try {
        await ensureGbpPerformanceSettingsSchema(client);
      } finally {
        client.release();
      }
    });
    // Meme reparation pour le schema OAuth Search Console (bloc v3 jamais rejoue
    // quand le marqueur est pose) : additive, idempotente.
    await runCriticalStartupStep("GSC OAuth schema", async () => {
      const client = await pool.connect();
      try {
        await ensureGscOAuthSchema(client);
      } finally {
        client.release();
      }
    });
    // Same stale-marker repair for the replacement add-on tables (created only
    // inside the one-time missing-production-tables-v3 block otherwise).
    await runCriticalStartupStep("Replacement add-on tables schema", async () => {
      const client = await pool.connect();
      try {
        await ensureReplacementAddonTables(client);
      } finally {
        client.release();
      }
    });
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
        // checkout_post_tokens : schema ET policies d'isolation poses ensemble.
        // Voir services/init-checkout-post-tokens.ts — la table portait org_id
        // sans aucune policy tant qu'une passe RLS ulterieure n'etait pas
        // passee, et l'ordre de ces deux etapes asynchrones n'etait pas garanti.
        await ensureCheckoutPostTokensSchema(client);
        // Appartenance des moniteurs BetterStack. Volontairement best-effort
        // et independante de la migration V1 : si la table manque, le service
        // BetterStack refuse tout (voir monitorsDeLOrganisation) et le
        // monitoring natif n'est pas affecte. Le journal dit laquelle des deux
        // situations est en cours, pour que la presence soit verifiable.
        try {
          await ensureBsOwnershipSchema(client);
          logger.info("[startup] bs_monitor_ownership ensured");
        } catch (err: unknown) {
          logger.error({ err }, "[startup] bs_monitor_ownership ABSENTE — BetterStack refusera toute operation client");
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

    // `initRlsSetup` reste ici : il cree le role app_user, lui accorde les
    // droits et pose les DEFAULT PRIVILEGES, qui couvriront les tables creees
    // ensuite. C'est le durcissement RLS lui-meme qui doit attendre.
    await runCriticalStartupStep("init-rls-setup", initRlsSetup);
    await runCriticalStartupStep("app_user role probe", probeAppUserRole);
    // init-data-tables MUST run first: creates organizations, org_settings
    // and all core tables that init-missions/automation/monitors depend on.
    await runCriticalStartupStep("init-data-tables", initDataTables);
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

  // ── Durcissement RLS : EN DERNIER, ET POUR LES DEUX CHEMINS ───────────────
  //
  // DEFAUT MESURE LE 18/10/2026, en construisant la base de test depuis zero,
  // puis en deux temps.
  //
  // D'abord : dans le chemin complet, cette etape passait AVANT
  // `init-data-tables`, `init-missions`, `init-automation`, `init-monitors` et
  // `init-agent-tables`. Sur une base neuve ces tables n'existent pas encore :
  // elles n'obtenaient ni RLS ni policy, et la sentinelle de la migration
  // etait posee ensuite comme si tout etait en ordre. Mesure : 106 tables,
  // 97 a `org_id`, 36 d'entre elles SANS RLS — les tables missions, monitors,
  // automation, team et audits. `/api/healthz/ready` repondait 503 en les
  // listant, et il avait raison.
  //
  // Ensuite, et c'est ce qui rendait la premiere correction inoperante : des
  // que `audits` existe, le demarrage prend le chemin RAPIDE, qui ne contenait
  // AUCUNE etape de durcissement. Corriger l'ordre du chemin complet ne
  // suffisait donc pas — il ne sera plus jamais rejoue sur cette base, et les
  // 36 tables seraient restees sans RLS indefiniment. C'est aussi pourquoi la
  // production, qui prend toujours le chemin rapide, ne s'est jamais reparee
  // d'elle-meme.
  //
  // L'etape est donc hors du `if/else` : elle clot les deux chemins. Elle est
  // idempotente et gardee par une sentinelle — sur une base deja saine, c'est
  // un no-op de quelques millisecondes.
  await runCriticalStartupStep("rls-migration", runRlsMigrationIfNeeded);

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
      const resp = await fetchBorne("https://api.resend.com/domains", {
        headers: { Authorization: `Bearer ${resendKey}` },
      }, DELAIS.courriel);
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
  // ── Sonde d'observabilite du schema — ne refuse jamais le demarrage ────────
  // migrate.mjs peut refuser une base : il tourne avant la mise en ligne. Ici,
  // un refus ferait tomber un service en production ; on se contente donc de
  // dire ce qui est, et de le dire fort.
  await reportSchemaGateStatus(pool);

  const server = app.listen(PORT, () => {
    logger.info(`FlowPoint API listening on port ${PORT} (${env.NODE_ENV})`);
    startPoolMonitor();
    startMonitorCron();
    import("./services/agency-report-scheduler.js")
      .then(({ startAgencyReportScheduler }) => startAgencyReportScheduler())
      .catch(err => logger.warn({ err }, "[agency-report-scheduler] not started"));
    // Do not publish real GBP content from development/test servers.
    if (env.NODE_ENV === "production") startGBPPostScheduler();

    // Durable recovery of AI usage writes that failed after provider consumption
    // (idempotent replays — survives restarts, unlike in-process timers).
    // Conversion B : relivre les jalons qu'AI Lab n'a pas encore accuses.
    import("./lib/conversion-outbox.js")
      .then(({ startConversionOutboxWorker }) => startConversionOutboxWorker())
      .catch((err) => logger.warn({ err }, "[AI Lab] conversion outbox worker not started"));

    import("./services/ai-engine.js")
      .then(({ startAiUsageOutboxWorker }) => startAiUsageOutboxWorker())
      .catch((err) => logger.warn({ err }, "[AI] usage outbox worker not started"));

    // Cleanup cron: purge expired pending_signups and checkout_post_tokens every hour
    setInterval(async () => {
      const client = await pool.connect();
      try {
        const ps = await client.query(
          `DELETE FROM pending_signups WHERE expires_at < NOW() - INTERVAL '1 hour' RETURNING token`
        );
        const ct = await client.query(
          `DELETE FROM checkout_post_tokens WHERE expires_at < NOW() - INTERVAL '1 hour' RETURNING stripe_session_id`
        );
        if (ps.rowCount || ct.rowCount) {
          logger.info({ purgedPendingSignups: ps.rowCount, purgedPostTokens: ct.rowCount },
            "[signup-cleanup] Purged expired signup records");
        }
      } catch (e) {
        logger.warn({ e }, "[signup-cleanup] Cleanup failed (non-fatal)");
      } finally {
        client.release();
      }
    }, 60 * 60 * 1000); // every hour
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
