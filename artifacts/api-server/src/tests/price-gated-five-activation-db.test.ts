/**
 * Les 5 add-ons « garde prix » restants (SEO Content Decay Radar, Agency Portfolio Priorities,
 * GBP Performance & Leads, Local Landing Opportunities, Local Presence Optimizer) :
 * variable de prix LIVE posée (simulée) -> catalogue -> devis d'achat -> activation (org_addons)
 * -> garde requireAddon reelle -> route -> etat explicite sans donnee Google.
 * Base PostgreSQL reelle ; aucun appel Stripe ni Google. Sans variable : rien n'est visible.
 */
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@workspace/db", async (importOriginal) => importOriginal<typeof import("@workspace/db")>());
vi.mock("../lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), fatal: vi.fn() },
}));
vi.mock("../middlewares/requireRole.js", () => ({
  canWrite: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

const GATED = [
  { key: "seoContentDecayRadar", env: "STRIPE_PRICE_ID_SEO_CONTENT_DECAY_RADAR", eur: 12, path: "/seo-content-decay-radar" },
  { key: "agencyPortfolioPriorities", env: "STRIPE_PRICE_ID_AGENCY_PORTFOLIO_PRIORITIES", eur: 19, path: "/agency-portfolio-priorities" },
  { key: "gbpPerformanceLeads", env: "STRIPE_PRICE_ID_GBP_PERFORMANCE_LEADS", eur: 15, path: "/gbp-performance" },
  { key: "localLandingOpportunities", env: "STRIPE_PRICE_ID_LOCAL_LANDING_OPPORTUNITIES", eur: 15, path: "/local-landing-opportunities" },
  { key: "localPresenceOptimizer", env: "STRIPE_PRICE_ID_LOCAL_PRESENCE_OPTIMIZER", eur: 9, path: "/local-presence" },
] as const;

const ORG = randomUUID();
const ORG_NO_ADDON = randomUUID();
let dbOk = false;

beforeAll(async () => {
  for (const g of GATED) vi.stubEnv(g.env, `price_fixture_${g.key}`);
  vi.resetModules();
  const { pool } = await import("@workspace/db");
  try { await pool.query("SELECT 1"); dbOk = true; } catch { dbOk = false; }
  if (!dbOk) return;
  const { initDataTables } = await import("../services/init-data-tables.js");
  await initDataTables();
  for (const id of [ORG, ORG_NO_ADDON]) {
    await pool.query(`INSERT INTO organizations (id, name, slug, plan) VALUES ($1,'cert-bg','cert-bg-${id.slice(0, 8)}','pro')`, [id]);
  }
}, 120_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  if (!dbOk) return;
  const { pool } = await import("@workspace/db");
  await pool.query(`DELETE FROM org_addons WHERE org_id = ANY($1::uuid[])`, [[ORG, ORG_NO_ADDON]]).catch(() => {});
  await pool.query(`DELETE FROM organizations WHERE id = ANY($1::uuid[])`, [[ORG, ORG_NO_ADDON]]).catch(() => {});
});

describe("5 add-ons garde prix : variable posee -> achat -> activation -> usage", () => {
  it("catalogue : les 5 cles s'ouvrent aux bons prix mensuels, achetables sur Pro", async () => {
    const plans = await import("../lib/plans.js");
    const { createBillingQuote } = await import("../services/billing-quote.js");
    for (const g of GATED) {
      expect(plans.ADDON_DEFINITIONS[g.key]?.priceEur, g.key).toBe(g.eur);
      expect(plans.ADDON_DEFINITIONS[g.key]?.oneTime).toBe(false);
      expect(plans.getAddonPriceId(g.key, "sk_live_x")).toBe(`price_fixture_${g.key}`);
      expect(plans.getAddonForPriceId(`price_fixture_${g.key}`, "sk_live_x")).toBe(g.key);
      expect(plans.getAddonAvailability(g.key)).toBe("available");
      const quote = createBillingQuote({ plan: "pro", addons: { [g.key]: 1 } });
      const line = quote.lines.find((l) => l.key === g.key)!;
      expect(line).toMatchObject({ priceId: `price_fixture_${g.key}`, unitAmountMinor: g.eur * 100, interval: "month", includedInPlan: false });
    }
    // Local Presence Optimizer : reserve Pro/Ultra/Agency (pas d'achat sur Standard).
    expect(plans.isPlanAllowedAddon("standard", "localPresenceOptimizer")).toBe(false);
    expect(() => createBillingQuote({ plan: "standard", addons: { localPresenceOptimizer: 1 } })).toThrow("ADDON_NOT_ALLOWED_FOR_PLAN");
  });

  it("tables de parametres creees au demarrage (initDataTables)", async () => {
    if (!dbOk) return;
    const { pool } = await import("@workspace/db");
    const r = await pool.query(
      `SELECT table_name FROM information_schema.tables WHERE table_name = ANY($1)`,
      [["agency_portfolio_priority_settings", "local_landing_opportunity_settings", "local_presence_settings", "gbp_performance_settings"]],
    );
    expect(r.rows.map((x) => x.table_name).sort()).toEqual([
      "agency_portfolio_priority_settings", "gbp_performance_settings",
      "local_landing_opportunity_settings", "local_presence_settings",
    ]);
  });

  it("sans activation : 402 ADDON_REQUIRED ; apres activation : 200 avec etat explicite (aucune donnee inventee)", async () => {
    if (!dbOk) return;
    const { pool } = await import("@workspace/db");
    const { activateAddon } = await import("../services/addons-service.js");
    const routers = (await Promise.all([
      import("../routes/seo-content-decay-radar.js"),
      import("../routes/agency-portfolio-priorities.js"),
      import("../routes/gbp-performance.js"),
      import("../routes/local-landing-opportunities.js"),
      import("../routes/local-presence-optimizer.js"),
    ])).map((m) => m.default);
    const appFor = (orgId: string) => {
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        Object.assign(req, { orgId, orgContext: { orgId, role: "owner" }, orgDb: (sql: string, v?: unknown[]) => pool.query(sql, v) });
        next();
      });
      for (const r of routers) app.use(r);
      return app;
    };
    for (const g of GATED) {
      const denied = await request(appFor(ORG_NO_ADDON)).get(g.path);
      expect(denied.status, `${g.key} sans add-on`).toBe(402);
      expect(denied.body.code).toBe("ADDON_REQUIRED");
      expect(await activateAddon(g.key, ORG, 1)).toBe(true);
      const ok = await request(appFor(ORG)).get(g.path);
      expect(ok.status, `${g.key} actif : ${JSON.stringify(ok.body).slice(0, 200)}`).toBe(200);
      expect(ok.body.ok === true || Array.isArray(ok.body.opportunities) || ok.body.state !== undefined || ok.body.status !== undefined).toBe(true);
      // Aucune organisation tierce n'herite du droit.
      expect((await request(appFor(ORG_NO_ADDON)).get(g.path)).status).toBe(402);
    }
    // Etats explicites sans fournisseur Google connecte.
    const lld = (await request(appFor(ORG)).get("/local-landing-opportunities")).body;
    expect(lld).toMatchObject({ gscConnected: false, state: "gsc_not_connected", count: 0, opportunities: [] });
    const lp = (await request(appFor(ORG)).get("/local-presence")).body;
    expect(lp).toMatchObject({ connected: false, profile: null, analysis: null });
    const gbp = (await request(appFor(ORG)).get("/gbp-performance")).body;
    expect(gbp).toMatchObject({ configured: false, locations: [] });
    const apc = (await request(appFor(ORG)).get("/agency-portfolio-priorities")).body;
    expect(apc.priorities).toEqual([]);
  }, 60_000);
});
