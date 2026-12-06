import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  orgDb: vi.fn(),
  aiChat: vi.fn(),
  checkAIQuota: vi.fn(),
  recordCompletedUsageDeferred: vi.fn(),
  loadOrgAIPrefs: vi.fn(),
  resolveAIModel: vi.fn(),
  buildQuotaGuidance: vi.fn(),
  getGSCStatus: vi.fn(),
  addonAllowed: true,
}));

vi.mock("../services/ai-provider.js", () => ({ aiChat: mocks.aiChat }));
vi.mock("../services/ai-prefs.js", () => ({
  loadOrgAIPrefs: mocks.loadOrgAIPrefs,
  resolveAIModel: mocks.resolveAIModel,
}));
vi.mock("../services/ai-engine.js", () => ({
  checkAIQuota: mocks.checkAIQuota,
  recordCompletedUsageDeferred: mocks.recordCompletedUsageDeferred,
}));
vi.mock("../services/ai-quota.js", () => ({ buildQuotaGuidance: mocks.buildQuotaGuidance }));
vi.mock("../services/gsc-service.js", () => ({ getGSCStatus: mocks.getGSCStatus }));
vi.mock("../middlewares/requireRole.js", () => ({
  canWrite: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../middlewares/planGate.js", () => ({
  requireAddon: () => (_req: unknown, res: { status: (n: number) => { json: (b: unknown) => void } }, next: () => void) => {
    if (!mocks.addonAllowed) {
      res.status(402).json({ error: "addon_gate_blocked" });
      return;
    }
    next();
  },
}));

import router from "./seo-content-decay-radar.js";

function makeApp(orgId = "org-a") {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    Object.assign(req, { orgId, userId: "user-a", orgDb: mocks.orgDb });
    next();
  });
  app.use("/api", router);
  return app;
}

function pageRows(page: string, declining = true) {
  const now = Date.now();
  return [
    { page, date: new Date(now - 40 * 86_400_000).toISOString().slice(0, 10), clicks: 100, impressions: 1_000, position: 4 },
    {
      page,
      date: new Date(now - 5 * 86_400_000).toISOString().slice(0, 10),
      clicks: declining ? 50 : 100, impressions: 900, position: declining ? 8 : 4,
    },
  ];
}

