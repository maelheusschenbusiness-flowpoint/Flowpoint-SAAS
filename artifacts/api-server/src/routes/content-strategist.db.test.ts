/**
 * AI Content Strategist sur PostgreSQL REEL (aucun mock du chemin critique : collecte des donnees,
 * bail IA, persistance RLS, isolation entre organisations). Seuls le fournisseur IA, le compteur de
 * credits et la garde d'abonnement sont simules (aucun reseau, aucun Stripe).
 */
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@workspace/db", async (importOriginal) => importOriginal<typeof import("@workspace/db")>());
vi.mock("../lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), fatal: vi.fn() },
}));
const mocks = vi.hoisted(() => ({
  aiChat: vi.fn(),
  checkAIQuota: vi.fn(),
  record: vi.fn(),
  addonAllowed: true,
  gsc: { connected: false },
}));
vi.mock("../services/ai-provider.js", () => ({ aiChat: mocks.aiChat }));
vi.mock("../services/ai-engine.js", () => ({ checkAIQuota: mocks.checkAIQuota, recordCompletedUsageDeferred: mocks.record }));
vi.mock("../services/gsc-service.js", () => ({ getGSCStatus: async () => mocks.gsc }));
vi.mock("../middlewares/requireRole.js", () => ({ canWrite: (_q: unknown, _s: unknown, n: () => void) => n() }));
vi.mock("../middlewares/planGate.js", () => ({
  requireAddon: () => (_q: unknown, res: { status: (n: number) => { json: (b: unknown) => void } }, n: () => void) => {
    if (!mocks.addonAllowed) { res.status(402).json({ error: "addon_gate_blocked" }); return; }
    n();
  },
}));

import { pool } from "@workspace/db";
import { initDataTables } from "../services/init-data-tables.js";
import { initContentStrategistTables } from "../services/init-content-strategist-tables.js";
import router from "./content-strategist.js";

const ORG_A = `cs_org_a_${Date.now()}`;
const ORG_B = `cs_org_b_${Date.now()}`;
const day = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);

let dbOk = false;
beforeAll(async () => {
  try { await pool.query("SELECT 1"); dbOk = true; } catch { dbOk = false; }
  if (!dbOk) return;
  await initDataTables();
  await initContentStrategistTables();
  await pool.query(`CREATE TABLE IF NOT EXISTS public.ai_operation_leases (
    org_id TEXT NOT NULL, lease_key TEXT NOT NULL, owner_token TEXT NOT NULL,
    acquired_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), expires_at TIMESTAMPTZ NOT NULL, PRIMARY KEY (org_id, lease_key))`);
  // Comme en production : withOrgDb bascule sur le role app_user (RLS reelle).
  await pool.query(`GRANT ALL ON ALL TABLES IN SCHEMA public TO app_user`).catch(() => undefined);
}, 120_000);

async function clean() {
  if (!dbOk) return;
  for (const t of ["content_strategies", "tracked_keywords", "gsc_keyword_data", "gsc_page_data", "audits", "ai_operation_leases"]) {
    await pool.query(`DELETE FROM ${t} WHERE org_id = ANY($1::text[])`, [[ORG_A, ORG_B]]).catch(() => {});
  }
}
afterAll(clean);

async function seed(orgId: string) {
  const tk = (id: string, kw: string, pos: number, vol: number) => pool.query(
    `INSERT INTO tracked_keywords (id, org_id, keyword, current_position, search_volume, url) VALUES ($1,$2,$3,$4,$5,'https://site.test/guide')`,
    [`${orgId}_${id}`, orgId, kw, pos, vol]);
  await tk("1", "audit seo gratuit", 8, 1200);
  await tk("2", "checklist seo", 15, 800);
  await tk("3", "outil audit seo", 0, 500);
  await pool.query(`INSERT INTO gsc_keyword_data (org_id, keyword, date, impressions, clicks, position) VALUES
    ($1,'audit seo gratuit',$2,3000,90,7.5), ($1,'seo local',$2,1500,20,12)`, [orgId, day(3)]);
  await pool.query(`INSERT INTO gsc_page_data (org_id, page, date, impressions, clicks, position) VALUES ($1,'https://site.test/guide',$2,4000,100,8)`, [orgId, day(3)]);
  await pool.query(`INSERT INTO audits (id, org_id, url, score, status, issues) VALUES ($1,$2,'https://site.test',72,'completed',9)`, [`${orgId}_a`, orgId]);
}

