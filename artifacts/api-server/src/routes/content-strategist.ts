import { Router, type Request } from "express";
import { randomUUID } from "node:crypto";
import { withOrgDb } from "@workspace/db";
import { canWrite } from "../middlewares/requireRole.js";
import { requireAddon } from "../middlewares/planGate.js";
import { logger } from "../lib/logger.js";
import { aiChat } from "../services/ai-provider.js";
import { loadOrgAIPrefs, resolveAIModel } from "../services/ai-prefs.js";
import { checkAIQuota, recordCompletedUsageDeferred, type AIModel } from "../services/ai-engine.js";
import { buildQuotaGuidance } from "../services/ai-quota.js";
import { acquireAiOperationLease, AiLeaseLostError, type AiOperationLease } from "../services/ai-operation-lease.js";
import { getGSCStatus } from "../services/gsc-service.js";
import {
  collectEvidence, hasEnoughEvidence, buildStrategyPrompt, parseStrategy, STRATEGIST_SYSTEM_PROMPT,
  MIN_KEYWORDS, type OrgQuery,
} from "../services/content-strategist.js";

type OrgRequest = Request & { orgId?: string; userId?: string };

const router = Router();
router.use("/content-strategist", requireAddon("aiContentStrategist", "AI Content Strategist"));

const isMissingTable = (e: unknown) => (e as { code?: string })?.code === "42P01";
const AI_DOWN_CODES = new Set(["AI_NOT_CONFIGURED", "AI_ALL_PROVIDERS_FAILED", "PROVIDER_UNAVAILABLE"]);

function orgOf(req: Request): string | null {
  const orgId = (req as OrgRequest).orgId;
  return orgId && orgId !== "default" ? orgId : null;
}

const NO_DATA_BODY = {
  code: "NO_DATA",
  error: `Aucune donnée exploitable : suivez au moins ${MIN_KEYWORDS} mots-clés (Mots-clés) ou connectez Google Search Console et lancez une synchronisation. Aucune stratégie n'est générée sans données réelles.`,
};

type StrategyRow = { id: string; summary: string; topics: unknown; evidence: unknown; provider: string | null; model: string | null; created_at: string | Date };
const present = (r: StrategyRow) => ({
  id: r.id, summary: r.summary, topics: r.topics, evidence: r.evidence,
  provider: r.provider, model: r.model, createdAt: new Date(r.created_at).toISOString(),
});

// GET /api/content-strategist — derniere strategie, historique court et etat des donnees (aucun appel IA).
router.get("/content-strategist", async (req, res) => {
  const orgId = orgOf(req);
  if (!orgId) { res.status(401).json({ error: "Contexte d’organisation requis." }); return; }
  try {
    const { latest, history, evidence } = await withOrgDb(orgId, async (c) => {
      const q: OrgQuery = (sql, values) => c.query(sql, values as unknown[]);
      let rows: StrategyRow[] = [];
      try {
        rows = (await c.query<StrategyRow>(
          `SELECT id, summary, topics, evidence, provider, model, created_at
             FROM content_strategies WHERE org_id = $1 ORDER BY created_at DESC, id DESC LIMIT 10`, [orgId])).rows;
      } catch (err) { if (!isMissingTable(err)) throw err; }
      return { latest: rows[0] ?? null, history: rows, evidence: await collectEvidence(q, orgId) };
    });
    const ready = hasEnoughEvidence(evidence);
    let gscConnected = false;
    if (!ready) gscConnected = (await getGSCStatus(orgId).catch(() => ({ connected: false }))).connected === true;
    res.json({
      ok: true,
      state: latest ? "ready" : ready ? "can_generate" : "no_data",
      canGenerate: ready,
      message: ready ? undefined : NO_DATA_BODY.error,
      gscConnected,
      dataSummary: evidence.counts,
      strategy: latest ? present(latest) : null,
      history: history.map(r => ({ id: r.id, createdAt: new Date(r.created_at).toISOString(), topicCount: Array.isArray(r.topics) ? r.topics.length : 0 })),
    });
  } catch (err) {
    logger.error({ err, orgId }, "[content-strategist] lecture en echec");
    res.status(503).json({ error: "Les données de stratégie de contenu sont temporairement indisponibles." });
  }
});

// GET /api/content-strategist/:id — une strategie de l'historique.
router.get("/content-strategist/:id", async (req, res) => {
  const orgId = orgOf(req);
  if (!orgId) { res.status(401).json({ error: "Contexte d’organisation requis." }); return; }
  try {
    const row = await withOrgDb(orgId, async (c) => (await c.query<StrategyRow>(
      `SELECT id, summary, topics, evidence, provider, model, created_at FROM content_strategies WHERE org_id = $1 AND id = $2`,
      [orgId, String(req.params["id"])])).rows[0] ?? null);
    if (!row) { res.status(404).json({ error: "Stratégie introuvable." }); return; }
    res.json({ ok: true, strategy: present(row) });
  } catch (err) {
    logger.error({ err, orgId }, "[content-strategist] lecture d'une strategie en echec");
    res.status(503).json({ error: "Les données de stratégie de contenu sont temporairement indisponibles." });
  }
});

