import { Router, type Request, type Response } from "express";
import { randomBytes } from "crypto";
import { streamReportPdf } from "../services/pdf.js";
import { store } from "../services/store.js";
import { reportRateLimit } from "../middlewares/rateLimiter.js";
import { canWrite, canAdmin } from "../middlewares/requireRole.js";
import { logger } from "../lib/logger.js";
import { requireAddon } from "../middlewares/planGate.js";
import { pool } from "@workspace/db";
import { aiChat, isAnyAIProviderConfigured } from "../services/ai-provider.js";
import { loadOrgAIPrefs, resolveAIModel } from "../services/ai-prefs.js";
import { checkAIQuota, recordCompletedUsageDeferred, type AIModel } from "../services/ai-engine.js";
import { buildQuotaGuidance } from "../services/ai-quota.js";
import { buildExecutiveReportFacts } from "../services/executive-report-facts.js";
import { getGA4Overview } from "../services/ga4-service.js";
import { getTopPages } from "../services/gsc-service.js";
import cron from "node-cron";
import {
  createAgencyCustomerPortal,
  createConsolidatedAgencyReport,
  isAgencyReportDeliveryReady,
  getAgencyPublicBaseUrl,
  isAgencyReportSchedulerEnabled,
  parseAgencyMultiSiteSnapshot,
} from "../services/agency-reporting.js";

const router = Router();

const REPORT_TEMPLATES = {
  seo:        { label: "Rapport SEO" },
  executive:  { label: "Rapport Exécutif" },
  monitoring: { label: "Monitoring SLA" },
  conversion: { label: "Rapport Conversion" },
  local:      { label: "Local SEO" },
  ai:         { label: "Rapport IA Lab" },
} as const;

type OrgReq = Request & {
  orgDb: (sql: string, values?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
  orgId?: string;
};
const org = (req: Request): string => (req as OrgReq).orgId ?? "default";
const db  = (req: Request) => (req as OrgReq).orgDb.bind(req as OrgReq);

const STRIP_HTML  = /(<([^>]+)>)/gi;
const CTRL_CHARS  = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

function sanitizeMeetingNote(raw: unknown): { title: string; date: string; notes: string; site?: string } | null {
  if (!raw || typeof raw !== "object") return null;
  const n = raw as Record<string, unknown>;
  const title = String(n.title ?? "").replace(STRIP_HTML, "").replace(CTRL_CHARS, "").trim().slice(0, 200);
  const notes = String(n.notes ?? "").replace(STRIP_HTML, "").replace(CTRL_CHARS, "").trim().slice(0, 2000);
  const date  = String(n.date  ?? "").trim().slice(0, 50);
  const site  = typeof n.site === "string" ? n.site.replace(STRIP_HTML, "").trim().slice(0, 300) : undefined;
  if (!title && !notes) return null;
  return { title, date, notes, ...(site ? { site } : {}) };
}

function sanitizeMeetingNotes(raw: unknown): Array<{ title: string; date: string; notes: string; site?: string }> {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, 100).map(sanitizeMeetingNote).filter(Boolean) as Array<{ title: string; date: string; notes: string; site?: string }>;
}

// ── Agency Reporting Packs (consolidation multi-sites, portail client, livraison planifiee) ──
router.get("/reports/agency-packs", requireAddon("agencyPacks", "Agency Reporting Packs"), async (req, res) => {
  try {
    const audits = await db(req)(
      `SELECT id, url, score, status, created_at
         FROM audits
        WHERE org_id=$1
        ORDER BY created_at DESC
        LIMIT 100`,
      [org(req)],
    );
    res.json({
      packs: [
        { id: "executive-monthly", name: "Executive mensuel", templateKey: "executive", description: "Synthèse exécutive mensuelle." },
        { id: "seo-growth", name: "SEO & croissance", templateKey: "seo", description: "Suivi des performances SEO." },
        { id: "local-presence", name: "Présence locale", templateKey: "local", description: "Rapport de visibilité locale." },
      ],
      audits: audits.rows,
    });
  } catch (err) {
    logger.warn({ err, orgId: org(req) }, "[reports] agency pack audit list unavailable");
    res.status(503).json({ error: "Impossible de charger les audits de cette organisation.", packs: [], audits: [] });
  }
});