const aiReply = () => JSON.stringify({
  summary: "Deux axes : audit et SEO local.",
  topics: [
    { title: "Guide de l'audit SEO", intent: "informational", keywords: ["audit seo gratuit", "outil audit seo", "mot inventé"], angle: "Pas à pas", rationale: "Forte demande, page en position 8.",
      brief: { workingTitle: "Audit SEO gratuit : le guide", targetReader: "Responsable marketing", outline: ["H2 Pourquoi auditer", "H2 Les étapes"], keyPoints: ["Citer les outils"], internalLinks: ["https://site.test/guide", "https://inconnu.test/x"] } },
    { title: "Checklist SEO", intent: "commercial", keywords: ["Checklist SEO"], angle: "Liste téléchargeable", rationale: "Position 15.",
      brief: { workingTitle: "Checklist SEO 2026", targetReader: "Freelance", outline: ["H2 Technique"], keyPoints: ["Exemples"], internalLinks: [] } },
    { title: "SEO local", intent: "transactional", keywords: ["seo local", "audit seo gratuit"], angle: "Cas commerçants", rationale: "1500 impressions.",
      brief: { workingTitle: "SEO local pour commerçants", targetReader: "Commerçant", outline: ["H2 Fiche Google"], keyPoints: ["Avis"], internalLinks: [] } },
  ],
});

const app = (orgId: string) => {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => { Object.assign(req, { orgId, userId: "user-1" }); next(); });
  a.use("/api", router);
  return a;
};

