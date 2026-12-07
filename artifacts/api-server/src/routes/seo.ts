import { Router } from "express";
import { canWrite } from "../middlewares/requireRole.js";
import { requireAddon } from "../middlewares/planGate.js";
import { pool } from "@workspace/db";
import {
  isDataForSEOConfigured,
  verifierEtConsommerQuota,
  rembourserQuota,
  suivreAppelsPayants,
  getQuotaUsage,
  getQuotaUsageFromDB,
  getKeywordSuggestions,
  getSERP,
  getCompetitors,
  getBacklinks,
  getBacklinkHistory,
  getBacklinkDetails,
  getDomainMetrics,
  getKeywordDifficulty,
  getLocalPackRank,
  getGoogleMapsResults,
  getAIVisibility,
  getContentOptimization,
  generateSEOMissions,
} from "../services/dataforseo-service.js";
import { checkLLMVisibility } from "../services/llm-visibility.js";
import { getTopKeywords } from "../services/gsc-service.js";
import { store } from "../services/store.js";
import { logger } from "../lib/logger.js";

const router = Router();
const backlinkRequestUntil = new Map<string, number>();
// Cache memoire des derniers resultats REELS (6 h) : le chargement initial du dashboard relit ce cache
// sans appel fournisseur ni cooldown. Le cooldown 30 s ne concerne que l'actualisation explicite (?refresh=1).
const BACKLINK_CACHE_TTL_MS = 6 * 3600_000;
const backlinkCache = new Map<string, { at: number; data: Record<string, unknown> }>();
const backlinkCacheKey = (orgId: string, domain: string) => `${orgId}:${domain.trim().toLowerCase()}`;
const backlinkCachedRead = (req: import("express").Request, res: import("express").Response, next: import("express").NextFunction) => {
  if (String(req.query["refresh"] ?? "") === "1") { next(); return; }
  const orgId = String((req as unknown as Record<string, unknown>)["orgId"] ?? "default");
  const domain = typeof req.query["domain"] === "string" ? req.query["domain"] : "";
  const hit = domain ? backlinkCache.get(backlinkCacheKey(orgId, domain)) : undefined;
  if (hit && Date.now() - hit.at < BACKLINK_CACHE_TTL_MS) {
    res.json({ domain: domain.trim(), ...hit.data, cached: true, fetched_at: new Date(hit.at).toISOString() });
    return;
  }
  next();
};
const backlinkCooldown = (kind: string) => (req: import("express").Request, res: import("express").Response, next: import("express").NextFunction) => {
  const orgId = String((req as unknown as Record<string, unknown>)["orgId"] ?? "default");
  const now = Date.now();
  const key = `${orgId}:${kind}`;
  const until = backlinkRequestUntil.get(key) ?? 0;
  if (until > now) {
    res.setHeader("Retry-After", String(Math.ceil((until - now) / 1000)));
    res.status(429).json({ error: "Veuillez patienter avant de relancer cet appel DataForSEO.", code: "BACKLINK_COOLDOWN" });
    return;
  }
  if (backlinkRequestUntil.size > 5000) {
    for (const [entry, expiry] of backlinkRequestUntil) if (expiry <= now) backlinkRequestUntil.delete(entry);
  }
  backlinkRequestUntil.set(key, now + 30_000);
  next();
};

// ── Helper — persisted Local SEO ranking usage ───────────────────────────────
// `used` is derived from the persisted ranking-history rows for the current day
// (survives F5/reconnection — it is not an in-memory counter). `limit` is the
// DataForSEO daily quota for this org's plan. Org isolation is enforced by the
// WHERE org_id filter.
async function getRankingUsage(orgId: string): Promise<{ used: number; limit: number }> {
  const { limit } = getQuotaUsage(orgId);
  const r = await pool.query<{ n: string }>(
    `SELECT COUNT(*)::int AS n
     FROM local_seo_ranking_history
     WHERE org_id=$1 AND searched_at::date = (NOW())::date`,
    [orgId]
  );
  const used = Number(r.rows[0]?.n ?? 0);
  return { used, limit };
}

/**
 * Durably reserve one provider call before it is made. Pending rows count
 * toward the daily quota but are hidden from history until finalized. The
 * per-org advisory lock serializes concurrent callers across app instances.
 */
