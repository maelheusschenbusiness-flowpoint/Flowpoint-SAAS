import { Router } from "express";
import { stableId } from "../lib/stable-id.js";
import { safeErrMsg } from "../lib/safe-error.js";
import { canWrite } from "../middlewares/requireRole.js";
import {
  createHeatmap, getHeatmaps, getHeatmapDetail,
  getMapsDashboard, generateAiLocalRecommendations, startHeatmapScan, resolveDefaultBusinessName,
} from "../services/local-maps-service.js";
import { withOrgDb } from "@workspace/db";
import { orgScopedDb } from "../lib/org-scoped-queryable.js";
import { isDataForSEOConfigured, checkAndIncrementQuota, getGoogleMapsResults } from "../services/dataforseo-service.js";
import { requireAddon, requireQuota } from "../middlewares/planGate.js";

const router = Router();

// localDominationMaps is a purchasable add-on (any plan).
router.use("/local-maps", requireAddon("localDominationMaps", "Local Domination Maps"));
const org = (req: import("express").Request) => ((req as unknown as { orgId?: string }).orgId ?? "default");
// Executeur sous RLS lie a l'organisation de la requete (aucune connexion retenue : sur pour les scans en arriere-plan).
const orgDb = (req: import("express").Request) => orgScopedDb(org(req));

router.get("/local-maps", async (req, res) => {
  try {
    const data = await getMapsDashboard(org(req), orgDb(req));
    res.json(data);
  } catch (err) { res.status(500).json({ error: safeErrMsg(err) }); }
});

router.get("/local-maps/heatmaps", async (req, res) => {
  try {
    const heatmaps = await getHeatmaps(org(req), orgDb(req));
    res.json({ heatmaps, count: heatmaps.length });
  } catch (err) { res.status(500).json({ error: safeErrMsg(err) }); }
});

router.get("/local-maps/heatmaps/:id", async (req, res) => {
  try {
    const data = await getHeatmapDetail(org(req), req.params.id, orgDb(req));
    res.json(data);
  } catch (err) { res.status(500).json({ error: safeErrMsg(err) }); }
});

// Plafond de heatmaps du plan (2 / 10 / 50) : compte les heatmaps de l'organisation.
// Les heatmaps existantes restent consultables et re-scannables ; seule la CREATION est limitee.
router.post("/local-maps/heatmaps", canWrite, requireQuota("heatmaps", async (orgId) => {
  const r = await orgScopedDb(orgId).query(`SELECT COUNT(*)::int AS n FROM local_heatmaps WHERE org_id=$1`, [orgId]);
  return Number(r.rows[0]?.n ?? 0);
}), async (req, res) => {
  const { locationId, name, keyword, businessName, centerLat, centerLng, radiusKm, gridSize } = req.body as {
    locationId?: string; name?: string; keyword?: string; businessName?: string;
    centerLat?: number; centerLng?: number; radiusKm?: number; gridSize?: number;
  };
  const resolvedBusinessName = businessName?.trim() || await resolveDefaultBusinessName(org(req), orgDb(req)) || "";
  const radius = radiusKm ?? 5;
  const grid = gridSize ?? 7;
  if (!name?.trim() || name.length > 120 || !keyword?.trim() || keyword.length > 180 ||
      !resolvedBusinessName || resolvedBusinessName.length > 120 ||
      !Number.isFinite(centerLat) || centerLat! < -90 || centerLat! > 90 ||
      !Number.isFinite(centerLng) || centerLng! < -180 || centerLng! > 180 ||
      ![2, 5, 10, 20].includes(radius) || ![5, 7, 9].includes(grid)) {
    res.status(400).json({ error: "Nom, établissement (nom de la fiche Google Business ou champ businessName), mot-clé, coordonnées, rayon ou grille invalide." }); return;
  }
  try {
    const orgId = org(req);
    if (!await isDataForSEOConfigured(orgId)) {
      res.status(503).json({ error: "Le fournisseur de mesures locales (DataForSEO) n’est pas configuré : aucune position ne peut être mesurée.", code: "PROVIDER_NOT_CONFIGURED" }); return;
    }
    const heatmap = await createHeatmap(orgId, {
      locationId, name: name.trim(), keyword: keyword.trim(), businessName: resolvedBusinessName,
      centerLat: centerLat!, centerLng: centerLng!, radiusKm: radius, gridSize: grid,
    }, orgDb(req));
    const scanStarted = await startHeatmapScan(orgId, heatmap.id, orgDb(req));
    res.status(202).json({ ok: true, scanStarted, status: scanStarted ? "running" : "pending", heatmap });
  } catch (err) { res.status(500).json({ error: safeErrMsg(err) }); }
});