describe("SEO Content Decay Radar routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.addonAllowed = true;
    mocks.getGSCStatus.mockResolvedValue({ connected: true, activeSite: "https://site.example/", sitesCount: 1 });
    mocks.checkAIQuota.mockResolvedValue({ allowed: true });
    mocks.loadOrgAIPrefs.mockResolvedValue({});
    mocks.resolveAIModel.mockReturnValue({ provider: "openai", model: "gpt-4o-mini", maxTokens: 500 });
    mocks.aiChat.mockResolvedValue({
      text: JSON.stringify({
        summary: "La page perd des clics et des positions.",
        actions: [
          { title: "Vérifier le titre", reason: "Le CTR a baissé.", validation: "Comparer le CTR après mise à jour." },
          { title: "Actualiser la page", reason: "La position moyenne recule.", validation: "Comparer les positions dans GSC." },
          { title: "Renforcer les liens internes", reason: "La page perd en visibilité.", validation: "Suivre impressions et clics." },
        ],
      }),
      usage: { promptTokens: 60, completionTokens: 40 },
    });
  });
  afterEach(() => vi.unstubAllEnvs());

  it("renvoie les mesures GSC de l'organisation et les baisses derivees", async () => {
    mocks.orgDb.mockResolvedValue({ rows: pageRows("https://site.example/guide") });
    const response = await request(makeApp()).get("/api/seo-content-decay-radar");
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ ok: true, source: "google_search_console", state: "ready" });
    expect(response.body.opportunities[0]).toMatchObject({
      page: "https://site.example/guide",
      previous: { clicks: 100, impressions: 1_000 },
      current: { clicks: 50, impressions: 900 },
      lostClicks: 50,
      lostImpressions: 100,
      reasons: ["clicks_declining", "ctr_declining", "ranking_declining"],
    });
    expect(mocks.orgDb).toHaveBeenCalledWith(
      expect.stringContaining("WHERE org_id = $1 AND date >= $2 AND date < $3"),
      expect.arrayContaining(["org-a"]),
    );
    expect(mocks.aiChat).not.toHaveBeenCalled();
  });

  it("Google non connecte et aucune donnee : etat explicite 200, pas de 500", async () => {
    mocks.orgDb.mockResolvedValue({ rows: [] });
    mocks.getGSCStatus.mockResolvedValue({ connected: false, activeSite: null, sitesCount: 0 });
    const response = await request(makeApp()).get("/api/seo-content-decay-radar");
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ ok: true, state: "gsc_not_connected", opportunities: [], ctrOpportunities: [] });
    expect(response.body.message).toMatch(/Search Console n’est pas connecté/);
  });

  it("table gsc_page_data absente (42P01) : meme etat explicite, pas de 500", async () => {
    mocks.orgDb.mockRejectedValue(Object.assign(new Error('relation "gsc_page_data" does not exist'), { code: "42P01" }));
    mocks.getGSCStatus.mockResolvedValue({ connected: false, activeSite: null, sitesCount: 0 });
    const response = await request(makeApp()).get("/api/seo-content-decay-radar");
    expect(response.status).toBe(200);
    expect(response.body.state).toBe("gsc_not_connected");
  });

  it("Google connecte mais aucune ligne synchronisee : etat no_data", async () => {
    mocks.orgDb.mockResolvedValue({ rows: [] });
    const response = await request(makeApp()).get("/api/seo-content-decay-radar");
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ ok: true, state: "no_data", opportunities: [] });
  });

  it("une panne de base autre que table absente n'est pas transformee en succes vide", async () => {
    mocks.orgDb.mockRejectedValue(new Error("GSC data query unavailable"));
    const response = await request(makeApp()).get("/api/seo-content-decay-radar");
    expect(response.status).toBe(503);
    expect(response.body.ok).not.toBe(true);
    expect(response.body.opportunities).toBeUndefined();
  });

  it("organisation par defaut : 401", async () => {
    const response = await request(makeApp("default")).get("/api/seo-content-decay-radar");
    expect(response.status).toBe(401);
    expect(mocks.orgDb).not.toHaveBeenCalled();
  });

  it("genere une strategie uniquement pour une page dont la baisse est observee", async () => {
    const page = "https://site.example/guide";
    mocks.orgDb.mockResolvedValue({ rows: pageRows(page) });
    const response = await request(makeApp()).post("/api/seo-content-decay-radar/strategy").send({ page });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ ok: true, page, strategy: { summary: "La page perd des clics et des positions." } });
    expect(mocks.checkAIQuota).toHaveBeenCalledWith({ feature: "strategist", orgId: "org-a" });
    expect(mocks.recordCompletedUsageDeferred).toHaveBeenCalledWith(expect.objectContaining({
      feature: "strategist", orgId: "org-a", userId: "user-a", success: true,
    }));
  });

  it("n'appelle pas l'IA quand la page n'a aucune baisse mesuree", async () => {
    const page = "https://site.example/stable";
    mocks.orgDb.mockResolvedValue({ rows: pageRows(page, false) });
    const response = await request(makeApp()).post("/api/seo-content-decay-radar/strategy").send({ page });
    expect(response.status).toBe(404);
    expect(response.body.error).toMatch(/Aucune baisse mesurable/i);
    expect(mocks.checkAIQuota).not.toHaveBeenCalled();
    expect(mocks.aiChat).not.toHaveBeenCalled();
  });

  it("quota IA epuise : 402 sans appel IA", async () => {
    mocks.orgDb.mockResolvedValue({ rows: pageRows("https://site.example/guide") });
    mocks.checkAIQuota.mockResolvedValue({ allowed: false, remaining: 0 });
    mocks.buildQuotaGuidance.mockReturnValue({ code: "QUOTA_EXCEEDED" });
    const response = await request(makeApp()).post("/api/seo-content-decay-radar/strategy").send({ page: "https://site.example/guide" });
    expect(response.status).toBe(402);
    expect(mocks.aiChat).not.toHaveBeenCalled();
  });

  it("la garde add-on bloque lecture et ecriture, meme avec simulateAddon=1", async () => {
    mocks.addonAllowed = false;
    const getResponse = await request(makeApp()).get("/api/seo-content-decay-radar?simulateAddon=1");
    const postResponse = await request(makeApp()).post("/api/seo-content-decay-radar/strategy?simulateAddon=1").send({ page: "https://site.example/guide" });
    expect(getResponse.status).toBe(402);
    expect(postResponse.status).toBe(402);
    expect(mocks.orgDb).not.toHaveBeenCalled();
    expect(mocks.aiChat).not.toHaveBeenCalled();
  });
});
