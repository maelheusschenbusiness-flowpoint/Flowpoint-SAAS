import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const dbCalls: Array<{ orgId: string; sql: string; values: unknown[] }> = [];
vi.mock("../middlewares/planGate.js", () => ({
  requireAddon: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../middlewares/requireRole.js", () => ({
  canWrite: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
import router from "./agency-portfolio-priorities.js";

function appFor(orgId: string) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    Object.assign(req, {
      orgId,
      orgDb: async (sql: string, values: unknown[] = []) => {
        dbCalls.push({ orgId, sql, values });
        if (sql.includes("agency_portfolio_priority_settings")) return { rows: [] };
        if (sql.includes("gsc_page_data")) return { rows: [{ page: "https://example.com/a", clicks: 245, impressions: 9000, previous_clicks: 250 }] };
        const fresh = new Date(Date.now() - 2 * 86_400_000).toISOString();
        const older = new Date(Date.now() - 30 * 86_400_000).toISOString();
        return { rows: [
          { id: "new", url: "https://example.com", score: 62, issues: 2, created_at: fresh },
          { id: "old", url: "https://example.com", score: 83, issues: 0, created_at: older },
        ] };
      },
    });
    next();
  });
  app.use(router);
  return app;
}

describe("agency-portfolio-priorities routes", () => {
  beforeEach(() => dbCalls.splice(0));

  it("ranks only tenant audits and reports measured GSC clicks", async () => {
    const response = await request(appFor("org-a")).get("/agency-portfolio-priorities").expect(200);
    expect(response.body.source).toBe("audits+gsc_page_data");
    expect(response.body.priorities[0]).toMatchObject({
      domain: "example.com", currentScore: 62, previousScore: 83, monthlyOrganicClicks: 245, priority: "urgent",
    });
    expect(dbCalls).toHaveLength(3);
    expect(dbCalls.every(call => call.values[0] === "org-a" && call.sql.includes("org_id=$1"))).toBe(true);
  });

  it("matches GSC clicks to an audited www host", async () => {
    const app = express();
    app.use((req, _res, next) => {
      Object.assign(req, {
        orgId: "org-w",
        orgDb: async (sql: string) => {
          if (sql.includes("agency_portfolio_priority_settings")) return { rows: [] };
          if (sql.includes("gsc_page_data")) return { rows: [{ page: "https://example.com/a", clicks: 10 }, { page: "https://www.example.com/b", clicks: 5 }] };
          return { rows: [{ id: "a", url: "https://www.example.com", score: 70, issues: 1, created_at: new Date().toISOString() }] };
        },
      });
      next();
    });
    app.use(router);
    const response = await request(app).get("/agency-portfolio-priorities").expect(200);
    expect(response.body.priorities[0]).toMatchObject({ domain: "www.example.com", monthlyOrganicClicks: 15 });
  });

  it("persists validated weights by organization and rejects invalid values", async () => {
    const saved = await request(appFor("org-b"))
      .put("/agency-portfolio-priorities/settings")
      .send({ priorityWeights: { "example.com": 5 } })
      .expect(200);
    expect(saved.body.settings.priorityWeights).toEqual({ "example.com": 5 });
    expect(dbCalls[0]?.values[0]).toBe("org-b");
    expect(dbCalls[0]?.sql).toContain("ON CONFLICT (org_id)");
    dbCalls.splice(0);
    const invalid = await request(appFor("org-c"))
      .put("/agency-portfolio-priorities/settings")
      .send({ priorityWeights: { "example.com": 9 } })
      .expect(400);
    expect(invalid.body.code).toBe("INVALID_AGENCY_PORTFOLIO_SETTINGS");
    expect(dbCalls).toHaveLength(0);
  });

  it("isole deux organisations et garde l'ancien réglage de seuils lors d'une écriture de pondérations", async () => {
    const [a, b] = await Promise.all([
      request(appFor("org-a")).get("/agency-portfolio-priorities").expect(200),
      request(appFor("org-b")).get("/agency-portfolio-priorities").expect(200),
    ]);
    expect(a.body.priorities).toHaveLength(1);
    expect(b.body.priorities).toHaveLength(1);
    expect(dbCalls.filter(c => c.orgId === "org-a").every(c => c.values[0] === "org-a")).toBe(true);
    expect(dbCalls.filter(c => c.orgId === "org-b").every(c => c.values[0] === "org-b")).toBe(true);
    dbCalls.splice(0);
    await request(appFor("org-a")).put("/agency-portfolio-priorities/settings").send({ priorityWeights: { "example.com": 2 } }).expect(200);
    expect(dbCalls[0]?.sql).toContain("settings || $2::jsonb");
  });

  it("un domaine vu seulement dans GSC reste sans niveau inventé quand l'audit est absent et le GSC nul", async () => {
    const app = express();
    app.use((req, _res, next) => {
      Object.assign(req, {
        orgId: "org-g",
        orgDb: async (sql: string) => {
          if (sql.includes("agency_portfolio_priority_settings")) return { rows: [{ settings: { priorityWeights: { "old.test": 4 } } }] };
          if (sql.includes("gsc_page_data")) return { rows: [{ page: "https://gsc-only.test/x", clicks: 12, impressions: 300, previous_clicks: null }] };
          return { rows: [{ id: "o", url: "https://old.test", score: 30, issues: 3, created_at: new Date(Date.now() - 150 * 86_400_000).toISOString() }] };
        },
      });
      next();
    });
    app.use(router);
    const body = (await request(app).get("/agency-portfolio-priorities").expect(200)).body;
    const byDomain = Object.fromEntries(body.priorities.map((p: { domain: string }) => [p.domain, p]));
    expect(byDomain["old.test"]).toMatchObject({ priority: "insufficient", priorityWeight: 4 });
    expect(byDomain["gsc-only.test"]).toMatchObject({ priority: "stable", currentScore: null, monthlyOrganicClicks: 12 });
  });
});
