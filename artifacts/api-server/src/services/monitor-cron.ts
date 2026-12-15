import { pool } from "@workspace/db";
import { logger } from "../lib/logger.js";
import { mailer } from "./mailer.js";
import { store } from "./store.js";
import { startGuardedJob, type GuardedJob } from "../lib/guarded-interval.js";

// ── SEO Alert evaluation ──────────────────────────────────────────────────────

export async function evaluateAlertRulesForAudit(url: string, score: number, orgId: string): Promise<void> {
  if (!orgId) return; // Never evaluate without org scope — prevents cross-tenant leakage
  try {
    {
      const rules = await pool.query(
        `SELECT ar.*, o.owner_email AS org_email
         FROM alert_rules ar
         LEFT JOIN organizations o ON ar.org_id::text = o.id::text
         WHERE ar.enabled = true AND ar.type = 'seo_score' AND ar.org_id = $1`,
        [orgId]
      );
      for (const rule of rules.rows) {
        const configuredSites = (() => {
          try {
            const value = typeof rule.site_urls === "string" ? JSON.parse(rule.site_urls) : rule.site_urls;
            return Array.isArray(value) ? value.map(String).filter(Boolean) : [];
          } catch { return []; }
        })();
        const normalizeSite = (value: string) => {
          try {
            const parsed = new URL(value);
            return `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/, "")}`.toLowerCase();
          } catch { return value.trim().replace(/\/+$/, "").toLowerCase(); }
        };
        const siteMatches = configuredSites.length === 0 || configuredSites.some(site =>
          normalizeSite(site) === normalizeSite(url) ||
          (() => {
            try { return new URL(site).origin.toLowerCase() === new URL(url).origin.toLowerCase(); }
            catch { return false; }
          })()
        );
        const threshold = Number(rule.threshold);
        const { evaluateCondition } = await import("./alert-events-service.js");
        if (siteMatches && evaluateCondition(Number(score), String(rule.operator), threshold)) {
          logger.info({ url, score, rule: rule.name }, "[monitor-cron] Alert rule triggered");
          // BUG-W2-ALT-003: write real alert_event (dedupe by org+rule+day)
          try {
            const { fireAlertEvent } = await import("./alert-events-service.js");
            // dedupeKey is daily — ON CONFLICT targets the open-status partial index
            const dedupeKey = `seo_score_${orgId}_${rule.id}_${new Date().toISOString().slice(0, 10)}`;
            await fireAlertEvent({
              orgId,
              ruleId:      String(rule.id),
              ruleName:    String(rule.name),
              type:        "seo_score",
              metricValue: score,
              threshold:   Number(rule.threshold),
              operator:    String(rule.operator),
              severity:    score < 40 ? "critical" : "warning",
              message:     `${url} — score ${score}/100 (seuil ${rule.operator} ${rule.threshold})`,
              siteUrl:     url,
              dedupeKey,
            });
            // Push real-time SSE so the frontend sidebar badge refreshes immediately
            store.broadcast({ type: "alert:update", eventType: "seo_score", siteUrl: url }, orgId);
          } catch (aeErr) {
            logger.warn({ err: aeErr }, "[monitor-cron] alert_event write failed (non-fatal)");
          }
          try {
            const existingNotification = await pool.query(
              `SELECT id FROM notifications
               WHERE org_id=$1 AND title=$2 AND message=$3 AND created_at >= NOW() - INTERVAL '1 hour'
               LIMIT 1`,
              [orgId, `Alerte SEO : ${String(rule.name)}`, `${url} — score ${score}/100 (seuil: ${rule.threshold})`],
            );
            if (existingNotification.rows[0]) continue;
            await pool.query(
              `INSERT INTO notifications (id, org_id, type, title, message, link, read, created_at)
               VALUES ($1,$2,'warning',$3,$4,$5,false,NOW())`,
              [
                `notif_seo_${Date.now()}_${String(rule.id)}`,
                orgId,
                `Alerte SEO : ${String(rule.name)}`,
                `${url} — score ${score}/100 (seuil: ${rule.threshold})`,
                "/audits",
              ],
            );
          } catch (notificationErr) {
            logger.warn({ err: notificationErr }, "[monitor-cron] PostgreSQL notification write failed");
          }
          const _channels: string[] = (() => { try { const v = typeof rule.channels === "string" ? JSON.parse(rule.channels) : rule.channels; return Array.isArray(v) ? v : ["email"]; } catch { return ["email"]; } })();
          // Recipient: per-rule org owner email from LEFT JOIN organizations.
          // Do NOT use any in-process singleton as a fallback — that causes cross-tenant leakage.
          // If owner_email is NULL (unmigrated org), skip the email rather than send to the wrong address.
          const alertEmail: string | null = _channels.includes("email") ? (rule.org_email || null) : null;
          if (alertEmail) {
            mailer.sendSeoAlert({
              to: String(alertEmail),
              orgId: String(rule.org_id),
              ruleName: String(rule.name),
              url,
              score,
              threshold: Number(rule.threshold),
              operator: String(rule.operator),
            }).catch(() => {});
          }
        }
      }
    }
  } catch (err) {
    logger.debug({ err }, "[monitor-cron] evaluateAlertRulesForAudit error (non-fatal)");
  }
}