describe.skipIf(!process.env["DATABASE_URL"])("AI Content Strategist (PostgreSQL réel)", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.addonAllowed = true;
    mocks.gsc = { connected: false };
    mocks.checkAIQuota.mockResolvedValue({ allowed: true, remaining: 100 });
    mocks.aiChat.mockResolvedValue({ text: aiReply(), usage: { promptTokens: 500, completionTokens: 400 }, _ai: { provider: "openai", model: "gpt-5-mini" } });
    await clean();
  });

  it("garde add-on : 402 sans droit, aucun appel IA", async () => {
    mocks.addonAllowed = false;
    await request(app(ORG_A)).post("/api/content-strategist/generate").expect(402);
    await request(app(ORG_A)).get("/api/content-strategist").expect(402);
    expect(mocks.aiChat).not.toHaveBeenCalled();
  });

  it("422 explicite sans donnée : aucun appel IA, aucun contenu inventé", async () => {
    const r = await request(app(ORG_A)).post("/api/content-strategist/generate").expect(422);
    expect(r.body.code).toBe("NO_DATA");
    expect(mocks.aiChat).not.toHaveBeenCalled();
    const g = await request(app(ORG_A)).get("/api/content-strategist").expect(200);
    expect(g.body).toMatchObject({ state: "no_data", canGenerate: false, strategy: null });
  });

  it("génère, valide contre les données, calcule les chiffres côté serveur, persiste et relit", async () => {
    await seed(ORG_A);
    const r = await request(app(ORG_A)).post("/api/content-strategist/generate").expect(201);
    const topics = r.body.strategy.topics;
    expect(topics).toHaveLength(3);
    // « mot inventé » et l'URL inconnue sont retirés ; « audit seo gratuit » n'est utilisé qu'une fois.
    expect(topics.flatMap((t: { keywords: string[] }) => t.keywords).sort()).toEqual(["audit seo gratuit", "checklist seo", "outil audit seo", "seo local"]);
    const guide = topics.find((t: { title: string }) => t.title === "Guide de l'audit SEO");
    expect(guide.brief.internalLinks).toEqual(["https://site.test/guide"]);
    expect(guide.metrics).toMatchObject({ keywordCount: 2, totalSearchVolume: 1700, impressions: 3000, clicks: 90, category: "quick_win" });
    expect(guide.score).toBe(3000);
    expect(guide.justification).toMatch(/3\s?000 impressions/);
    expect(topics.map((t: { rank: number }) => t.rank)).toEqual([1, 2, 3]);
    expect(topics[0].score).toBeGreaterThanOrEqual(topics[1].score);

    const stored = await pool.query(`SELECT org_id, provider, model, created_by, jsonb_array_length(topics) AS n FROM content_strategies WHERE org_id=$1`, [ORG_A]);
    expect(stored.rows).toEqual([{ org_id: ORG_A, provider: "openai", model: "gpt-5-mini", created_by: "user-1", n: 3 }]);
    expect(mocks.record).toHaveBeenCalledWith(expect.objectContaining({ feature: "strategist", orgId: ORG_A, success: true, requestId: `content_strategist_${r.body.strategy.id}` }));

    const g = await request(app(ORG_A)).get("/api/content-strategist").expect(200);
    expect(g.body).toMatchObject({ state: "ready", canGenerate: true, dataSummary: { trackedKeywords: 3, gscKeywords: 2, gscPages: 1, audits: 1 } });
    expect(g.body.strategy.id).toBe(r.body.strategy.id);
    await request(app(ORG_A)).get(`/api/content-strategist/${r.body.strategy.id}`).expect(200);
    // L'IA n'a reçu que les données de l'organisation A.
    const prompt = mocks.aiChat.mock.calls[0]![0].messages[0].content as string;
    expect(prompt).toContain("audit seo gratuit");
  });

  it("isolation : l'organisation B ne voit ni les données ni la stratégie de A", async () => {
    await seed(ORG_A);
    const r = await request(app(ORG_A)).post("/api/content-strategist/generate").expect(201);
    const g = await request(app(ORG_B)).get("/api/content-strategist").expect(200);
    expect(g.body).toMatchObject({ state: "no_data", strategy: null, history: [] });
    await request(app(ORG_B)).get(`/api/content-strategist/${r.body.strategy.id}`).expect(404);
    await request(app(ORG_B)).post("/api/content-strategist/generate").expect(422);
  });

  it("503 explicite sans fournisseur IA, rien enregistré ni facturé", async () => {
    await seed(ORG_A);
    mocks.aiChat.mockRejectedValue(Object.assign(new Error("AI_ALL_PROVIDERS_FAILED"), { code: "AI_ALL_PROVIDERS_FAILED" }));
    const r = await request(app(ORG_A)).post("/api/content-strategist/generate").expect(503);
    expect(r.body.code).toBe("AI_UNAVAILABLE");
    expect((await pool.query(`SELECT 1 FROM content_strategies WHERE org_id=$1`, [ORG_A])).rowCount).toBe(0);
    expect(mocks.record).not.toHaveBeenCalled();
    // Le bail est libéré : une nouvelle tentative réussit.
    mocks.aiChat.mockResolvedValue({ text: aiReply(), usage: { promptTokens: 1, completionTokens: 1 }, _ai: { provider: "openai", model: "gpt-5-mini" } });
    await request(app(ORG_A)).post("/api/content-strategist/generate").expect(201);
  });

  it("réponse IA citant des données inconnues : 502, rien enregistré", async () => {
    await seed(ORG_A);
    mocks.aiChat.mockResolvedValue({ text: JSON.stringify({ summary: "x", topics: [{ title: "t", intent: "informational", keywords: ["inventé"], angle: "a", rationale: "r", brief: { workingTitle: "w", targetReader: "r", outline: ["o"], keyPoints: ["k"] } }] }), usage: {}, _ai: { provider: "openai", model: "gpt-5-mini" } });
    await request(app(ORG_A)).post("/api/content-strategist/generate").expect(502);
    expect((await pool.query(`SELECT 1 FROM content_strategies WHERE org_id=$1`, [ORG_A])).rowCount).toBe(0);
    expect(mocks.record).not.toHaveBeenCalled();
  });

  it("quota IA épuisé : 402 avec guidance, aucun appel fournisseur", async () => {
    await seed(ORG_A);
    mocks.checkAIQuota.mockResolvedValue({ allowed: false, remaining: 0 });
    const r = await request(app(ORG_A)).post("/api/content-strategist/generate").expect(402);
    expect(r.body.code).toBe("QUOTA_EXCEEDED");
    expect(mocks.aiChat).not.toHaveBeenCalled();
  });

  it("deux générations simultanées : une seule appelle le fournisseur (bail), l'autre reçoit 409", async () => {
    await seed(ORG_A);
    let release!: () => void;
    mocks.aiChat.mockImplementation(() => new Promise(resolve => { release = () => resolve({ text: aiReply(), usage: {}, _ai: { provider: "openai", model: "gpt-5-mini" } }); }));
    const first = request(app(ORG_A)).post("/api/content-strategist/generate").then(r => r);
    await vi.waitFor(() => expect(mocks.aiChat).toHaveBeenCalledTimes(1), { timeout: 5000 });
    const second = await request(app(ORG_A)).post("/api/content-strategist/generate");
    expect(second.status).toBe(409);
    release();
    expect((await first).status).toBe(201);
    expect(mocks.aiChat).toHaveBeenCalledTimes(1);
  });

  it("migration idempotente avec RLS et 4 politiques tenant_*", async () => {
    await initContentStrategistTables();
    await initContentStrategistTables();
    const rls = await pool.query(`SELECT rowsecurity FROM pg_tables WHERE schemaname='public' AND tablename='content_strategies'`);
    expect(rls.rows[0]?.rowsecurity).toBe(true);
    const pol = await pool.query(`SELECT policyname FROM pg_policies WHERE tablename='content_strategies'`);
    expect(pol.rows.map(r => r.policyname).sort()).toEqual(["tenant_delete", "tenant_insert", "tenant_select", "tenant_update"]);
  });
});
