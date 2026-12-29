import type { Pool } from "pg";
import { logger } from "../lib/logger.js";
import { backgroundJobsDisabled, BACKGROUND_JOB_NAMES } from "../lib/background-jobs.js";
import { startMonitorCron } from "./monitor-cron.js";
import { purgeAbandonedSignups } from "./signup-cleanup.js";

/**
 * Demarre les taches de fond du processus. Code deplace depuis index.ts sans
 * changement de comportement ; seule difference : DISABLE_BACKGROUND_JOBS=1
 * court-circuite l'ensemble (voir lib/background-jobs.ts pour la portee exacte).
 * Retourne true si les taches ont ete lancees.
 */
export function startBackgroundJobs(pool: Pick<Pool, "connect">): boolean {
  if (backgroundJobsDisabled()) {
    logger.warn(
      { disabled: BACKGROUND_JOB_NAMES },
      "[background-jobs] DISABLE_BACKGROUND_JOBS actif — aucune tache de fond demarree (les routes HTTP, Stripe et les health checks restent actifs)",
    );
    return false;
  }

  startMonitorCron();
  import("./agency-report-scheduler.js")
    .then(({ startAgencyReportScheduler }) => startAgencyReportScheduler())
    .catch(err => logger.warn({ err }, "[agency-report-scheduler] not started"));

  // GBP Posting : publication des posts programmes echus (appel Google reel, jamais simule).
  import("./gbp-posting-service.js")
    .then(({ startGBPPostScheduler }) => startGBPPostScheduler())
    .catch((err) => logger.warn({ err }, "[gbp-posting] scheduler not started"));

  // Durable recovery of AI usage writes that failed after provider consumption
  // (idempotent replays — survives restarts, unlike in-process timers).
  // Conversion B : relivrer les jalons qu'AI Lab n'a pas encore accuses.
  import("../lib/conversion-outbox.js")
    .then(({ startConversionOutboxWorker }) => startConversionOutboxWorker())
    .catch((err) => logger.warn({ err }, "[AI Lab] conversion outbox worker not started"));

  import("./ai-engine.js")
    .then(({ startAiUsageOutboxWorker }) => startAiUsageOutboxWorker())
    .catch((err) => logger.warn({ err }, "[AI] usage outbox worker not started"));

  // Cleanup cron: purge expired pending_signups and checkout_post_tokens every hour
  setInterval(async () => {
    const client = await pool.connect();
    try {
      const purged = await purgeAbandonedSignups(client);
      if (purged.pendingSignups || purged.checkoutPostTokens || purged.legacyPendingUsers || purged.legacyOrgSettingsShells) {
        logger.info({
          purgedPendingSignups: purged.pendingSignups, purgedPostTokens: purged.checkoutPostTokens,
          purgedLegacyPendingUsers: purged.legacyPendingUsers, purgedLegacyOrgSettingsShells: purged.legacyOrgSettingsShells,
        }, "[signup-cleanup] Purged expired signup records");
      }
    } catch (e) {
      logger.warn({ e }, "[signup-cleanup] Cleanup failed (non-fatal)");
    } finally {
      client.release();
    }
  }, 60 * 60 * 1000); // every hour
  return true;
}