// POST /api/content-strategist/generate — genere et enregistre une strategie a partir des donnees reelles.
router.post("/content-strategist/generate", canWrite, async (req, res) => {
  const orgId = orgOf(req);
  if (!orgId) { res.status(401).json({ error: "Contexte d’organisation requis." }); return; }
  let lease: AiOperationLease | null = null;
  try {
    const evidence = await withOrgDb(orgId, (c) => collectEvidence((sql, values) => c.query(sql, values as unknown[]), orgId));
    if (!hasEnoughEvidence(evidence)) { res.status(422).json(NO_DATA_BODY); return; }

    const quota = await checkAIQuota({ feature: "strategist", orgId });
    if (!quota.allowed) { res.status(402).json(buildQuotaGuidance(quota, await loadOrgAIPrefs(orgId))); return; }

    const acquired = await acquireAiOperationLease(orgId, "content-strategist", { maxWaitMs: 1_000 });
    if (acquired.status !== "acquired") {
      res.status(409).json({ code: "GENERATION_IN_PROGRESS", error: "Une génération est déjà en cours pour votre organisation. Réessayez dans un instant." });
      return;
    }
    lease = acquired.lease;

    const prefs = await loadOrgAIPrefs(orgId);
    const model = resolveAIModel(prefs, "strategist");
    const startedAt = Date.now();
    let generated;
    try {
      generated = await aiChat({
        provider: model.provider,
        model: model.model,
        systemPrompt: STRATEGIST_SYSTEM_PROMPT,
        messages: [{ role: "user", content: buildStrategyPrompt(evidence) }],
        maxTokens: Math.max(model.maxTokens, 3500),
        json: true,
      });
    } catch (err) {
      const code = (err as { code?: string })?.code;
      logger.error({ err, orgId, code }, "[content-strategist] fournisseur IA indisponible");
      if (code && AI_DOWN_CODES.has(code)) {
        res.status(503).json({ code: "AI_UNAVAILABLE", error: "Aucun fournisseur IA n'est disponible pour le moment. Aucune stratégie n'a été générée ni facturée." });
        return;
      }
      throw err;
    }

    const strategy = parseStrategy(generated.text ?? "", evidence);
    if (!strategy) {
      res.status(502).json({ code: "AI_INVALID_RESPONSE", error: "La réponse IA était incomplète ou citait des données inconnues. Réessayez ; rien n'a été enregistré." });
      return;
    }

    await lease.assertHeld();
    const id = `cs_${randomUUID()}`;
    const evidenceSummary = {
      windowDays: 28, counts: evidence.counts,
      keywordsAnalysed: evidence.keywords.length,
      sources: [
        ...(evidence.counts.trackedKeywords ? ["tracked_keywords"] : []),
        ...(evidence.counts.gscKeywords ? ["gsc_keyword_data"] : []),
        ...(evidence.counts.gscPages ? ["gsc_page_data"] : []),
        ...(evidence.counts.audits ? ["audits"] : []),
      ],
    };
    const createdAt = await withOrgDb(orgId, async (c) => {
      await lease!.lockInTransaction(c);
      const r = await c.query<{ created_at: string | Date }>(
        `INSERT INTO content_strategies (id, org_id, summary, topics, evidence, provider, model, created_by)
         VALUES ($1,$2,$3,$4::jsonb,$5::jsonb,$6,$7,$8) RETURNING created_at`,
        [id, orgId, strategy.summary, JSON.stringify(strategy.topics), JSON.stringify(evidenceSummary),
          generated._ai?.provider ?? model.provider, generated._ai?.model ?? model.model, (req as OrgRequest).userId ?? null]);
      return r.rows[0]!.created_at;
    });

    recordCompletedUsageDeferred({
      feature: "strategist",
      orgId,
      userId: (req as OrgRequest).userId ?? "unknown",
      model: (generated._ai?.model ?? model.model) as AIModel,
      provider: generated._ai?.provider ?? model.provider,
      tokensIn: generated.usage?.promptTokens ?? 0,
      tokensOut: generated.usage?.completionTokens ?? 0,
      latencyMs: Date.now() - startedAt,
      success: true,
      requestId: `content_strategist_${id}`,
    });
    res.status(201).json({
      ok: true,
      strategy: { id, summary: strategy.summary, topics: strategy.topics, evidence: evidenceSummary, provider: generated._ai?.provider ?? model.provider, model: generated._ai?.model ?? model.model, createdAt: new Date(createdAt).toISOString() },
    });
  } catch (err) {
    if (err instanceof AiLeaseLostError) {
      res.status(409).json({ code: "GENERATION_IN_PROGRESS", error: "La génération a été interrompue par une autre requête. Réessayez." });
      return;
    }
    logger.error({ err, orgId }, "[content-strategist] generation en echec");
    res.status(503).json({ error: "Impossible de générer la stratégie de contenu pour le moment." });
  } finally {
    await lease?.release();
  }
});

export default router;