// ── Trial-ending reminder (J-3) ───────────────────────────────────────────────
//
// Runs once at startup, then every 6 h.
// Selects orgs where:
//   • subscription_status = 'trialing'         → still on trial
//   • the UTC calendar end date is exactly three calendar days away
//   • trial_ending_notified_at IS NULL          → not yet sent
//   • email IS NOT NULL                         → can receive email
// An atomic UPDATE claim prevents two app instances from sending the same email.

export async function checkTrialEndingReminders(signal?: AbortSignal): Promise<void> {
  logger.info("[trial-cron] Running trial-ending reminder check");
  // Pas de connexion reservee : l'envoi d'e-mail (appel externe) se fait SANS
  // client retenu. Chaque requete emprunte puis rend une connexion du pool.
  try {
    // Claim exactly J-3 candidates in one statement. The claim happens BEFORE
    // delivery: a concurrent process cannot duplicate an important reminder.
    // If delivery fails, the claim is cleared below so the next scheduled run
    // can retry.
    const { rows } = await pool.query<{
      org_id: string;
      email: string;
      first_name: string | null;
      plan: string;
      trial_ends_at: Date;
    }>(`
      WITH candidates AS (
        SELECT id
        FROM organizations
        WHERE subscription_status = 'trialing'
          AND trial_ends_at IS NOT NULL
          AND (trial_ends_at AT TIME ZONE 'UTC')::date = ((NOW() AT TIME ZONE 'UTC')::date + 3)
          AND trial_ending_notified_at IS NULL
          AND owner_email IS NOT NULL
          AND owner_email != ''
        FOR UPDATE SKIP LOCKED
      )
      UPDATE organizations o
      SET trial_ending_notified_at = NOW()
      FROM candidates c
      WHERE o.id = c.id
      RETURNING o.id AS org_id, o.owner_email AS email, o.owner_first_name AS first_name, o.plan, o.trial_ends_at
    `);

    if (rows.length === 0) {
      logger.info("[trial-cron] No trial-ending candidates found");
      return;
    }

    logger.info({ count: rows.length }, "[trial-cron] Trial-ending candidates found");

    for (const row of rows) {
      // Annulation cooperative : les lignes non traitees gardent leur
      // reclamation levee pour la prochaine execution.
      if (signal?.aborted) {
        await pool.query(`UPDATE organizations SET trial_ending_notified_at = NULL WHERE id = $1`, [row.org_id]).catch(() => {});
        continue;
      }
       const daysLeft = 3;

      try {
        const result = await mailer.sendTrialEnding({
          to: row.email,
          orgId: row.org_id,
          name: row.first_name ?? row.email.split("@")[0] ?? "there",
          daysLeft,
          plan: row.plan ?? "standard",
        });

        if (result.ok) {
          logger.info(
            { orgId: row.org_id, email: row.email, daysLeft, emailId: result.id },
            "[trial-cron] Trial-ending email sent OK"
          );
        } else {
          await pool.query(
            `UPDATE organizations SET trial_ending_notified_at = NULL WHERE id = $1`,
            [row.org_id],
          );
          logger.warn(
            { orgId: row.org_id, email: row.email, error: result.error },
            "[trial-cron] Trial-ending email FAILED (mailer error)"
          );
        }
      } catch (sendErr) {
        await pool.query(
          `UPDATE organizations SET trial_ending_notified_at = NULL WHERE id = $1`,
          [row.org_id],
        ).catch(() => {});
        logger.error(
          { orgId: row.org_id, email: row.email, err: sendErr },
          "[trial-cron] Trial-ending email FAILED (unexpected error)"
        );
      }
    }
  } catch (err) {
    logger.warn({ err }, "[trial-cron] checkTrialEndingReminders query error (non-fatal) — skipping");
  }
}