async function reserveRankingSearch(
  orgId: string,
  id: string,
  keyword: string,
  location: string,
): Promise<{ reserved: boolean; used: number; limit: number }> {
  const { limit } = getQuotaUsage(orgId);
  const client = await pool.connect();
  let txActive = false;
  try {
    await client.query("BEGIN");
    txActive = true;
    await client.query(
      `SELECT pg_advisory_xact_lock(hashtext($1)::bigint)`,
      [`local-seo-rankings:${orgId}`],
    );
    const count = await client.query<{ n: string }>(
      `SELECT COUNT(*)::int AS n
       FROM local_seo_ranking_history
       WHERE org_id=$1 AND searched_at::date = (NOW())::date`,
      [orgId],
    );
    const usedBefore = Number(count.rows[0]?.n ?? 0);
    if (usedBefore >= limit) {
      await client.query("ROLLBACK");
      txActive = false;
      return { reserved: false, used: usedBefore, limit };
    }
    await client.query(
      `INSERT INTO local_seo_ranking_history (id, org_id, keyword, location, results, searched_at)
       VALUES ($1,$2,$3,$4,$5::jsonb,NOW())`,
      [id, orgId, keyword, location, JSON.stringify({ _status: "pending" })],
    );
    await client.query("COMMIT");
    txActive = false;
    return { reserved: true, used: usedBefore + 1, limit };
  } catch (err) {
    // Only ROLLBACK if the transaction is still open — prevents 25P01 in Supabase logs
    if (txActive) { await client.query("ROLLBACK").catch(() => {}); }
    throw err;
  } finally {
    client.release();
  }
}

async function finalizeRankingSearch(orgId: string, id: string, rankings: unknown[]): Promise<void> {
  const result = await pool.query(
    `UPDATE local_seo_ranking_history
     SET results=$3::jsonb
     WHERE id=$1 AND org_id=$2
       AND jsonb_typeof(results)='object'
       AND results->>'_status'='pending'`,
    [id, orgId, JSON.stringify(rankings)],
  );
  if ((result.rowCount ?? 0) !== 1) {
    throw new Error("ranking reservation unavailable during finalization");
  }
}

async function releaseRankingSearch(orgId: string, id: string): Promise<void> {
  await pool.query(
    `DELETE FROM local_seo_ranking_history
     WHERE id=$1 AND org_id=$2
       AND jsonb_typeof(results)='object'
       AND results->>'_status'='pending'`,
    [id, orgId],
  );
}

// ── Helper — quota check middleware factory ───────────────────────────────────

/**
 * Parametre texte obligatoire. Aucune valeur d'exemple n'est substituee : un appel fournisseur
 * paye (et decompte du quota) porterait sinon sur un domaine ou un mot-cle qui n'est pas celui
 * du client, et la reponse presenterait des mesures sans rapport avec lui.
 */
function textParam(value: unknown, max = 253): string | null {
  if (typeof value !== "string") return null;
  const v = value.trim();
  return v.length > 0 && v.length <= max ? v : null;
}
function missingParam(res: import("express").Response, name: string): void {
  res.status(400).json({ error: `${name} required`, code: "MISSING_PARAMETER", parameter: name });
}

/**
 * Reserve une unite de quota DataForSEO avant de laisser passer la requete.
 *
 * Trois reponses possibles :
 *   - 429 : le plafond du jour est atteint pour cette organisation.
 *   - 503 : PostgreSQL est injoignable, donc le quota n'est pas verifiable.
 *           Politique fail-closed : aucun appel payant n'est autorise, et le
 *           corps ne dit rien de l'etat interne de l'infrastructure.
 *   - le traitement normal.
 *
 * Si le traitement n'a declenche AUCUN appel payant abouti — organisation sans
 * identifiants DataForSEO, ou erreur du fournisseur — l'unite reservee est
 * rendue : DataForSEO ne facture pas ces appels, le client ne doit pas les payer
 * sur son quota.
 */