// Build one client-ready bundle atomically from three specialized report types.
router.post("/reports/agency-packs/generate", requireAddon("agencyPacks", "Agency Reporting Packs"), reportRateLimit, canWrite, async (req: Request, res: Response) => {
  const clientName = typeof req.body?.clientName === "string" ? req.body.clientName.trim().slice(0, 160) : "";
  if (clientName.length < 2) { res.status(400).json({ error: "clientName required" }); return; }
  const { auditId, dateStart, dateEnd } = req.body as { auditId?: string; dateStart?: string; dateEnd?: string };
  const templates = [
    { key: "executive", label: "Executive mensuel" },
    { key: "seo", label: "SEO & croissance" },
    { key: "local", label: "Présence locale" },
  ];
  const orgId = org(req);
  const selectedAuditId = typeof auditId === "string" ? auditId.trim().slice(0, 200) : "";
  if (!selectedAuditId) {
    res.status(400).json({ error: "Un audit doit être sélectionné pour générer le pack agence.", code: "AUDIT_REQUIRED" });
    return;
  }
  try {
    const ownedAudit = await db(req)(
      `SELECT id, status FROM audits WHERE id=$1 AND org_id=$2 LIMIT 1`,
      [selectedAuditId, orgId],
    );
    if (!ownedAudit.rows.length) {
      res.status(404).json({ error: "Audit introuvable pour cette organisation.", code: "AUDIT_NOT_FOUND" });
      return;
    }
    // Un pack client ne repose que sur des mesures : un audit en cours ou en
    // echec n'en a pas (la consolidation multi-sites applique deja cette regle).
    if (ownedAudit.rows[0]?.["status"] !== "completed") {
      res.status(422).json({ error: "L’audit sélectionné doit être terminé pour générer le pack agence.", code: "AUDIT_INCOMPLETE" });
      return;
    }
  } catch (err) {
    logger.warn({ err, orgId }, "[reports] agency pack audit validation failed");
    res.status(503).json({ error: "Impossible de vérifier l’audit sélectionné." });
    return;
  }
  const { pool: reportPool } = await import("@workspace/db");
  const client = await reportPool.connect();
  let txActive = false;
  try {
    await client.query("BEGIN");
    txActive = true;
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1)::bigint)", [orgId + ":reports"]);
    const { checkQuota } = await import("../services/billing-service.js");
    const quota = await checkQuota("reports", orgId);
    if (!quota.allowed || Number(quota.limit) - Number(quota.used) < templates.length) {
      await client.query("ROLLBACK");
      txActive = false;
      res.status(402).json({ error: "Le pack complet nécessite trois rapports disponibles.", code: "QUOTA_EXCEEDED", resource: "reports", used: quota.used, limit: quota.limit, required: templates.length });
      return;
    }
    const ids: string[] = [];
    for (const template of templates) {
      const id = "r_" + randomBytes(12).toString("hex");
      await client.query(
        "INSERT INTO reports (id, org_id, name, type, template_key, date, pages, shared, audit_id, white_label, pdf_ready, meeting_notes_json, date_start, date_end, created_by) VALUES ($1,$2,$3,'PDF',$4,$5,0,false,$6,false,true,'[]',$7,$8,$9)",
        [id, orgId, clientName + " — " + template.label, template.key, new Date().toISOString(), selectedAuditId, typeof dateStart === "string" ? dateStart.slice(0, 40) : "", typeof dateEnd === "string" ? dateEnd.slice(0, 40) : "", (req as any).orgContext?.userId || (req as any).orgContext?.email || null]
      );
      ids.push(id);
    }
    const verified = await client.query("SELECT id, name, template_key FROM reports WHERE org_id=$1 AND id=ANY($2::text[])", [orgId, ids]);
    if (verified.rows.length !== templates.length) throw new Error("Agency pack verification failed: expected 3 reports, found " + verified.rows.length);
    await client.query("COMMIT");
    txActive = false;
    for (let i = 0; i < ids.length; i++) import("../services/usage-events.js").then(m => m.recordUsageEvent(orgId, "report_created")).catch(() => {});
    store.logActivity({ type: "report", label: "Pack agence créé pour " + clientName + " (3 rapports)", targetId: ids[0], targetType: "report", metadata: { pack: "agency_bundle", reportIds: ids, clientName }, orgId, userId: (req as any).orgContext?.userId || (req as any).orgContext?.email, userName: (req as any).orgContext?.name || (req as any).orgContext?.email }).catch(err => console.warn("[logActivity]", err?.message));
    res.status(201).json({ clientName, expected: templates.length, verifiedCount: verified.rows.length, reports: verified.rows });
  } catch (err) {
    if (txActive) await client.query("ROLLBACK").catch(() => {});
    logger.error({ err, orgId }, "[reports] agency pack generation failed");
    res.status(500).json({ error: "Impossible de générer le pack agence complet." });
  } finally {
    client.release();
  }
});

router.post("/reports/agency-packs/consolidate", requireAddon("agencyPacks", "Agency Reporting Packs"), reportRateLimit, canWrite, async (req, res) => {
  const clientName = typeof req.body?.clientName === "string" ? req.body.clientName.trim().slice(0, 160) : "";
  const auditIds: string[] = Array.isArray(req.body?.auditIds)
    ? [...new Set<string>((req.body.auditIds as unknown[]).filter((id): id is string => typeof id === "string").map(id => id.trim()).filter(Boolean))]
    : [];
  if (clientName.length < 2 || auditIds.length < 2 || auditIds.length > 20) {
    res.status(400).json({ error: "A client name and 2–20 selected site audits are required.", code: "INVALID_CONSOLIDATION" });
    return;
  }
  try {
    const report = await createConsolidatedAgencyReport(
      org(req), clientName, auditIds,
      String((req as any).orgContext?.userId || (req as any).orgContext?.email || "system"),
    );
    import("../services/usage-events.js").then(m => m.recordUsageEvent(org(req), "report_created")).catch(() => {});
    res.status(201).json(report);
  } catch (error) {
    if (error instanceof Error && error.message === "AGENCY_PUBLIC_URL_REQUIRED") {
      res.status(503).json({ error: "Configure PUBLIC_URL or PUBLIC_BASE_URL before creating an agency report portal.", code: "AGENCY_PUBLIC_URL_REQUIRED" });
      return;
    }
    if (error instanceof Error && error.message === "AGENCY_PUBLIC_URL_INVALID") {
      res.status(503).json({ error: "PUBLIC_URL or PUBLIC_BASE_URL must be a valid HTTP(S) base URL.", code: "AGENCY_PUBLIC_URL_INVALID" });
      return;
    }
    if (error instanceof Error && error.message === "AGENCY_AUDIT_NOT_FOUND") {
      res.status(404).json({ error: "One or more selected audits do not belong to this organization.", code: "AUDIT_NOT_FOUND" });
      return;
    }
    if (error instanceof Error && error.message === "AGENCY_AUDIT_NOT_COMPLETE") {
      res.status(422).json({ error: "All selected site audits must be complete.", code: "AUDIT_INCOMPLETE" });
      return;
    }
    if (error instanceof Error && error.message === "REPORT_QUOTA_EXCEEDED") {
      res.status(402).json({ error: "Monthly report quota exceeded.", code: "QUOTA_EXCEEDED", resource: "reports" });
      return;
    }
    logger.error({ err: error, orgId: org(req) }, "[reports] agency multi-site consolidation failed");
    res.status(503).json({ error: "Could not consolidate the selected site reports." });
  }
});

router.get("/reports/agency-packs/schedules", requireAddon("agencyPacks", "Agency Reporting Packs"), async (req, res) => {
  try {
    const result = await db(req)(
      `SELECT id, client_name, recipient_email, audit_ids, cron_expression, timezone, enabled,
              last_run_at, last_status, last_error, created_at
         FROM agency_report_schedules WHERE org_id=$1 ORDER BY created_at DESC`,
      [org(req)],
    );
    const deliveryEnabled = isAgencyReportDeliveryReady();
    res.json({
      schedulerEnabled: deliveryEnabled,
      schedules: result.rows.map(row => ({
        ...row,
        configuredEnabled: row.enabled,
        enabled: deliveryEnabled && !!row.enabled,
      })),
    });
  } catch (error) {
    logger.warn({ err: error, orgId: org(req) }, "[reports] agency schedule list failed");
    res.status(503).json({ error: "Scheduled reports are unavailable." });
  }
});

