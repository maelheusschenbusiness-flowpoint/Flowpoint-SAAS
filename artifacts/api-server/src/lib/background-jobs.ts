/**
 * Interrupteur des taches de fond : DISABLE_BACKGROUND_JOBS=1.
 *
 * Objet : permettre a une seconde instance (nouveau service en cours de
 * validation, rollback, deploiement bleu/vert) de demarrer SANS lancer les
 * traitements periodiques, afin qu'ils ne s'executent jamais en double avec
 * ceux de l'instance en production.
 *
 * Ce que l'interrupteur coupe (liste exhaustive, voir BACKGROUND_JOB_NAMES) :
 * des minuteurs et planificateurs lances par le processus lui-meme.
 *
 * Ce qu'il NE coupe PAS — ce n'est donc PAS une isolation complete :
 *  - routes HTTP, authentification, endpoints Stripe/OAuth, health checks ;
 *  - ecritures de schema au demarrage (init*Tables, RLS, reparations) : idempotentes,
 *    deja executees par toute instance ;
 *  - traitements declenches par requete (envoi d'e-mail de connexion, audit lance
 *    a la main, webhooks Stripe recus, POST admin /admin/trial-reminders, flux SSE
 *    /events qui interroge la base par client connecte, agent IA, exports) ;
 *  - petits minuteurs purement en memoire (purge de caches, limiteurs de debit).
 * Une instance « jobs desactives » qui recoit du trafic reel (domaine, webhook)
 * execute donc quand meme ces traitements : ne lui adresser que du trafic de test.
 */

export const BACKGROUND_JOBS_FLAG = "DISABLE_BACKGROUND_JOBS";

/** Taches periodiques lancees au demarrage par startBackgroundJobs(). */
export const BACKGROUND_JOB_NAMES = [
  "monitor-cron: rappels de fin d'essai (e-mails)",
  "monitor-cron: relance des e-mails de cycle de vie",
  "monitor-cron: verification des monitors (requetes HTTP + alertes e-mail)",
  "monitor-cron: rappels d'evenements du calendrier (e-mails)",
  "monitor-cron: audits programmes (lancement des audits dus)",
  "agency-report-scheduler: rapports d'agence planifies (e-mails)",
  "gbp-posting: publication des posts GBP programmes (appel Google reel)",
  "conversion-outbox: relivraison des jalons vers AI Lab",
  "ai-usage-outbox: rejeu des ecritures d'usage IA",
  "signup-cleanup: purge horaire de pending_signups / checkout_post_tokens",
] as const;

const TRUTHY = new Set(["1", "true", "yes", "on"]);

export function backgroundJobsDisabled(
  source: Record<string, string | undefined> = process.env,
): boolean {
  return TRUTHY.has((source[BACKGROUND_JOBS_FLAG] ?? "").trim().toLowerCase());
}