function withQuota(handler: (req: import("express").Request, res: import("express").Response) => Promise<void>) {
  return async (req: import("express").Request, res: import("express").Response): Promise<void> => {
    const orgId = (req as unknown as Record<string, unknown>)["orgId"] as string ?? "default";
    const plan  = ((req as unknown as Record<string, unknown>)["me"] as Record<string,string> | undefined)?.plan ?? "Pro";

    // `checkAndIncrementQuota` est async : sans `await`, l'expression testee
    // etait une Promise, toujours vraie, donc `!promise` toujours faux. La
    // branche 429 ne se declenchait JAMAIS, et le plafond de 1000 requetes
    // DataForSEO par jour et par organisation n'etait applique sur aucun des
    // onze endpoints enveloppes par withQuota.
    const verdict = await verifierEtConsommerQuota(orgId, plan);
    if (!verdict.autorise) {
      if (verdict.motif === "indisponible") {
        res.status(503).json({
          error: "Vérification du quota indisponible. Réessayez dans un instant.",
          code: "QUOTA_CHECK_UNAVAILABLE",
        });
        return;
      }
      res.status(429).json({
        error: "Quota API DataForSEO dépassé pour aujourd'hui",
        used: verdict.utilise, limit: verdict.limite, plan,
        upgradeUrl: "/billing",
      });
      return;
    }

    const { appelsReussis } = await suivreAppelsPayants(async () => { await handler(req, res); });
    if (appelsReussis === 0) await rembourserQuota(orgId, 1);
  };
}

// ── GET /api/seo/status ───────────────────────────────────────────────────────

router.get("/seo/status", async (req, res) => {
  const orgId = (req as unknown as Record<string, unknown>)["orgId"] as string ?? "default";
  const plan  = ((req as unknown as Record<string, unknown>)["me"] as Record<string,string> | undefined)?.plan ?? "Pro";
  // Use the DB-backed version so the count survives server restarts (F5-safe).
  const { used, limit } = await getQuotaUsageFromDB(orgId, plan);
  res.json({
    configured: await isDataForSEOConfigured(orgId),
    plan, quota: { used, limit, remaining: Math.max(0, limit - used) },
  });
});

// ── GET /api/seo/keywords ─────────────────────────────────────────────────────

router.get("/seo/keywords", withQuota(async (req, res) => {
  const orgId = (req as unknown as Record<string, unknown>)["orgId"] as string ?? "default";
  const { keyword: raw_keyword, location = "France", language = "fr" } = req.query as Record<string,string>;
  const keyword = textParam(raw_keyword, 120);
  if (!keyword) { missingParam(res, "keyword"); return; }
  try {
    const data = await getKeywordSuggestions(keyword, location, language, orgId);
    res.json({ keyword, location, language, count: data.length, keywords: data });
  } catch (e) {
    res.status(500).json({ error: "Keyword fetch failed" });
  }
}));

// ── GET /api/seo/serp ─────────────────────────────────────────────────────────

router.get("/seo/serp", withQuota(async (req, res) => {
  const orgId = (req as unknown as Record<string, unknown>)["orgId"] as string ?? "default";
  const { keyword: raw_keyword, location = "France", language = "fr" } = req.query as Record<string,string>;
  const keyword = textParam(raw_keyword, 120);
  if (!keyword) { missingParam(res, "keyword"); return; }
  try {
    const data = await getSERP(keyword, location, language, orgId);
    res.json({ keyword, location, count: data.length, results: data });
  } catch (e) {
    res.status(500).json({ error: "SERP fetch failed" });
  }
}));

// ── GET /api/seo/competitors ──────────────────────────────────────────────────

router.get("/seo/competitors", withQuota(async (req, res) => {
  const orgId = (req as unknown as Record<string, unknown>)["orgId"] as string ?? "default";
  const { domain: raw_domain } = req.query as Record<string,string>;
  const domain = textParam(raw_domain);
  if (!domain) { missingParam(res, "domain"); return; }
  try {
    const data = await getCompetitors(domain, orgId);
    res.json({ domain, count: data.length, competitors: data });
  } catch (e) {
    res.status(500).json({ error: "Competitors fetch failed" });
  }
}));

// ── GET /api/seo/backlinks ────────────────────────────────────────────────────
// Requires backlinkIntelligence add-on (Pro/Ultra include it; Standard requires purchase).

const backlinkAddonGate = requireAddon("backlinkIntelligence", "Backlink Intelligence");

router.get("/seo/backlinks", backlinkAddonGate, backlinkCachedRead, backlinkCooldown("summary"), withQuota(async (req, res) => {
      const orgId = (req as unknown as Record<string, unknown>)["orgId"] as string ?? "default";
      const { domain } = req.query as Record<string, string | undefined>;
      if (!domain || !domain.trim() || domain.length > 253) {
        res.status(400).json({ error: "domain required", code: "INVALID_DOMAIN" });
        return;
      }
      const target = domain.trim();
      try {
        const { loadBillingContext } = await import("../services/billing-context.js");
        const bCtx = await loadBillingContext(orgId).catch(() => null);
        if (!bCtx?.addons?.["backlinkIntelligence"]) {
          res.status(403).json({ error: "L'add-on Backlink Intelligence est requis pour accéder à cette fonctionnalité.", code: "ADDON_REQUIRED", addonKey: "backlinkIntelligence" });
          return;
        }
        const data = await getBacklinks(target, orgId);
        if (data.available) backlinkCache.set(backlinkCacheKey(orgId, target), { at: Date.now(), data: data as unknown as Record<string, unknown> });
        res.json({ domain: target, ...data });
      } catch {
        res.status(503).json({ domain: target, available: false, code: "BACKLINK_DATA_UNAVAILABLE", reason: "provider_error" });
      }
    }));