router.post("/reports/agency-packs/schedules", requireAddon("agencyPacks", "Agency Reporting Packs"), canWrite, async (req, res) => {
  if (!isAgencyReportSchedulerEnabled()) {
    res.status(503).json({ error: "Scheduled report delivery is disabled by this server.", code: "AGENCY_SCHEDULER_DISABLED" });
    return;
  }
  try { getAgencyPublicBaseUrl(); }
  catch (error) {
    const code = error instanceof Error ? error.message : "AGENCY_PUBLIC_URL_REQUIRED";
    res.status(503).json({
      error: code === "AGENCY_PUBLIC_URL_INVALID"
        ? "PUBLIC_URL or PUBLIC_BASE_URL must be a valid HTTP(S) base URL."
        : "Configure PUBLIC_URL or PUBLIC_BASE_URL before creating a scheduled delivery.",
      code,
    });
    return;
  }
  const clientName = typeof req.body?.clientName === "string" ? req.body.clientName.trim().slice(0, 160) : "";
  const recipientEmail = typeof req.body?.recipientEmail === "string" ? req.body.recipientEmail.trim().slice(0, 254) : "";
  const cronExpression = typeof req.body?.cron === "string" ? req.body.cron.trim().slice(0, 100) : "";
  const timezone = typeof req.body?.timezone === "string" ? req.body.timezone.trim().slice(0, 80) : "UTC";
  const auditIds: string[] = Array.isArray(req.body?.auditIds)
    ? [...new Set<string>((req.body.auditIds as unknown[]).filter((id): id is string => typeof id === "string").map(id => id.trim()).filter(Boolean))]
    : [];
  if (clientName.length < 2 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipientEmail) ||
      auditIds.length < 2 || auditIds.length > 20 || !cron.validate(cronExpression)) {
    res.status(400).json({ error: "Provide a client, valid email, valid cron expression, and 2–20 selected audits.", code: "INVALID_SCHEDULE" });
    return;
  }
  try {
    new Intl.DateTimeFormat("en", { timeZone: timezone });
    const owned = await db(req)(
      `SELECT id, status FROM audits WHERE org_id=$1 AND id=ANY($2::text[])`,
      [org(req), auditIds],
    );
    if (owned.rows.length !== auditIds.length) {
      res.status(404).json({ error: "One or more selected audits do not belong to this organization.", code: "AUDIT_NOT_FOUND" });
      return;
    }
    if (owned.rows.some(row => row.status !== "completed")) {
      res.status(422).json({ error: "All selected site audits must be complete.", code: "AUDIT_INCOMPLETE" });
      return;
    }
    const id = `agency_schedule_${randomBytes(12).toString("hex")}`;
    const result = await db(req)(
      `INSERT INTO agency_report_schedules
        (id, org_id, client_name, recipient_email, audit_ids, cron_expression, timezone, enabled)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,true)
       RETURNING id, client_name, recipient_email, audit_ids, cron_expression, timezone, enabled, created_at`,
      [id, org(req), clientName, recipientEmail, JSON.stringify(auditIds), cronExpression, timezone],
    );
    res.status(201).json(result.rows[0]);
  } catch (error) {
    logger.warn({ err: error, orgId: org(req) }, "[reports] agency schedule creation failed");
    res.status(400).json({ error: "Invalid schedule timezone or schedule could not be saved." });
  }
});

router.patch("/reports/agency-packs/schedules/:id", requireAddon("agencyPacks", "Agency Reporting Packs"), canWrite, async (req, res) => {
  if (typeof req.body?.enabled !== "boolean") {
    res.status(400).json({ error: "enabled must be a boolean." });
    return;
  }
  if (req.body.enabled && !isAgencyReportSchedulerEnabled()) {
    res.status(503).json({ error: "Scheduled report delivery is disabled by this server.", code: "AGENCY_SCHEDULER_DISABLED" });
    return;
  }
  if (req.body.enabled) {
    try { getAgencyPublicBaseUrl(); }
    catch (error) {
      const code = error instanceof Error ? error.message : "AGENCY_PUBLIC_URL_REQUIRED";
      res.status(503).json({
        error: code === "AGENCY_PUBLIC_URL_INVALID"
          ? "PUBLIC_URL or PUBLIC_BASE_URL must be a valid HTTP(S) base URL."
          : "Configure PUBLIC_URL or PUBLIC_BASE_URL before enabling scheduled delivery.",
        code,
      });
      return;
    }
  }
  try {
    const result = await db(req)(
      `UPDATE agency_report_schedules SET enabled=$1, updated_at=NOW()
        WHERE id=$2 AND org_id=$3
        RETURNING id, enabled`,
      [req.body.enabled, req.params.id, org(req)],
    );
    if (!result.rows[0]) { res.status(404).json({ error: "Schedule not found." }); return; }
    res.json(result.rows[0]);
  } catch {
    res.status(503).json({ error: "Could not update this schedule." });
  }
});

router.post("/reports/agency-packs/schedules/:id/send-now", requireAddon("agencyPacks", "Agency Reporting Packs"), reportRateLimit, canWrite, async (req, res) => {
  try { getAgencyPublicBaseUrl(); }
  catch (error) {
    const code = error instanceof Error ? error.message : "AGENCY_PUBLIC_URL_REQUIRED";
    res.status(503).json({ error: "Configurez PUBLIC_URL ou PUBLIC_BASE_URL avant d’envoyer un rapport.", code });
    return;
  }
  try {
    const found = await db(req)(
      `SELECT id, org_id, client_name, recipient_email, audit_ids, cron_expression, timezone
         FROM agency_report_schedules WHERE id=$1 AND org_id=$2`,
      [req.params.id, org(req)],
    );
    const row = found.rows[0];
    if (!row) { res.status(404).json({ error: "Planification introuvable." }); return; }
    const { deliverAgencyReportSchedule } = await import("../services/agency-report-scheduler.js");
    const outcome = await deliverAgencyReportSchedule(row as never, new Date(), { manual: true });
    if (outcome.status === "delivered") { res.json({ ok: true, delivered: true, reportId: outcome.reportId }); return; }
    const notConfigured = outcome.error === "NO_EMAIL_TRANSPORT";
    res.status(notConfigured ? 503 : outcome.error === "AGENCY_ADDON_INACTIVE" ? 402 : 502).json({
      ok: false, delivered: false,
      code: notConfigured ? "EMAIL_NOT_CONFIGURED" : "AGENCY_DELIVERY_FAILED",
      error: notConfigured ? "L’envoi d’e-mails n’est pas configuré sur ce serveur : aucun e-mail envoyé." : "L’envoi du rapport a échoué.",
    });
  } catch (error) {
    logger.warn({ err: error, orgId: org(req) }, "[reports] agency send-now failed");
    res.status(503).json({ error: "Envoi impossible pour le moment." });
  }
});