router.post("/local-maps/heatmaps/:id/scan", canWrite, async (req, res) => {
  const orgId = org(req);
  try {
    const heatmapId = String(req.params.id);
    const heatmap = await getHeatmapDetail(orgId, heatmapId, orgDb(req));
    if (!heatmap) { res.status(404).json({ error: "Heatmap introuvable." }); return; }
    if (!await isDataForSEOConfigured(orgId)) {
      res.status(503).json({ error: "Le fournisseur de mesures locales (DataForSEO) n’est pas configuré : aucune position ne peut être mesurée.", code: "PROVIDER_NOT_CONFIGURED" }); return;
    }
    const started = await startHeatmapScan(orgId, heatmapId, orgDb(req));
    if (!started) {
      res.status(409).json({ error: "Cette heatmap est déjà en cours d’analyse ou ne peut pas être relancée." });
      return;
    }
    res.status(202).json({ ok: true, status: "running" });
  } catch (err) { res.status(500).json({ error: safeErrMsg(err) }); }
});

router.delete("/local-maps/heatmaps/:id", canWrite, async (req, res) => {
  await orgDb(req).query(`DELETE FROM local_heatmaps WHERE id=$1 AND org_id=$2`, [req.params.id, org(req)]);
  res.json({ ok: true });
});

router.get("/local-maps/competitors", async (req, res) => {
  const { min_authority, in_pack, limit: lim = "20" } = req.query as Record<string, string>;
  {
    const orgId = org(req);
    let q = `SELECT * FROM competitor_map_results WHERE org_id=$1`;
    const params: unknown[] = [orgId];
    if (min_authority) { params.push(parseInt(min_authority, 10)); q += ` AND authority_score>=$${params.length}`; }
    if (in_pack === 'true') { q += ` AND is_local_pack=true`; }
    q += ` ORDER BY authority_score DESC LIMIT $${params.length + 1}`;
    params.push(parseInt(lim, 10));
    const r = await orgDb(req).query(q, params);
    res.json({ competitors: r.rows, count: r.rows.length });
  }
});