// Provider failures must not make lifecycle onboarding messages disappear
// merely because Stripe has already acknowledged a webhook. Each email has a
// durable claim on organizations; failed sends release that claim for this
// bounded retry pass.
export async function retryLifecycleEmails(signal?: AbortSignal): Promise<void> {
  // Pas de connexion reservee pendant les envois d'e-mail (appels externes).
  try {
    const { rows } = await pool.query<{
      id: string; owner_email: string; owner_first_name: string | null; plan: string; trial_ends_at: Date | string | null;
      welcome_email_sent_at: Date | null; trial_started_email_sent_at: Date | null;
    }>(`
      SELECT id, owner_email, owner_first_name, plan, trial_ends_at,
             welcome_email_sent_at, trial_started_email_sent_at
      FROM organizations
      WHERE status = 'active' AND owner_email IS NOT NULL AND owner_email != ''
        AND ((welcome_email_eligible_at IS NOT NULL AND welcome_email_sent_at IS NULL)
          OR (subscription_status = 'trialing' AND trial_ends_at IS NOT NULL
              AND trial_started_email_eligible_at IS NOT NULL AND trial_started_email_sent_at IS NULL))
      ORDER BY updated_at ASC LIMIT 50
    `);
    for (const row of rows) {
      if (signal?.aborted) break; // reprise a la prochaine execution (reclamations non prises)
      const name = row.owner_first_name || row.owner_email.split("@")[0] || "Utilisateur";
      if (!row.welcome_email_sent_at) {
        const claim = await pool.query(
          `UPDATE organizations SET welcome_email_claimed_at = NOW()
           WHERE id = $1 AND welcome_email_eligible_at IS NOT NULL
             AND welcome_email_sent_at IS NULL
             AND (welcome_email_claimed_at IS NULL OR welcome_email_claimed_at < NOW() - INTERVAL '15 minutes')
           RETURNING id`,
          [row.id],
        );
        if (claim.rowCount) {
          const result = await mailer.sendWelcome({ to: row.owner_email, orgId: row.id, name });
          await pool.query(
            result.ok
              ? `UPDATE organizations SET welcome_email_sent_at = NOW(), welcome_email_claimed_at = NULL WHERE id = $1`
              : `UPDATE organizations SET welcome_email_claimed_at = NULL WHERE id = $1`,
            [row.id],
          );
        }
      }
      if (!row.trial_started_email_sent_at && row.trial_ends_at) {
        const claim = await pool.query(
          `UPDATE organizations SET trial_started_email_claimed_at = NOW()
           WHERE id = $1 AND trial_started_email_eligible_at IS NOT NULL
             AND trial_started_email_sent_at IS NULL
             AND (trial_started_email_claimed_at IS NULL OR trial_started_email_claimed_at < NOW() - INTERVAL '15 minutes')
           RETURNING id`,
          [row.id],
        );
        if (claim.rowCount) {
          const result = await mailer.sendTrialStarted({
            to: row.owner_email, orgId: row.id, name, plan: row.plan || "standard", trialEndsAt: new Date(row.trial_ends_at).toISOString(),
          });
          await pool.query(
            result.ok
              ? `UPDATE organizations SET trial_started_email_sent_at = NOW(), trial_started_email_claimed_at = NULL WHERE id = $1`
              : `UPDATE organizations SET trial_started_email_claimed_at = NULL WHERE id = $1`,
            [row.id],
          );
        }
      }
    }
  } catch (err) {
    logger.warn({ err }, "[lifecycle-email-cron] Retry pass failed");
  }
}

// ── Cron scheduler ────────────────────────────────────────────────────────────

// ── Calendar event reminders ──────────────────────────────────────────────────
//
// Runs every minute. Selects calendar_events where reminder > 0 and the
// notification window has opened (event_time - reminder minutes <= NOW()),
// but the event hasn't passed more than 1 hour ago (avoids spamming stale events).
// Notifications are deduplicated via a deterministic id that encodes both the
// event id AND the minute-precision epoch of when the reminder fires:
//   `cal_${event.id}_${reminderMinuteEpoch}`
// This means a rescheduled event (new date/time or new reminder offset) gets a
// fresh notification ID and will fire again, while an unchanged event that has
// already notified is suppressed by ON CONFLICT DO NOTHING.