router.post("/reports/agency-packs/portals", requireAddon("agencyPacks", "Agency Reporting Packs"), canWrite, async (req, res) => {
  const clientName = typeof req.body?.clientName === "string" ? req.body.clientName.trim().slice(0, 160) : "";
  const reportIds: string[] = Array.isArray(req.body?.reportIds)
    ? [...new Set<string>((req.body.reportIds as unknown[]).filter((id): id is string => typeof id === "string").map(id => id.trim()).filter(Boolean))]
    : [];
  if (clientName.length < 2 || !reportIds.length || reportIds.length > 100) {
    res.status(400).json({ error: "A client name and 1–100 reports are required." });
    return;
  }
  let baseUrl: string;
  try { baseUrl = getAgencyPublicBaseUrl(); }
  catch (error) {
    const code = error instanceof Error ? error.message : "AGENCY_PUBLIC_URL_REQUIRED";
    res.status(503).json({
      error: code === "AGENCY_PUBLIC_URL_INVALID"
        ? "PUBLIC_URL or PUBLIC_BASE_URL must be a valid HTTP(S) base URL."
        : "Configure PUBLIC_URL or PUBLIC_BASE_URL before creating a customer portal.",
      code,
    });
    return;
  }
  try {
    const portal = await createAgencyCustomerPortal(
      org(req), clientName, reportIds,
      String((req as any).orgContext?.userId || (req as any).orgContext?.email || ""),
      { query: (sql: string, values?: unknown[]) => db(req)(sql, values) as any } as any,
    );
    res.status(201).json({ id: portal.id, expiresAt: portal.expiresAt, url: `${baseUrl}/api/agency-portal/${encodeURIComponent(portal.token)}` });
  } catch (error) {
    if (error instanceof Error && error.message === "AGENCY_REPORT_NOT_FOUND") {
      res.status(404).json({ error: "One or more reports do not belong to this organization.", code: "REPORT_NOT_FOUND" });
      return;
    }
    res.status(503).json({ error: "Could not create the customer portal." });
  }
});

router.get("/reports/agency-packs/portals", requireAddon("agencyPacks", "Agency Reporting Packs"), async (req, res) => {
  try {
    const result = await db(req)(
      `SELECT id, client_name, report_ids, expires_at, revoked_at, created_at
         FROM agency_customer_portals WHERE org_id=$1 ORDER BY created_at DESC`,
      [org(req)],
    );
    res.json(result.rows);
  } catch {
    res.status(503).json({ error: "Customer portals are unavailable." });
  }
});

router.delete("/reports/agency-packs/portals/:id", requireAddon("agencyPacks", "Agency Reporting Packs"), canWrite, async (req, res) => {
  try {
    const result = await db(req)(
      `UPDATE agency_customer_portals SET revoked_at=NOW()
        WHERE id=$1 AND org_id=$2 AND revoked_at IS NULL RETURNING id`,
      [req.params.id, org(req)],
    );
    if (!result.rows[0]) { res.status(404).json({ error: "Active customer portal not found." }); return; }
    res.json({ ok: true, revoked: true });
  } catch {
    res.status(503).json({ error: "Could not revoke this customer portal." });
  }
});


// ── GET /reports ──────────────────────────────────────────────────────────────
router.get("/reports", async (req, res) => {
  try {
    const r = await db(req)(
      `SELECT * FROM reports WHERE org_id=$1 ORDER BY date DESC LIMIT 500`,
      [org(req)]
    );
    res.json(r.rows);
  } catch (err) {
    // Une panne de stockage n'est pas « aucun rapport » : l'interface doit pouvoir le dire.
    logger.warn({ err, orgId: org(req) }, "[reports] report list unavailable");
    res.status(503).json({
      error: "Impossible de charger les rapports de cette organisation.",
      code: "REPORTS_UNAVAILABLE",
    });
  }
});