// ── GET /api/seo/domain-metrics ───────────────────────────────────────────────

router.get("/seo/domain-metrics", withQuota(async (req, res) => {
  const orgId = (req as unknown as Record<string, unknown>)["orgId"] as string ?? "default";
  const { domain: raw_domain } = req.query as Record<string,string>;
  const domain = textParam(raw_domain);
  if (!domain) { missingParam(res, "domain"); return; }
  try {
    const data = await getDomainMetrics(domain, orgId);
    res.json(data);
  } catch (e) {
    res.status(500).json({ error: "Domain metrics fetch failed" });
  }
}));

// ── GET /api/seo/keyword-difficulty ──────────────────────────────────────────

router.get("/seo/keyword-difficulty", withQuota(async (req, res) => {
  const orgId = (req as unknown as Record<string, unknown>)["orgId"] as string ?? "default";
  const { keyword: raw_keyword } = req.query as Record<string,string>;
  const keyword = textParam(raw_keyword, 120);
  if (!keyword) { missingParam(res, "keyword"); return; }
  try {
    const difficulty = await getKeywordDifficulty(keyword, orgId);
    res.json({ keyword, difficulty });
  } catch (e) {
    res.status(500).json({ error: "Keyword difficulty fetch failed" });
  }
}));

// ── GET /api/seo/local-rank ───────────────────────────────────────────────────

router.get("/seo/local-rank", withQuota(async (req, res) => {
  const orgId = (req as unknown as Record<string, unknown>)["orgId"] as string ?? "default";
  const { keyword: raw_keyword, location: raw_location } = req.query as Record<string,string>;
  const keyword = textParam(raw_keyword, 120);
  if (!keyword) { missingParam(res, "keyword"); return; }
  const location = textParam(raw_location, 120);
  if (!location) { missingParam(res, "location"); return; }
  try {
    const data = await getLocalPackRank(keyword, location, orgId);
    res.json({ keyword, location, count: data.length, results: data });
  } catch (e) {
    res.status(500).json({ error: "Local rank fetch failed" });
  }
}));

// ── GET /api/seo/maps ─────────────────────────────────────────────────────────

router.get("/seo/maps", withQuota(async (req, res) => {
  const orgId = (req as unknown as Record<string, unknown>)["orgId"] as string ?? "default";
  const { keyword: raw_keyword, location: raw_location } = req.query as Record<string,string>;
  const keyword = textParam(raw_keyword, 120);
  if (!keyword) { missingParam(res, "keyword"); return; }
  const location = textParam(raw_location, 120);
  if (!location) { missingParam(res, "location"); return; }
  try {
    const data = await getGoogleMapsResults(keyword, location, orgId);
    if (data.error) { res.status(502).json({ error: "Maps fetch failed" }); return; }
    res.json({ keyword, location, count: data.results.length, results: data.results });
  } catch (e) {
    res.status(500).json({ error: "Maps fetch failed" });
  }
}));

// ── GET /api/seo/ai-mentions ──────────────────────────────────────────────────

router.get("/seo/ai-mentions", withQuota(async (req, res) => {
      const { keyword: raw_keyword } = req.query as Record<string,string>;
  const keyword = textParam(raw_keyword, 120);
  if (!keyword) { missingParam(res, "keyword"); return; }
      try {
        const data = await getAIVisibility(keyword);
        if ("available" in data && data.available === false) {
          res.status(503).json(data);
          return;
        }
        res.json(data);
      } catch {
        res.status(503).json({ available: false, code: "AI_VISIBILITY_UNAVAILABLE", error: "Le service de visibilité IA est indisponible." });
      }
    }));

// ── POST /api/seo/content-optimization ───────────────────────────────────────

