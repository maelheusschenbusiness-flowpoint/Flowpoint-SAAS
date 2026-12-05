import { Router, type Request } from "express";
import { canWrite } from "../middlewares/requireRole.js";
import { requireAddon } from "../middlewares/planGate.js";
import { logger } from "../lib/logger.js";
import { findContentDecayOpportunities, findLowCtrOpportunities, type PagePerformanceRow } from "../services/content-decay.js";
import { parseContentDecayStrategy } from "../services/content-decay-strategy.js";
import { getGSCStatus } from "../services/gsc-service.js";
import { aiChat } from "../services/ai-provider.js";
import { loadOrgAIPrefs, resolveAIModel } from "../services/ai-prefs.js";
import { checkAIQuota, recordCompletedUsageDeferred, type AIModel } from "../services/ai-engine.js";
import { buildQuotaGuidance } from "../services/ai-quota.js";

type DbResult = { rows: PagePerformanceRow[] };
type OrgRequest = Request & {
  orgId?: string;
  userId?: string;
  orgDb?: (sql: string, values?: unknown[]) => Promise<DbResult>;
};

const DAY_MS = 24 * 60 * 60 * 1000;
const router = Router();

// Cle distincte de aiContentStrategist : aucun droit ni prix partage.
router.use("/seo-content-decay-radar", requireAddon("seoContentDecayRadar", "SEO Content Decay Radar"));

/** Table gsc_page_data absente (jamais de synchro GSC) : « jamais connecte », pas une panne. */
const isMissingTable = (e: unknown) => (e as { code?: string })?.code === "42P01";

// GET /api/seo-content-decay-radar — donnees reelles Google Search Console (gsc_page_data), aucun appel IA.
router.get("/seo-content-decay-radar", async (req, res) => {
  const orgId = (req as OrgRequest).orgId;
  const orgDb = (req as OrgRequest).orgDb;
  if (!orgId || orgId === "default" || !orgDb) {
    res.status(401).json({ error: "Contexte d’organisation requis." });
    return;
  }
  try {
    const now = new Date();
    const start = new Date(now.getTime() - 56 * DAY_MS).toISOString().slice(0, 10);
    let rows: PagePerformanceRow[] = [];
    try {
      const result = await orgDb(
        `SELECT page, date, clicks, impressions, position
           FROM gsc_page_data
          WHERE org_id = $1 AND date >= $2 AND date < $3
          ORDER BY page, date
          LIMIT 50000`,
        [orgId, start, now.toISOString().slice(0, 10)],
      );
      rows = result.rows;
    } catch (err) {
      if (!isMissingTable(err)) throw err;
    }
    if (rows.length === 0) {
      const status = await getGSCStatus(orgId);
      res.json({
        ok: true,
        source: "google_search_console",
        state: status.connected ? "no_data" : "gsc_not_connected",
        message: status.connected
          ? "Google Search Console est connecté, mais aucune donnée n’a encore été synchronisée sur les 56 derniers jours."
          : "Google Search Console n’est pas connecté. Connectez Google pour analyser la baisse de vos pages.",
        comparison: { currentDays: 28, previousDays: 28 },
        opportunities: [],
        ctrOpportunities: [],
      });
      return;
    }
    res.json({
      ok: true,
      source: "google_search_console",
      state: "ready",
      comparison: { currentDays: 28, previousDays: 28 },
      opportunities: findContentDecayOpportunities(rows, now.getTime()),
      ctrOpportunities: findLowCtrOpportunities(rows, now.getTime()),
    });
  } catch (err) {
    logger.error({ err, orgId }, "[seo-content-decay-radar] requete GSC en echec");
    res.status(503).json({ error: "Les données Search Console sont temporairement indisponibles." });
  }
});

// POST /api/seo-content-decay-radar/strategy — recommandations IA pour UNE page dont la baisse est mesuree.
router.post("/seo-content-decay-radar/strategy", canWrite, async (req, res) => {
  const orgId = (req as OrgRequest).orgId;
  const orgDb = (req as OrgRequest).orgDb;
  const page = typeof req.body?.page === "string" ? req.body.page.trim() : "";
  if (!orgId || orgId === "default" || !orgDb) {
    res.status(401).json({ error: "Contexte d’organisation requis." });
    return;
  }
  if (!page || page.length > 2048) {
    res.status(400).json({ error: "Une URL de page valide est requise." });
    return;
  }
  try {
    const now = new Date();
    const today = now.toISOString().slice(0, 10);
    const start = new Date(now.getTime() - 56 * DAY_MS).toISOString().slice(0, 10);
    const result = await orgDb(
      `SELECT page, date, clicks, impressions, position
         FROM gsc_page_data
        WHERE org_id = $1 AND page = $2 AND date >= $3 AND date < $4
        ORDER BY date
        LIMIT 500`,
      [orgId, page, start, today],
    );
    const opportunity = findContentDecayOpportunities(result.rows, now.getTime())
      .find(item => item.page === page);
    if (!opportunity) {
      res.status(404).json({ error: "Aucune baisse mesurable n'a été trouvée pour cette page." });
      return;
    }

    const quota = await checkAIQuota({ feature: "strategist", orgId });
    if (!quota.allowed) {
      res.status(402).json(buildQuotaGuidance(quota, await loadOrgAIPrefs(orgId)));
      return;
    }
    const prefs = await loadOrgAIPrefs(orgId);
    const model = resolveAIModel(prefs, "strategist");
    const startedAt = Date.now();
    const generated = await aiChat({
      provider: model.provider,
      model: model.model,
      systemPrompt: "Tu es un consultant SEO. Utilise uniquement les métriques fournies; ne prétends pas avoir consulté le contenu de la page. Retourne uniquement un JSON valide.",
      messages: [{
        role: "user",
        content: `Propose 3 actions prioritaires pour cette page à partir de ses données Google Search Console. Présente les recommandations comme des hypothèses à valider, sans garantir de résultats.\n${JSON.stringify(opportunity)}\nFormat: {"summary":"...","actions":[{"title":"...","reason":"...","validation":"..."}]}`,
      }],
      maxTokens: model.maxTokens,
      json: true,
    });
    const strategy = parseContentDecayStrategy(generated.text ?? "");
    if (!strategy) {
      res.status(502).json({ error: "La recommandation IA reçue était incomplète. Réessayez." });
      return;
    }
    recordCompletedUsageDeferred({
      feature: "strategist",
      orgId,
      userId: (req as OrgRequest).userId ?? "unknown",
      model: model.model as AIModel,
      provider: model.provider,
      tokensIn: generated.usage?.promptTokens ?? 0,
      tokensOut: generated.usage?.completionTokens ?? 0,
      latencyMs: Date.now() - startedAt,
      success: true,
      requestId: `content_decay_${Date.now()}`,
    });
    res.json({ ok: true, source: "google_search_console", page, strategy });
  } catch (err) {
    logger.error({ err, orgId, page }, "[seo-content-decay-radar] strategie en echec");
    res.status(503).json({ error: "Impossible de générer une recommandation à partir des données Search Console." });
  }
});

export default router;