export async function checkCalendarReminders(): Promise<void> {
  try {
    // Requete ciblee : seuls les evenements dont la fenetre de rappel est
    // OUVERTE (rappel declenche, evenement passe depuis au plus 1 h) sortent de
    // la base. Avant, TOUS les evenements avec rappel de TOUTES les organisations
    // etaient lus a chaque minute puis filtres en JavaScript.
    //
    //  - `date` et `start_time` sont du TEXTE : chaque conversion est precedee
    //    d'un CASE qui valide le format, pour qu'une ligne mal formee donne NULL
    //    (donc exclue) au lieu de faire echouer toute la requete.
    //  - Pre-filtre sur `date` (comparaison de chaines ISO) : borne basse = hier
    //    UTC ; borne haute = jour de l'evenement ramene par son propre rappel.
    //  - `event_ts` est un TIMESTAMP sans fuseau (heure murale). Son epoch cote
    //    JavaScript, utilise dans l'identifiant de notification, est inchange :
    //    les rappels deja envoyes ne sont donc pas renvoyes apres deploiement.
    const { rows } = await pool.query<{
      id: string;
      title: string;
      org_id: string;
      reminder: number;
      event_ts: Date;
    }>(`
      SELECT id, title, org_id, reminder, event_ts
      FROM (
        SELECT
          id, title, org_id, reminder,
          CASE
            WHEN date ~ '^\\d{4}-\\d{2}-\\d{2}$'
             AND COALESCE(NULLIF(start_time, ''), '09:00:00') ~ '^\\d{1,2}:\\d{2}(:\\d{2})?$'
            THEN (date::DATE)
                 + COALESCE(NULLIF(start_time, ''), '09:00:00')::TIME
                 - (reminder * INTERVAL '1 minute')
          END AS event_ts
        FROM calendar_events
        WHERE reminder > 0
          AND date >= to_char((NOW() AT TIME ZONE 'UTC')::date - 1, 'YYYY-MM-DD')
          AND date <= to_char((NOW() AT TIME ZONE 'UTC') + (reminder * INTERVAL '1 minute'), 'YYYY-MM-DD')
      ) c
      WHERE event_ts IS NOT NULL
        AND event_ts <= (NOW() AT TIME ZONE 'UTC')
        AND event_ts >= (NOW() AT TIME ZONE 'UTC') - INTERVAL '1 hour'
    `);

    if (rows.length === 0) return;

    logger.info({ count: rows.length }, "[calendar-cron] Calendar reminders due");

    // Un seul aller-retour pour tous les rappels. L'identifiant encode
    // l'evenement ET la minute du declenchement ; ON CONFLICT DO NOTHING le rend
    // idempotent, y compris si deux instances executent ce tick en meme temps.
    const ids: string[] = [];
    const orgs: string[] = [];
    const titles: string[] = [];
    const messages: string[] = [];
    for (const row of rows) {
      const reminderMinuteEpoch = Math.floor(new Date(row.event_ts).getTime() / 60_000);
      ids.push(`cal_${row.id}_${reminderMinuteEpoch}`);
      orgs.push(row.org_id);
      titles.push(`Rappel : ${row.title}`);
      messages.push(`Votre événement « ${row.title} » commence dans ${row.reminder} minute${row.reminder > 1 ? 's' : ''}.`);
    }
    await pool.query(
      `INSERT INTO notifications (id, org_id, type, title, message, link, read, created_at)
       SELECT n.id, n.org_id, 'calendar_reminder', n.title, n.message, '/calendar', false, NOW()
       FROM unnest($1::text[], $2::text[], $3::text[], $4::text[]) AS n(id, org_id, title, message)
       ON CONFLICT (id) DO NOTHING`,
      [ids, orgs, titles, messages],
    );
  } catch (err) {
    logger.warn({ err }, "[calendar-cron] checkCalendarReminders error (non-fatal)");
  }
}

const TRIAL_CRON_INTERVAL_MS = 6 * 60 * 60 * 1000; // every 6 h, exact J-3 claim
const MONITOR_HEALTH_INTERVAL_MS = 60 * 1000; // check every 1 min which monitors are due