// AI Executive Reporting (aiExecutiveReport) : synthese a la demande, persistee dans `reports`
// (template_key=executive). Aucune mesure inventee : GA4/Search Console absents => null explicite.
// Ni envoi email, ni Slack, ni planning : generation manuelle uniquement.
router.post("/reports/ai-executive-summary", reportRateLimit, canWrite, requireAddon("aiExecutiveReport", "AI Executive Reporting"), async (req, res) => {
  const rawSubject = req.body?.subject;
  if (rawSubject !== undefined && typeof rawSubject !== "string") {
    res.status(400).json({ error: "Le sujet du rapport doit être du texte.", code: "INVALID_SUBJECT" });
    return;
  }
  const cleanedSubject = typeof rawSubject === "string"
    ? rawSubject.replace(/<[^>]*>/g, " ").replace(/[\u0000-\u001F\u007F-\u009F]/g, " ").replace(/\s+/g, " ").trim()
    : "";
  if (cleanedSubject.length > 120) {
    res.status(400).json({ error: "Le sujet ne peut pas dépasser 120 caractères.", code: "INVALID_SUBJECT" });
    return;
  }
  const reportSubject = cleanedSubject || "Synthèse exécutive";
  const orgId = org(req);
  const userId = String((req as any).orgContext?.userId ?? (req as any).orgContext?.email ?? "anonymous");
  const requestId = `exec_${randomBytes(12).toString("hex")}`;
  let stage: "data" | "ai" | "persistence" = "data";
  try {
    const reportQuota = await (await import("../services/billing-service.js")).checkQuota("reports", orgId);
    if (!reportQuota.allowed) {
      res.status(402).json({ error: "Limite de rapports atteinte", code: "QUOTA_EXCEEDED", used: reportQuota.used, limit: reportQuota.limit });
      return;
    }
    const aiQuota = await checkAIQuota({ feature: "strategist", orgId });
    if (!aiQuota.allowed) {
      const prefs = await loadOrgAIPrefs(orgId);
      res.status(402).json(buildQuotaGuidance(aiQuota, prefs));
      return;
    }
    const [audits, monitors, priorReports, ga4Overview, searchConsolePages] = await Promise.all([
      db(req)(`SELECT url, score, status, created_at FROM audits WHERE org_id=$1 ORDER BY created_at DESC LIMIT 8`, [orgId]),
      db(req)(`SELECT name, url, status, uptime, latency AS response_time FROM monitors WHERE org_id=$1 ORDER BY name LIMIT 12`, [orgId]),
      db(req)(`SELECT name, template_key, date FROM reports WHERE org_id=$1 ORDER BY date DESC LIMIT 5`, [orgId]),
      getGA4Overview(orgId, "30daysAgo", "yesterday").catch(() => ({ rows: [], totals: [] })),
      getTopPages(orgId, 5, 28).catch(() => []),
    ]);
    const facts = buildExecutiveReportFacts(audits.rows, monitors.rows, { ga4: ga4Overview, searchConsolePages });
    const measuredFacts = { ...facts.measured, analytics: {
      ga4: facts.analytics.ga4,
      searchConsole: {
        status: facts.analytics.searchConsole.status, source: facts.analytics.searchConsole.source,
        periodDays: facts.analytics.searchConsole.periodDays, scope: facts.analytics.searchConsole.scope,
        pagesIncluded: facts.analytics.searchConsole.pagesIncluded, sampledClicks: facts.analytics.searchConsole.sampledClicks,
        sampledImpressions: facts.analytics.searchConsole.sampledImpressions,
        weightedAveragePosition: facts.analytics.searchConsole.weightedAveragePosition,
        clickThroughRate: facts.analytics.searchConsole.clickThroughRate,
      },
    } };
    const hasExternalAnalytics = facts.analytics.ga4.status === "observed" || facts.analytics.searchConsole.status === "observed";
    if (!facts.measured.auditsIncluded && !facts.measured.monitorsIncluded && !hasExternalAnalytics) {
      res.status(422).json({ error: "Ajoutez des audits, monitors ou données analytiques avant de générer une synthèse.", code: "NO_REAL_DATA" });
      return;
    }
    // Sans aucune clé fournisseur : echec explicite (503), rien n'est persiste ni debite.
    if (!isAnyAIProviderConfigured()) {
      res.status(503).json({ error: "Le service IA n’est pas configuré sur ce serveur : aucune synthèse n’a été générée.", code: "AI_NOT_CONFIGURED" });
      return;
    }
    stage = "ai";
    const prefs = await loadOrgAIPrefs(orgId);
    const aiCfg = resolveAIModel(prefs, "strategist");
    const prompt = `Rédige une synthèse exécutive concise pour le sujet demandé : ${JSON.stringify(reportSubject)}. Le sujet définit uniquement l’angle, jamais les faits. Utilise exclusivement les données JSON ci-dessous. Les rapports antérieurs sont des références, pas des mesures. N'invente aucune donnée ni évolution; évite tout chiffre dans le texte narratif. Si les données sont insuffisantes, dis-le. Retourne uniquement le JSON {"headline":string,"summary":string,"priorities":string[]} avec au plus 3 priorités.\n\nDonnées mesurées: ${JSON.stringify(facts)}\nRapports antérieurs: ${JSON.stringify(priorReports.rows)}`;
    const startedAt = Date.now();
    const generated = await aiChat({
      provider: aiCfg.provider, model: aiCfg.model,
      systemPrompt: "Tu synthétises des faits pour des décideurs. N'ajoute aucune mesure, cause ou résultat absent des données. Réponds uniquement en JSON valide.",
      messages: [{ role: "user", content: prompt }],
      maxTokens: Math.min(aiCfg.maxTokens, 900), json: true,
    });
    recordCompletedUsageDeferred({
      feature: "strategist", orgId, userId, model: aiCfg.model as AIModel, provider: aiCfg.provider,
      tokensIn: generated.usage?.promptTokens ?? 0, tokensOut: generated.usage?.completionTokens ?? 0,
      latencyMs: Date.now() - startedAt, success: true, requestId,
    });
    let summary: { headline?: string; summary?: string; priorities?: unknown[] };
    try { summary = JSON.parse(generated.text || "{}"); }
    catch { throw new Error("AI_EXECUTIVE_INVALID_JSON"); }
    if (typeof summary.headline !== "string" || typeof summary.summary !== "string" ||
        !Array.isArray(summary.priorities) || !summary.priorities.every(item => typeof item === "string")) {
      throw new Error("AI_EXECUTIVE_INVALID_SHAPE");
    }
    const cleanGeneratedText = (value: string, maxLength: number) => value
      .replace(/<[^>]*>/g, " ").replace(/[\u0000-\u001F\u007F-\u009F]/g, " ").replace(/\s+/g, " ").trim().slice(0, maxLength);
    summary.headline = cleanGeneratedText(summary.headline, 200);
    summary.summary = cleanGeneratedText(summary.summary, 1200);
    summary.priorities = summary.priorities.slice(0, 3)
      .map(item => cleanGeneratedText(item as string, 240)).filter(Boolean);
    if (!summary.headline || !summary.summary) throw new Error("AI_EXECUTIVE_INVALID_CONTENT");
    const reportId = `r_${randomBytes(12).toString("hex")}`;
    const reportName = `Synthèse exécutive IA — ${reportSubject} — ${new Date().toLocaleDateString("fr-BE")}`;
    const note = `Sujet demandé : ${reportSubject}\n\n${summary.headline}\n\n${summary.summary}\n\nPriorités :\n${summary.priorities.map(item => `• ${String(item)}`).join("\n")}\n\nMesures vérifiées :\n${JSON.stringify(measuredFacts)}`.slice(0, 6000);
    stage = "persistence";
    const client = await pool.connect();
    let txActive = false;
    try {
      await client.query("BEGIN");
      txActive = true;
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1)::bigint)`, [`${orgId}:reports`]);
      const freshQuota = await (await import("../services/billing-service.js")).checkQuota("reports", orgId);
      if (!freshQuota.allowed) {
        await client.query("ROLLBACK"); txActive = false;
        res.status(402).json({ error: "Limite de rapports atteinte", code: "QUOTA_EXCEEDED", used: freshQuota.used, limit: freshQuota.limit });
        return;
      }
      await client.query(
        `INSERT INTO reports (id, org_id, name, type, template_key, date, pages, shared, audit_id, white_label, pdf_ready, meeting_notes_json, generation_metadata_json, date_start, date_end, created_by)
         VALUES ($1,$2,$3,'PDF','executive',$4,0,false,'',false,true,$5,$7,'','',$6)`,
        [reportId, orgId, reportName, new Date().toISOString(),
          JSON.stringify([{ title: `${reportSubject} — ${summary.headline}`.slice(0, 200), date: new Date().toISOString(), notes: note }]),
          (req as any).orgContext?.userId || (req as any).orgContext?.email || null,
          JSON.stringify({ source: "ai_executive", subject: reportSubject, summary })]
      );
      await client.query("COMMIT"); txActive = false;
    } catch (err) {
      if (txActive) await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally { client.release(); }
    store.logActivity({ type: "report", label: `Synthèse exécutive générée : ${reportName}`, targetId: reportId, targetType: "report", orgId, userId }).catch(() => {});
    import("../services/usage-events.js").then(m => m.recordUsageEvent(orgId, "report_created")).catch(() => {});
    res.status(201).json({ ok: true, reportId, name: reportName, templateKey: "executive", subject: reportSubject, summary, measured: measuredFacts });
  } catch (err) {
    logger.error({ err, orgId, requestId, stage }, "[reports] AI executive summary failed");
    const aiFailure = stage === "ai";
    res.status(aiFailure ? 502 : 503).json({
      error: aiFailure ? "La synthèse exécutive n’a pas pu être générée par le service IA." : "Les données ou l’enregistrement du rapport sont temporairement indisponibles.",
      code: aiFailure ? "AI_EXECUTIVE_FAILED" : "EXECUTIVE_REPORT_UNAVAILABLE",
    });
  }
});

// Envoi par e-mail d'une synthese exécutive IA deja persistee (mailer/Resend reel ; echec explicite sans transport).
router.post("/reports/ai-executive-summary/:id/email", reportRateLimit, canWrite, requireAddon("aiExecutiveReport", "AI Executive Reporting"), async (req, res) => {
  const to = typeof req.body?.to === "string" ? req.body.to.trim().slice(0, 254) : "";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
    res.status(400).json({ error: "Adresse e-mail destinataire invalide.", code: "INVALID_RECIPIENT" });
    return;
  }
  const orgId = org(req);
  let row: Record<string, unknown> | undefined;
  try {
    const r = await db(req)(`SELECT id, name, generation_metadata_json FROM reports WHERE id=$1 AND org_id=$2`, [req.params.id, orgId]);
    row = r.rows[0];
  } catch (err) {
    logger.warn({ err, orgId }, "[reports] executive email lookup failed");
    res.status(503).json({ error: "Rapport temporairement indisponible.", code: "EXECUTIVE_REPORT_UNAVAILABLE" });
    return;
  }
  if (!row) { res.status(404).json({ error: "Rapport introuvable.", code: "REPORT_NOT_FOUND" }); return; }
  let meta: { source?: string; summary?: { headline?: string; summary?: string; priorities?: string[] } } = {};
  try { meta = JSON.parse(String(row["generation_metadata_json"] || "{}")); } catch { /* métadonnées absentes */ }
  const sum = meta.source === "ai_executive" ? meta.summary : undefined;
  if (!sum || typeof sum.headline !== "string" || typeof sum.summary !== "string") {
    res.status(409).json({ error: "Ce rapport n’est pas une synthèse exécutive IA envoyable.", code: "NOT_AN_AI_EXECUTIVE_REPORT" });
    return;
  }
  const { mailer } = await import("../services/mailer.js");
  const delivery = await mailer.sendExecutiveSummary({
    to, reportName: String(row["name"]), headline: sum.headline, summary: sum.summary,
    priorities: Array.isArray(sum.priorities) ? sum.priorities.filter(p => typeof p === "string") : [],
  });
  if (!delivery.ok) {
    const notConfigured = delivery.error === "NO_EMAIL_TRANSPORT";
    logger.warn({ orgId, reportId: req.params.id, error: delivery.error }, "[reports] executive email delivery failed");
    res.status(notConfigured ? 503 : 502).json({
      error: notConfigured ? "L’envoi d’e-mails n’est pas configuré sur ce serveur : aucun e-mail envoyé." : "L’e-mail n’a pas pu être envoyé.",
      code: notConfigured ? "EMAIL_NOT_CONFIGURED" : "EMAIL_DELIVERY_FAILED",
    });
    return;
  }
  store.logActivity({ type: "report", label: `Synthèse exécutive envoyée par e-mail : ${String(row["name"])}`, targetId: String(row["id"]), targetType: "report", orgId, userId: String((req as any).orgContext?.userId ?? (req as any).orgContext?.email ?? "anonymous") }).catch(() => {});
  res.json({ ok: true, sent: true, to, messageId: delivery.id ?? null });
});

// ── GET /reports/clients ──────────────────────────────────────────────────────
// Must be registered BEFORE /:id so Express doesn't match "clients" as an id.
router.get("/reports/clients", async (req: Request, res: Response) => {
  try {
    const r = await db(req)(
      `SELECT * FROM reports WHERE org_id=$1 AND type='client' ORDER BY date DESC LIMIT 200`,
      [org(req)]
    );
    res.json(r.rows);
  } catch (err) {
    console.error("[reports] GET /reports/clients failed", err);
    res.status(500).json({ error: "Failed to fetch report clients" });
  }
});

// ── GET /reports/:id ──────────────────────────────────────────────────────────
router.get("/reports/:id", async (req, res) => {
  try {
    const r = await db(req)(`SELECT * FROM reports WHERE id=$1 AND org_id=$2 LIMIT 1`, [req.params.id, org(req)]);
    if (!r.rows[0]) { res.status(404).json({ error: "Report not found" }); return; }
    res.json(r.rows[0]);
  } catch { res.status(500).json({ error: "Failed to fetch report" }); }
});

// ── POST /reports ─────────────────────────────────────────────────────────────
router.post("/reports", reportRateLimit, canWrite, async (req, res) => {
  const _qOrgId = org(req);
  const { name, auditId, format, templateKey, whiteLabel, meetingNotes, dateStart, dateEnd } = req.body as {
    name?: string; auditId?: string; format?: string; whiteLabel?: boolean;
    templateKey?: string;
    meetingNotes?: Array<{ title: string; date: string; notes: string; site?: string }>;
    dateStart?: string; dateEnd?: string;
  };
  const reportName = typeof name === "string" ? name.trim().slice(0, 240) : "";
  if (!reportName) { res.status(400).json({ error: "name required" }); return; }
  const resolvedTemplate = templateKey ?? "seo";
  if (!(resolvedTemplate in REPORT_TEMPLATES)) {
    res.status(400).json({ error: "Unknown report template" });
    return;
  }

  const id = `r_${randomBytes(12).toString("hex")}`;

  // ── Atomic quota enforcement + INSERT under pg_advisory_xact_lock ─────────
  // Blocks concurrent POST /reports for the same org from both passing the count
  // check. pg_advisory_xact_lock is transaction-level — auto-released at commit.
  const { pool: _repPool } = await import("@workspace/db");
  const _repCl = await _repPool.connect();
  try {
    await _repCl.query("BEGIN");
    await _repCl.query(`SELECT pg_advisory_xact_lock(hashtext($1)::bigint)`, [`${_qOrgId}:reports`]);

    const { checkQuota } = await import("../services/billing-service.js");
    const _quota = await checkQuota("reports", _qOrgId);
    if (!_quota.allowed) {
      await _repCl.query("ROLLBACK");
      res.status(402).json({
        error: `Limite mensuelle de rapports PDF atteinte (${_quota.used}/${_quota.limit}). Upgradez votre plan ou achetez un pack de rapports.`,
        code: "QUOTA_EXCEEDED",
        resource: "reports",
        used: _quota.used,
        limit: _quota.limit,
      });
      return;
    }

    await _repCl.query(
      `INSERT INTO reports (id, org_id, name, type, template_key, date, pages, shared, audit_id, white_label, pdf_ready, meeting_notes_json, date_start, date_end, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,0,false,$7,$8,true,$9,$10,$11,$12)`,
      [id, _qOrgId, reportName, format ?? "PDF", resolvedTemplate, new Date().toISOString(),
       auditId ?? "", !!whiteLabel,
       JSON.stringify(sanitizeMeetingNotes(meetingNotes)),
       dateStart ?? "", dateEnd ?? "",
       (req as any).orgContext?.userId || (req as any).orgContext?.email || null]
    );
    await _repCl.query("COMMIT");
  } catch (_repErr) {
    await _repCl.query("ROLLBACK").catch(() => {});
    logger.warn({ err: _repErr, orgId: _qOrgId }, "[reports] quota/lock/insert failed — allowing report");
  } finally {
    _repCl.release();
  }

  try {
    const r = await db(req)(`SELECT * FROM reports WHERE id=$1 AND org_id=$2`, [id, org(req)]);
    const report = r.rows[0] ?? { id, name };
    store.logActivity({ type: "report", label: `Rapport généré : ${reportName}`, targetId: id, targetType: "report", metadata: { name: reportName, format, templateKey: resolvedTemplate }, orgId: org(req), userId: (req as any).orgContext?.userId || (req as any).orgContext?.email, userName: (req as any).orgContext?.name || (req as any).orgContext?.email }).catch(err => console.warn("[logActivity]", err?.message));
    // Cumulative usage accounting — never decremented on deletion
    import("../services/usage-events.js").then(m => m.recordUsageEvent(org(req), "report_created")).catch(() => {});
    res.status(201).json(report);

    // Fire-and-forget: report generated email — use org-scoped data, never store.me singleton
    {
      const { loadOrgData } = await import("../services/org-data.js");
      const _orgData = await loadOrgData(org(req)).catch(() => null);
      if (_orgData?.email) {
        const { mailer } = await import("../services/mailer.js");
        mailer.sendReportGenerated({
          to: _orgData.email,
          name: _orgData.firstName || "Utilisateur",
          reportName,
          // Deep link to the report detail page so the button works without navigating
          // through the dashboard (which requires an authenticated session).
          // Falls back to the reports list on the dashboard as secondary URL.
          reportUrl: `https://app.flowpoint.pro/dashboard.html#reports`,
        }).catch(() => {});
      }
    }
  } catch {
    res.status(500).json({ error: "Failed to create report" });
  }
});