router.post("/seo/content-optimization", canWrite, withQuota(async (req, res) => {
  const orgId = (req as unknown as Record<string, unknown>)["orgId"] as string ?? "default";
  const { url } = req.body as { url?: string };
  if (!url) { res.status(400).json({ error: "url required" }); return; }
  try {
    // Feature gate: advancedSeoLab add-on required for deep content analysis
    const { loadBillingContext } = await import("../services/billing-context.js");
    const bCtx = await loadBillingContext(orgId).catch(() => null);
    if (!bCtx?.addons?.["advancedSeoLab"]) {
      res.status(403).json({
        error: "L'add-on Advanced SEO Lab est requis pour l'optimisation de contenu avancée.",
        code: "ADDON_REQUIRED", addonKey: "advancedSeoLab",
      });
      return;
    }
    // Mot-cle cible : celui fourni, sinon le mot-cle suivi par l'organisation qui a le plus de volume.
    // Jamais une valeur d'exemple : la page d'un client ne doit pas etre evaluee contre « seo local ».
    const asked = textParam((req.body as { keyword?: unknown }).keyword, 120);
    let keyword = asked;
    if (!keyword) {
      const tracked = await (req as unknown as { orgDb: (sql: string, v?: unknown[]) => Promise<{ rows: Array<{ keyword?: string }> }> })
        .orgDb(`SELECT keyword FROM tracked_keywords WHERE org_id=$1 AND active=true ORDER BY search_volume DESC NULLS LAST, created_at ASC LIMIT 1`, [orgId]);
      keyword = textParam(tracked.rows[0]?.keyword, 120);
    }
    if (!keyword) {
      res.status(422).json({ error: "No target keyword: provide `keyword` or track at least one keyword.", code: "KEYWORD_REQUIRED" });
      return;
    }
    const data = await getContentOptimization(url, keyword, orgId);
    await store.logActivity({
      type: "audit", label: `Analyse de contenu : ${url}`, targetId: url, targetType: "url", orgId,
      userId: (req as any).orgContext?.userId || (req as any).orgContext?.email,
      userName: (req as any).orgContext?.name || (req as any).orgContext?.email,
    }).catch(() => {});
    res.json(data);
  } catch (e) {
    const code = e instanceof Error && "code" in e ? String((e as Error & { code: string }).code) : "DATAFORSEO_PROVIDER_ERROR";
    const unavailable = code === "DATAFORSEO_NOT_CONFIGURED";
    res.status(unavailable ? 503 : 502).json({ ok: false, code, error: unavailable ? "DataForSEO n'est pas configuré pour cette organisation." : "DataForSEO n'a pas pu analyser cette page." });
  }
}));

// ── POST /api/seo/generate-missions ──────────────────────────────────────────

router.post("/seo/generate-missions", canWrite, requireAddon("advancedSeoLab", "Advanced SEO Lab"), withQuota(async (req, res) => {
      const orgId = (req as unknown as Record<string, unknown>)["orgId"] as string ?? "default";
      const { domain } = req.body as { domain?: string };
      if (!domain || typeof domain !== "string" || domain.length > 253) { res.status(400).json({ ok: false, code: "INVALID_DOMAIN", error: "domain required" }); return; }
      try {
        const rows = await getTopKeywords(orgId, 20, 28);
        const keywords = rows.map(row => String((row as { keyword?: unknown })?.keyword ?? "").trim()).filter(Boolean).slice(0, 20);
        if (!keywords.length) { res.status(422).json({ ok: false, code: "SEO_KEYWORDS_UNAVAILABLE", error: "Aucun mot-clé Google Search Console récent n'est disponible pour générer des missions." }); return; }
        const missions = await generateSEOMissions(orgId, domain, keywords);
        res.json({ ok: true, domain, missions });
      } catch (e) {
        const code = e instanceof Error && "code" in e ? String((e as Error & { code: string }).code) : "DATAFORSEO_PROVIDER_ERROR";
        const unavailable = code === "DATAFORSEO_NOT_CONFIGURED";
        res.status(unavailable ? 503 : 502).json({ ok: false, code, error: unavailable ? "DataForSEO n'est pas configuré pour cette organisation." : "DataForSEO n'a pas pu générer les missions." });
      }
    }));

// ── GET /api/seo/llm-visibility ───────────────────────────────────────────────