async function runMonitorHealthTick(signal?: AbortSignal): Promise<void> {
  const { markCronRun } = await import("../workers/cron-scheduler.js");
  try {
    const { checkAllMonitorsDue } = await import("../routes/monitors.js");
    const { checked, errors } = await checkAllMonitorsDue(signal);
    if (checked > 0) {
      logger.info({ checked, errors }, "[monitor-cron] Background monitor health tick");
    }
    markCronRun("monitor-health", errors > 0 && checked === errors ? "error" : "idle");
  } catch (err) {
    logger.warn({ err }, "[monitor-cron] runMonitorHealthTick failed (non-fatal)");
    markCronRun("monitor-health", "error");
  }
}

/**
 * Calendrier des taches de fond. Les quatre taches a la minute sont decalees
 * dans la minute (5 s, 20 s, 35 s, 50 s) au lieu de partir ensemble : au plus
 * une rafale de connexions a la fois par instance. Les taches a 6 h sont lancees
 * apres, a 65 s et 80 s. La cadence de chaque tache est inchangee.
 */
export const MONITOR_CRON_SCHEDULE = [
  { name: "monitor-health",      intervalMs: MONITOR_HEALTH_INTERVAL_MS, initialDelayMs:  5_000 },
  { name: "calendar-reminders",  intervalMs: MONITOR_HEALTH_INTERVAL_MS, initialDelayMs: 20_000 },
  { name: "scheduled-audits",    intervalMs: MONITOR_HEALTH_INTERVAL_MS, initialDelayMs: 35_000 },
  { name: "scheduled-workflows", intervalMs: MONITOR_HEALTH_INTERVAL_MS, initialDelayMs: 50_000 },
  { name: "trial-ending",        intervalMs: TRIAL_CRON_INTERVAL_MS,     initialDelayMs: 65_000 },
  { name: "lifecycle-emails",    intervalMs: TRIAL_CRON_INTERVAL_MS,     initialDelayMs: 80_000 },
] as const;

let startedJobs: GuardedJob[] = [];

export function stopMonitorCron(): void {
  for (const job of startedJobs) job.stop();
  startedJobs = [];
}

export function startMonitorCron(): void {
  if (startedJobs.length > 0) return; // idempotent : jamais deux jeux de timers
  logger.info("[monitor-cron] Monitor cron started");

  const bodies: Record<(typeof MONITOR_CRON_SCHEDULE)[number]["name"], (signal: AbortSignal) => Promise<unknown>> = {
    "monitor-health":      runMonitorHealthTick,
    "calendar-reminders":  () => checkCalendarReminders(),
    "scheduled-audits":    () => runScheduledAuditsTickSafe(),
    "scheduled-workflows": () => runScheduledWorkflowsTickSafe(),
    "trial-ending":        checkTrialEndingReminders,
    "lifecycle-emails":    retryLifecycleEmails,
  };
  startedJobs = MONITOR_CRON_SCHEDULE.map((cfg) =>
    startGuardedJob({ ...cfg, run: bodies[cfg.name] }),
  );
}

async function runScheduledAuditsTickSafe(): Promise<void> {
  const { markCronRun } = await import("../workers/cron-scheduler.js");
  try {
    const { runScheduledAuditsTick } = await import("./audit-schedule-cron.js");
    const { due, launched, skippedDuplicates } = await runScheduledAuditsTick();
    if (due > 0) {
      logger.info({ due, launched, skippedDuplicates }, "[monitor-cron] scheduled audits tick");
    }
    markCronRun("audit-scheduler", "idle");
  } catch (err) {
    logger.warn({ err }, "[monitor-cron] runScheduledAuditsTickSafe failed (non-fatal)");
    markCronRun("audit-scheduler", "error");
  }
}

async function runScheduledWorkflowsTickSafe(): Promise<void> {
  const { markCronRun } = await import("../workers/cron-scheduler.js");
  try {
    const { runWorkflowSchedulerTick } = await import("./workflow-schedule-cron.js");
    const { synced, recovered } = await runWorkflowSchedulerTick();
    if (synced || recovered) logger.info({ synced, recovered }, "[monitor-cron] scheduled AI workflow tick");
    markCronRun("workflow-scheduler", "idle");
  } catch (err) {
    logger.warn({ err }, "[monitor-cron] runScheduledWorkflowsTickSafe failed (non-fatal)");
    markCronRun("workflow-scheduler", "error");
  }
}