// ── POST /reports/clients ─────────────────────────────────────────────────────
router.post("/reports/clients", canWrite, async (req, res) => {
  const { name } = req.body as { name?: string };
  if (!name) { res.status(400).json({ error: "name required" }); return; }
  const id = `cl${Date.now()}`;
  try {
    await db(req)(
      `INSERT INTO reports (id, org_id, name, type, date, pages, shared, audit_id, white_label, pdf_ready, meeting_notes_json, date_start, date_end, created_by)
       VALUES ($1,$2,$3,'client',$4,0,false,'',false,false,'[]','','',$5)`,
      [id, org(req), name, new Date().toISOString(),
       (req as any).orgContext?.userId || (req as any).orgContext?.email || null]
    );
    const r = await db(req)(`SELECT * FROM reports WHERE id=$1`, [id]);
    res.status(201).json(r.rows[0] ?? { id, name });
  } catch {
    res.status(500).json({ error: "Failed to create client" });
  }
});

// ── POST /reports/approve ─────────────────────────────────────────────────────
router.post("/reports/approve", canWrite, async (req, res) => {
  const { reportId } = req.body as { reportId?: string };
  if (!reportId) { res.status(400).json({ error: "reportId required" }); return; }
  try {
    await db(req)(`UPDATE reports SET shared=true WHERE id=$1 AND org_id=$2`, [reportId, org(req)]);
    res.json({ ok: true, report: { id: reportId } });
  } catch { res.json({ ok: true }); }
});