// ── GET /local-seo  (alias: /local-seo/status) ───────────────────────────────────
// Agregat reel pour le dashboard (Local SEO + Growth) : note moyenne, nombre d'avis, zones.
// Jamais de valeur inventee : `state` dit explicitement pourquoi une donnee est absente.
//   not_connected  -> aucun compte Google Business Profile connecte (avgRating/reviewCount/zones = null/[])
//   no_data        -> GBP connecte mais aucune note/avis synchronise
//   ok             -> au moins une donnee reelle
type LocalSeoDb = (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
export type LocalSeoZone = {
  id: string; name: string; keyword: string | null; vis: number; dominated: boolean;
  averageRank: number | null; measuredPoints: number; totalPoints: number;
  prev: null; trend: null; kw: null; reviews: null; comp: null;
};

export async function buildLocalSeoSummary(db: LocalSeoDb, orgId: string) {
  let failures = 0; // requetes en erreur : une base indisponible ne doit jamais passer pour « non connecte »
  const locRow = await db(
    `SELECT address, city, latitude, longitude FROM organizations WHERE id=$1`, [orgId]
  ).catch(() => { return { rows: [] as Record<string, unknown>[] }; });
  const loc = locRow.rows[0];
  const hasLocation = !!(loc?.latitude || loc?.address);
  const gbpRow = await db(
    `SELECT COUNT(*) AS cnt FROM google_tokens WHERE org_id=$1`, [orgId]
  ).catch(() => { failures++; return { rows: [{ cnt: 0 }] as Record<string, unknown>[] }; });
  const hasGBP = Number(gbpRow.rows[0]?.cnt ?? 0) > 0;

  let avgRating: number | null = null;
  let reviewCount: number | null = null;
  let gbpCount: number | null = null;
  if (hasGBP) {
    const agg = await db(
      `SELECT COUNT(*)::int AS locations,
              COALESCE(SUM(reviews_count), 0)::int AS review_count,
              SUM(rating * reviews_count) FILTER (WHERE rating IS NOT NULL AND reviews_count > 0) AS weighted,
              SUM(reviews_count) FILTER (WHERE rating IS NOT NULL AND reviews_count > 0) AS weight,
              AVG(rating) FILTER (WHERE rating IS NOT NULL) AS plain_avg
         FROM google_locations WHERE org_id=$1`, [orgId]
    ).catch(() => { failures++; return { rows: [] as Record<string, unknown>[] }; });
    const a = agg.rows[0];
    const locations = Number(a?.locations ?? 0);
    if (locations > 0) {
      gbpCount = locations;
      const weight = Number(a?.weight ?? 0);
      if (weight > 0) avgRating = Math.round((Number(a?.weighted) / weight) * 10) / 10;
      else if (a?.plain_avg != null) avgRating = Math.round(Number(a.plain_avg) * 10) / 10;
      reviewCount = Number(a?.review_count ?? 0);
    } else {
      const rv = await db(
        `SELECT COUNT(*)::int AS cnt, AVG(rating) AS avg FROM google_reviews WHERE org_id=$1 AND rating IS NOT NULL`, [orgId]
      ).catch(() => { failures++; return { rows: [] as Record<string, unknown>[] }; });
      const cnt = Number(rv.rows[0]?.cnt ?? 0);
      if (cnt > 0) { reviewCount = cnt; avgRating = Math.round(Number(rv.rows[0]?.avg) * 10) / 10; }
    }
  }

  // Zones = scans de carte de chaleur reellement mesures (local_heatmaps).
  const zones: LocalSeoZone[] = [];
  const hm = await db(
    `SELECT id, name, keyword, results FROM local_heatmaps
      WHERE org_id=$1 AND status='completed' ORDER BY created_at DESC LIMIT 20`, [orgId]
  ).catch(() => { failures++; return { rows: [] as Record<string, unknown>[] }; });
  for (const row of hm.rows) {
    let results: unknown = row["results"];
    if (typeof results === "string") { try { results = JSON.parse(results); } catch { results = null; } }
    const summary = (results && typeof results === "object" ? (results as Record<string, unknown>)["summary"] : null) as
      { dominanceScore?: number | null; averageRank?: number | null; measuredPoints?: number; totalPoints?: number } | null;
    if (!summary || typeof summary.dominanceScore !== "number" || !(Number(summary.measuredPoints) > 0)) continue;
    zones.push({
      id: String(row["id"]), name: String(row["name"] || row["keyword"] || "Zone"), keyword: row["keyword"] ? String(row["keyword"]) : null,
      vis: summary.dominanceScore, dominated: summary.dominanceScore >= 70,
      averageRank: typeof summary.averageRank === "number" ? summary.averageRank : null,
      measuredPoints: Number(summary.measuredPoints), totalPoints: Number(summary.totalPoints ?? 0),
      prev: null, trend: null, kw: null, reviews: null, comp: null,
    });
  }

  const hasData = avgRating !== null || reviewCount !== null || zones.length > 0;
  if (failures > 0 && !hasData) throw new Error("local-seo summary unavailable");
  const state: "not_connected" | "no_data" | "ok" = hasData ? "ok" : hasGBP ? "no_data" : "not_connected";
  return {
    ok: true,
    configured: hasLocation || hasGBP,
    hasLocation,
    hasGBP,
    gbpConnected: hasGBP,
    source: hasGBP ? "gbp" : hasLocation ? "manual" : "none",
    state,
    avgRating, reviewCount, gbpCount, zones,
  };
}

const localSeoSummaryHandler = async (req: import("express").Request, res: import("express").Response) => {
  const orgId = (req as unknown as Record<string, unknown>)["orgId"] as string ?? "default";
  try {
    const db = (req as unknown as Record<string, unknown>)["orgDb"] as LocalSeoDb | undefined;
    if (!db) { res.json({ ok: false, configured: false, source: "none", state: "not_connected", avgRating: null, reviewCount: null, zones: [] }); return; }
    res.json(await buildLocalSeoSummary(db, orgId));
  } catch {
    // Etat explicite : l'interface affiche « indisponible », jamais un 0 trompeur.
    res.status(503).json({ ok: false, configured: false, source: "error", state: "unavailable", avgRating: null, reviewCount: null, zones: [] });
  }
};
router.get("/local-seo", localSeoSummaryHandler);
router.get("/local-seo/status", localSeoSummaryHandler);

// ── GET /local-seo/citations ──────────────────────────────────────────────────
// DataForSEO backlinks are not local business citations and cannot prove NAP
// consistency. Until a citation provider is connected, return an explicit
// unavailable state instead of inventing citation records or health scores.
router.get("/local-seo/citations", async (req, res) => {
  const domain = req.query.domain as string | undefined;
  res.json({
    domain: domain ?? "",
    available: false,
    reason: "citation_provider_required",
    totalCitations: null,
    activeCitations: null,
    napConsistency: null,
    citations: [],
  });
});

// ── POST /local-seo/rankings ──────────────────────────────────────────────────
// Frontend (_submitLoadRankings) calls this with { keyword, location }.
// Returns grid-pack positions when DataForSEO is configured, empty array otherwise.
router.post("/local-seo/rankings", canWrite, async (req, res) => {
  const { keyword, location } = req.body as { keyword?: string; location?: string };
  const orgId = (req as unknown as Record<string, unknown>)["orgId"] as string ?? "default";
  if (!keyword || !location) {
    res.status(400).json({ ok: false, error: "keyword and location are required" });
    return;
  }
  try {
    if (await isDataForSEOConfigured(orgId)) {
      const histId = `rh_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      let reservation: { reserved: boolean; used: number; limit: number };
      try {
        reservation = await reserveRankingSearch(orgId, histId, keyword, location);
      } catch (persistErr) {
        logger.error({ err: persistErr, orgId }, "[seo] local-seo ranking reservation failed");
        res.status(502).json({
          ok: false, rankings: [], configured: true, reason: "persist_error",
          error: "La recherche n'a pas pu être réservée durablement. Aucun appel fournisseur n'a été lancé.",
        });
        return;
      }
      if (!reservation.reserved) {
        res.status(429).json({
          ok: false, rankings: [], configured: true, reason: "quota_exceeded",
          usage: { used: reservation.used, limit: reservation.limit },
          message: "Quota de recherches de classement local atteint pour aujourd'hui.",
        });
        return;
      }

      // Use getGoogleMapsResults (Maps API) so stored results include lat/lng for
      // direct map-marker placement and real result counts (not capped at 3).
      // NOTE: use the static import (top of file) — dynamic import bypasses vitest mocks.
      let rankings: unknown[];
      try {
        const mapsResult = await getGoogleMapsResults(keyword, location, orgId);
        rankings = mapsResult.results;
      } catch (providerErr) {
        try {
          await releaseRankingSearch(orgId, histId);
        } catch (cleanupErr) {
          logger.error(
            { err: cleanupErr, orgId, histId },
            "[seo] local-seo failed reservation cleanup failed",
          );
        }
        throw providerErr;
      }
      const resultCount = Array.isArray(rankings) ? rankings.length : 0;
      try {
        await finalizeRankingSearch(orgId, histId, rankings);
      } catch (persistErr) {
        logger.error({ err: persistErr, orgId, histId }, "[seo] local-seo ranking finalization failed");
        res.status(502).json({
          ok: false, rankings: [], configured: true, reason: "persist_error",
          error: "Le classement a été récupéré mais n'a pas pu être enregistré. Réessayez dans quelques instants.",
        });
        return;
      }
      const usage = { used: reservation.used, limit: reservation.limit };
      // Return the durable persisted row ID so the frontend can select the
      // newly-created history entry immediately without guessing by array index.
      res.json({ ok: true, keyword, location, rankings, count: resultCount, configured: true, usage, historyId: histId });
      return;
    }
    res.json({ ok: false, rankings: [], configured: false, reason: "not_configured",
      message: "Le service de classement local n'est pas encore configuré pour votre organisation." });
  } catch (e) {
    logger.error({ err: e, orgId }, "[seo] local-seo rankings provider error");
    res.status(502).json({ ok: false, rankings: [], configured: true, reason: "provider_error",
      error: "Le service de classement local est temporairement indisponible. Réessayez dans quelques instants." });
  }
});

// ── GET /local-seo/rankings/history ──────────────────────────────────────────
// Returns persisted ranking searches for this org (newest first, limit 50).
router.get("/local-seo/rankings/history", async (req, res) => {
  const orgId = (req as unknown as Record<string, unknown>)["orgId"] as string ?? "default";
  try {
    const r = await pool.query(
      `SELECT id, keyword, location, results, searched_at
       FROM local_seo_ranking_history
       WHERE org_id=$1 AND jsonb_typeof(results)='array'
       ORDER BY searched_at DESC
       LIMIT 50`,
      [orgId]
    );
    // results is stored as JSONB — node-pg returns it parsed, but tolerate a
    // string (legacy rows / text column drift) so Array.isArray(h.results) works.
    const history = r.rows.map(row => {
      const results = typeof row.results === "string"
        ? (() => { try { return JSON.parse(row.results); } catch { return []; } })()
        : (Array.isArray(row.results) ? row.results : []);
      // Expose an explicit real result count so the frontend never has to guess.
      return { ...row, results, resultCount: results.length, total_results: results.length };
    });
    // Persisted usage — derived from real rows so it survives F5. `used` is
    // today's ranking searches, `limit` is the DataForSEO daily quota.
    const usage = await getRankingUsage(orgId);
    res.json({ ok: true, history, count: history.length, usage });
  } catch (err) {
    logger.error({ err, orgId }, "[seo] local-seo ranking history fetch failed");
    res.status(500).json({
      ok: false,
      reason: "history_unavailable",
      error: "Impossible de charger l'historique des classements locaux.",
    });
  }
});

// ── DELETE /local-seo/rankings/history/:id ────────────────────────────────────
// Permanently removes one ranking history entry for this org.
// After deletion the entry will not reappear on refresh or reconnection.
router.delete("/local-seo/rankings/history/:id", canWrite, async (req, res) => {
  const orgId = (req as unknown as Record<string, unknown>)["orgId"] as string ?? "default";
  const { id } = req.params;
  if (!id) { res.status(400).json({ error: "id required" }); return; }
  try {
    const r = await pool.query(
      `DELETE FROM local_seo_ranking_history WHERE id = $1 AND org_id = $2 RETURNING id`,
      [id, orgId]
    );
    if (!r.rowCount) {
      res.status(404).json({ ok: false, error: "Entry not found or already deleted" });
      return;
    }
    logger.info({ orgId, id }, "[seo] local-seo history entry deleted");
    res.json({ ok: true, deleted: id });
  } catch (err) {
    logger.error({ err, orgId, id }, "[seo] local-seo history delete failed");
    res.status(500).json({ ok: false, error: "Deletion failed" });
  }
});

router.get("/seo/llm-visibility", withQuota(async (req, res) => {
  const { domain: raw_domain, sector } = req.query as Record<string,string>;
  const domain = textParam(raw_domain);
  if (!domain) { missingParam(res, "domain"); return; }
  const orgId = (req as unknown as Record<string, unknown>)["orgId"] as string ?? "default";
  try {
    const data = await checkLLMVisibility(domain, sector, orgId);
    res.json(data);
  } catch (e) {
    res.status(500).json({ error: "LLM visibility check failed" });
  }
}));

export default router;