router.post("/local-maps/competitors/discover", canWrite, async (req, res) => {
  const { keyword, location } = req.body as { keyword?: string; location?: string };
  const orgId = org(req);
  if (!keyword?.trim() || !location?.trim() || keyword.length > 180 || location.length > 180) {
    res.status(400).json({ error: "Mot-clé et emplacement valides requis." }); return;
  }
  if (!await isDataForSEOConfigured(orgId)) {
    res.json({ ok: false, configured: false, competitors: [], message: "DataForSEO n’est pas configuré pour cette organisation." }); return;
  }
  if (!await checkAndIncrementQuota(orgId, 1)) {
    res.status(429).json({ error: "Le quota DataForSEO du jour est atteint.", code: "DATAFORSEO_QUOTA_EXCEEDED" }); return;
  }
  try {
    const normalizedKeyword = keyword.trim();
    const normalizedLocation = location.trim();
    const lookup = await getGoogleMapsResults(normalizedKeyword, normalizedLocation, orgId);
    if (lookup.error) {
      res.status(502).json({ ok: false, configured: true, competitors: [], error: "La recherche locale est indisponible. Réessayez dans un instant." });
      return;
    }
    const results = lookup.results;
    // Une seule transaction sous RLS pour toutes les lignes (moins d'allers-retours).
    await withOrgDb(orgId, async (client) => {
      for (const [idx, item] of results.entries()) {
        const placeId = item.placeId || `result_${idx}_${Buffer.from(`${item.name}|${item.address}|${item.rank}`).toString("base64url")}`;
        const id = stableId("map", orgId, normalizedKeyword, normalizedLocation, placeId);
        const authority = Math.min(100, Math.round((Number(item.rating) / 5) * 55 + Math.min(Number(item.reviews), 500) / 500 * 45));
        await client.query(
          `INSERT INTO competitor_map_results (id,org_id,keyword,location,place_id,name,address,category,rating,review_count,rank,photo_url,authority_score,fetched_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,NOW())
           ON CONFLICT (org_id,keyword,location,place_id) DO UPDATE SET name=EXCLUDED.name,address=EXCLUDED.address,category=EXCLUDED.category,rating=EXCLUDED.rating,review_count=EXCLUDED.review_count,rank=EXCLUDED.rank,photo_url=EXCLUDED.photo_url,authority_score=EXCLUDED.authority_score,fetched_at=NOW()`,
          [id, orgId, normalizedKeyword, normalizedLocation, placeId, item.name, item.address, item.category, item.rating, item.reviews, item.rank || idx + 1, item.photoUrl, authority],
        );
      }
    });
    const persisted = await orgScopedDb(orgId).query(
      `SELECT * FROM competitor_map_results WHERE org_id=$1 AND keyword=$2 AND location=$3 ORDER BY rank ASC NULLS LAST, review_count DESC`,
      [orgId, normalizedKeyword, normalizedLocation],
    );
    res.json({ ok: true, configured: true, competitors: persisted.rows, count: persisted.rows.length });
  } catch {
    res.status(502).json({ ok: false, configured: true, competitors: [], error: "La recherche locale est indisponible. Réessayez dans un instant." });
  }
});

router.post("/local-maps/competitors/:id/add", canWrite, async (req, res) => {
  const orgId = org(req);
  const client = orgDb(req);
  {
    const found = await client.query(`SELECT * FROM competitor_map_results WHERE id=$1 AND org_id=$2 LIMIT 1`, [req.params.id, orgId]);
    const item = found.rows[0];
    if (!item) { res.status(404).json({ error: "Concurrent local introuvable." }); return; }
    const existing = await client.query(`SELECT id FROM competitors WHERE org_id=$1 AND name=$2 LIMIT 1`, [orgId, item.name]);
    if (existing.rows[0]) { res.json({ ok: true, alreadyExists: true, id: existing.rows[0].id }); return; }
    const id = `comp${Date.now()}`;
    const created = await client.query(
      `INSERT INTO competitors (id,name,url,domain_rating,keywords,traffic,threat_level,delta,org_id,created_at)
       VALUES ($1,$2,$3,$4,0,0,'medium',0,$5,NOW()) RETURNING *`,
      [id, item.name, String(item.address || item.name), Math.min(100, Number(item.authority_score) || 0), orgId],
    );
    res.status(201).json({ ok: true, competitor: created.rows[0] });
  }
});

router.get("/local-maps/opportunities", async (req, res) => {
  const orgId = org(req);
  const r = await orgDb(req).query(`SELECT * FROM local_opportunities WHERE org_id=$1 ORDER BY score DESC LIMIT 20`, [orgId]);
  res.json({ opportunities: r.rows, count: r.rows.length });
});

router.get("/local-maps/visibility-scores", async (req, res) => {
  const r = await orgDb(req).query(`SELECT * FROM local_visibility_scores WHERE org_id=$1 ORDER BY created_at DESC LIMIT 20`, [org(req)]);
  res.json({ scores: r.rows, count: r.rows.length });
});

router.post("/local-maps/ai-recommendations", canWrite, async (req, res) => {
  try {
    const result = await generateAiLocalRecommendations(org(req), orgDb(req));
    res.json({ ok: true, status: result.status, message: result.message, summary: result.recommendations.map(r => `${r.title} — ${r.description}`).join("\n") || result.message || "", recommendations: result.recommendations });
  } catch (err) { res.status(500).json({ error: safeErrMsg(err) }); }
});

export default router;