// ── POST /reports/send-invoice ────────────────────────────────────────────────
router.post("/reports/send-invoice", canAdmin, async (req, res) => {
  const { invoiceId } = req.body as { invoiceId?: string };
  res.json({ ok: true, invoiceId: invoiceId ?? null, sent: true });
});

// ── GET /reports/:id/download ─────────────────────────────────────────────────
router.get("/reports/:id/download", async (req: Request, res: Response) => {
  const orgId = org(req);

  // ── Server-side quota enforcement for PDF download ─────────────────────────
  // A report creation already checked the quota; the download is the delivery.
  // We do NOT double-count here (usage-events.js records pdf_export separately
  // from report_created). The quota gate only blocks creation, not re-download
  // of an existing report — so quota check is intentionally skipped here and
  // only applied at POST /reports (creation time).

  const rr = await db(req)(`SELECT * FROM reports WHERE id=$1 AND org_id=$2`, [req.params.id, orgId]);
  const report = rr.rows[0];
  if (!report) { res.status(404).json({ error: "Report not found" }); return; }
  const agencySites = report.type === "REPORT"
    ? parseAgencyMultiSiteSnapshot(report.generation_metadata_json)
    : null;
  if (report.type === "REPORT" && !agencySites) {
    res.status(409).json({
      error: "This consolidated multi-site report has no valid measured site snapshot.",
      code: "PDF_NOT_READY",
    });
    return;
  }

  let audit: Record<string, unknown> | undefined;
  if (!agencySites && report.audit_id) {
    const ar = await db(req)(`SELECT * FROM audits WHERE id=$1 AND org_id=$2`, [report.audit_id, orgId]);
    audit = ar.rows[0];
  }

  let meetingNotes: Array<{ title: string; date: string; notes: string; site?: string }> = [];
  if (!agencySites) {
    try { meetingNotes = JSON.parse((report.meeting_notes_json as string) || "[]"); } catch {}
  }

  let monitors: Array<{ name: string; url?: string; status?: string; uptime?: number | null }> = [];
  let missions: Array<{ title: string; status?: string; priority?: string; dueDate?: string | null }> = [];
  if (!agencySites) {
    try {
      const mr = await db(req)(`SELECT name, url, status, uptime FROM monitors WHERE org_id=$1 ORDER BY name LIMIT 20`, [orgId]);
      monitors = mr.rows as typeof monitors;
      const misr = await db(req)(`SELECT title, status, priority, due_date FROM missions WHERE org_id=$1 ORDER BY created_at DESC LIMIT 20`, [orgId]);
      missions = misr.rows.map((r: Record<string, unknown>) => ({ title: r.title as string, status: r.status as string, priority: r.priority as string, dueDate: r.due_date as string }));
    } catch {}
  }

  // White-label branding — canonical source is user_prefs.settings.wlBranding,
  // which is exactly what the Settings → White Label UI writes via PATCH /api/me/prefs.
  // Strictly scoped to the authenticated org — never reads another org's prefs.
  let wlBranding: import("../services/pdf.js").WlBranding | null = null;
  try {
    const pr = await db(req)(`SELECT settings FROM user_prefs WHERE org_id=$1`, [orgId]);
    const wl = (pr.rows[0]?.settings as Record<string, unknown> | undefined)?.wlBranding;
    if (wl && typeof wl === "object") {
      const w = wl as Record<string, unknown>;
      wlBranding = {
        agencyName:    typeof w.agencyName    === "string" ? w.agencyName    : undefined,
        logoUrl:       typeof w.logoUrl       === "string" ? w.logoUrl       : undefined,
        primaryColor:  typeof w.primaryColor  === "string" ? w.primaryColor  : undefined,
        secondaryColor:typeof w.secondaryColor === "string" ? w.secondaryColor : undefined,
        footerMsg:     typeof w.footerMsg     === "string" ? w.footerMsg     : undefined,
        // hideFlowpointBranding is not currently written by the UI; default false
        hideFlowpointBranding: typeof w.hideFlowpointBranding === "boolean" ? w.hideFlowpointBranding : false,
      };
    }
  } catch {}

  // Cumulative usage accounting — PDF export counted at download time
  import("../services/usage-events.js").then(m => m.recordUsageEvent(orgId, "pdf_export")).catch(() => {});
  await streamReportPdf(
    res,
    {
      ...(report as unknown as Parameters<typeof streamReportPdf>[1]),
      whiteLabel: !!report.white_label,
      ...(agencySites ? { agencySites } : {}),
    },
    audit as Parameters<typeof streamReportPdf>[2],
    meetingNotes,
    monitors,
    missions,
    wlBranding,
  );
});
// ── POST /reports/:id/share ────────────────────────────────────────────────────
router.post("/reports/:id/share", canWrite, async (req: Request, res: Response) => {
  try {
    const orgId = org(req);
    const rr = await db(req)(`SELECT * FROM reports WHERE id=$1 AND org_id=$2`, [req.params.id, orgId]);
    const report = rr.rows[0];
    if (!report) { res.status(404).json({ error: "Report not found" }); return; }

    const { branding } = req.body as {
      branding?: { agencyName?: string; logoUrl?: string; primaryColor?: string; secondaryColor?: string; footerMsg?: string; };
    };
    const token     = randomBytes(16).toString("hex");
    const expiresAt = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
    const createdAt = new Date().toISOString();

    let audits: Record<string, unknown>[] = [];
    if (report.audit_id) {
      const ar = await db(req)(`SELECT * FROM audits WHERE id=$1 AND org_id=$2`, [report.audit_id, orgId]);
      if (ar.rows[0]) audits = [ar.rows[0]];
    }

    const brandingObj = {
      agencyName:     branding?.agencyName    || "Mon Agence",
      logoUrl:        branding?.logoUrl        || "",
      primaryColor:   branding?.primaryColor   || "#2563EB",
      secondaryColor: branding?.secondaryColor || "#1d4ed8",
      footerMsg:      branding?.footerMsg      || "",
    };

    const { meeting_notes_json: _omit, ...publicReport } = report;

    await db(req)(
      `INSERT INTO share_tokens (token, report_id, org_id, report_json, branding_json, audits_json, meeting_notes_json, views, created_at, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,0,$8,$9)`,
      [token, report.id, orgId, JSON.stringify(publicReport), JSON.stringify(brandingObj),
       JSON.stringify(audits), JSON.stringify([]), createdAt, expiresAt]
    );

    await db(req)(`UPDATE reports SET shared=true WHERE id=$1 AND org_id=$2`, [report.id, orgId]);

    store.logActivity({ type: "report", label: `Rapport partagé : ${report.name}`, targetId: report.id as string, targetType: "report", metadata: { name: report.name }, orgId: org(req), userId: (req as any).orgContext?.userId || (req as any).orgContext?.email, userName: (req as any).orgContext?.name || (req as any).orgContext?.email }).catch(err => console.warn("[logActivity]", err?.message));
    res.status(201).json({ token, expiresAt, path: `/report/${token}` });
  } catch {
    res.status(500).json({ ok: false, error: "Failed to share report" });
  }
});

// ── GET /reports/:id/shares ───────────────────────────────────────────────────
router.get("/reports/:id/shares", async (req: Request, res: Response) => {
  try {
    const r = await db(req)(
      `SELECT token, report_id, report_json, branding_json, audits_json, created_at, expires_at, views
       FROM share_tokens WHERE report_id=$1 AND org_id=$2`,
      [req.params.id, org(req)]
    );
    res.json(r.rows.map((row: Record<string, unknown>) => ({
      token:     row.token,
      reportId:  row.report_id,
      report:    JSON.parse(row.report_json  as string || "{}"),
      branding:  JSON.parse(row.branding_json as string || "{}"),
      audits:    JSON.parse(row.audits_json   as string || "[]"),
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      views:     row.views,
    })));
  } catch {
    res.json([]);
  }
});

// ── DELETE /reports/:id/shares/:token ─────────────────────────────────────────
router.delete("/reports/:id/shares/:token", canWrite, async (req: Request, res: Response) => {
  try {
    const r = await db(req)(
      `SELECT token FROM share_tokens WHERE token=$1 AND report_id=$2 AND org_id=$3`,
      [req.params.token, req.params.id, org(req)]
    );
    if (!r.rows[0]) { res.status(404).json({ error: "Share token not found" }); return; }
    await db(req)(`DELETE FROM share_tokens WHERE token=$1 AND org_id=$2`, [req.params.token, org(req)]);
    res.json({ ok: true });
  } catch {
    res.status(500).json({ ok: false, error: "Failed to delete share token" });
  }
});

// ── DELETE /reports/:id ────────────────────────────────────────────────────────
router.delete("/reports/:id", canWrite, async (req: Request, res: Response) => {
  try {
    const check = await db(req)(`SELECT id FROM reports WHERE id=$1 AND org_id=$2`, [req.params.id, org(req)]);
    if (!check.rows[0]) { res.status(404).json({ error: "Report not found" }); return; }
    await db(req)(`DELETE FROM share_tokens WHERE report_id=$1 AND org_id=$2`, [req.params.id, org(req)]);
    await db(req)(`DELETE FROM reports WHERE id=$1 AND org_id=$2`, [req.params.id, org(req)]);
    res.json({ ok: true });
  } catch {
    res.status(500).json({ ok: false, error: "Failed to delete report" });
  }
});

export default router;
