import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  poolQuery: vi.fn(),
  getPerformance: vi.fn(),
  getValidToken: vi.fn(),
  addonAllowed: true,
  addonAllowedByKey: {} as Record<string, boolean>,
  addonGateCalls: [] as string[],
}));

vi.mock("@workspace/db", () => ({ pool: { query: mocks.poolQuery } }));
vi.mock("../middlewares/requireRole.js", () => ({
  canWrite: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../middlewares/planGate.js", () => ({
  requireAddon: (addonKey: string) => (_req: unknown, res: any, next: () => void) => {
    mocks.addonGateCalls.push(addonKey);
    const allowed = mocks.addonAllowedByKey[addonKey] ?? mocks.addonAllowed;
    if (!allowed) {
      res.status(402).json({ error: "addon_gate_blocked", addonKey });
      return;
    }
    next();
  },
}));
vi.mock("../services/google-service.js", () => ({
  getValidToken: mocks.getValidToken,
}));
vi.mock("../services/gbp-performance-api.js", () => ({
  getGbpPerformanceSeries: mocks.getPerformance,
}));
vi.mock("../services/ga4-service.js", () => ({
  getGA4ConversionPages: vi.fn().mockResolvedValue({ rows: [] }),
  getGA4ConnectionStatus: vi.fn().mockResolvedValue({ connected: true, discovering: false }),
}));

import gbpPerformanceRouter from "./gbp-performance.js";
import conversionOpportunityEngineRouter from "./conversion-opportunity-engine.js";

function makeApp(orgId: string | null = "org-a") {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (orgId) Object.assign(req, {
      orgContext: { orgId },
      orgDb: (...args: unknown[]) => (mocks.query as (...a: unknown[]) => unknown)(...args),
    });
    next();
  });
  app.use("/api", gbpPerformanceRouter);
  app.use("/api", conversionOpportunityEngineRouter);
  return app;
}

describe("GBP Performance & Leads API", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.query.mockReset();
    mocks.query.mockResolvedValue({ rows: [] });
    mocks.addonAllowed = true;
    mocks.addonAllowedByKey = {};
    mocks.addonGateCalls = [];
  });

  it("requires a valid authenticated organization context", async () => {
    const response = await request(makeApp(null)).get("/api/gbp-performance");

    expect(response.status).toBe(401);
    expect(mocks.query).not.toHaveBeenCalled();
  });

  it("scopes reads to the authenticated organization and reports missing Google setup", async () => {
    mocks.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] });

    const response = await request(makeApp()).get("/api/gbp-performance");

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ ok: true, configured: false, locations: [] });
    expect(mocks.query.mock.calls.map(([sql, values]) => [String(sql), values])).toEqual([
      [expect.stringContaining("FROM gbp_performance_settings"), ["org-a"]],
      [expect.stringContaining("FROM google_locations"), ["org-a"]],
    ]);
    expect(mocks.getPerformance).not.toHaveBeenCalled();
    // Isolation : aucune requete ne passe par le pool global (superuser, RLS contournee).
    expect(mocks.poolQuery).not.toHaveBeenCalled();
  });

  it("compares two disjoint, inclusive day windows that end before Google's data lag", async () => {
    mocks.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ id: "loc-a", name: "A", raw_data: { name: "locations/123" } }] });
    mocks.getValidToken.mockResolvedValue("tok");
    mocks.getPerformance.mockResolvedValue([]);

    const response = await request(makeApp()).get("/api/gbp-performance");
    expect(response.status).toBe(200);
    const [cur, prev] = mocks.getPerformance.mock.calls.map(c => c[2] as { startTime: string; endTime: string });
    const day = (iso: string) => Math.floor(Date.parse(iso) / 86_400_000);
    // 30 inclusive days each (default period), previous ends the day before current starts
    expect(day(cur.endTime) - day(cur.startTime) + 1).toBe(30);
    expect(day(prev.endTime) - day(prev.startTime) + 1).toBe(30);
    expect(day(prev.endTime)).toBe(day(cur.startTime) - 1);
    // Current window does not include the last (not yet finalised) days
    expect(day(cur.endTime)).toBe(Math.floor(Date.now() / 86_400_000) - 3);
  });

  it("persists valid settings only after confirming the location belongs to the organization", async () => {
    const settings = {
      locationId: "loc-a",
      periodDays: 30,
      goals: { CALL_CLICKS: 40 },
      alertDropPercent: 25,
    };
    mocks.query
      .mockResolvedValueOnce({ rows: [{ id: "loc-a" }] })
      .mockResolvedValueOnce({ rows: [{ settings, updated_at: "2026-10-23T00:00:00Z" }] });

    const response = await request(makeApp())
      .put("/api/gbp-performance/settings")
      .send(settings);

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ ok: true, settings });
    expect(mocks.query.mock.calls[0]?.[1]).toEqual(["loc-a", "org-a"]);
    expect(mocks.query.mock.calls[1]?.[1]).toEqual(["org-a", JSON.stringify(settings)]);
    expect(mocks.poolQuery).not.toHaveBeenCalled();
  });

  it("rejects a location owned by another organization without saving settings", async () => {
    mocks.query.mockResolvedValueOnce({ rows: [] });

    const response = await request(makeApp())
      .put("/api/gbp-performance/settings")
      .send({
        locationId: "other-org-location",
        periodDays: 30,
        goals: {},
        alertDropPercent: 20,
      });

    expect(response.status).toBe(404);
    expect(mocks.query).toHaveBeenCalledTimes(1);
  });

  it("keeps the route blocked when the add-on entitlement is absent", async () => {
    mocks.addonAllowed = false;

    const response = await request(makeApp()).get("/api/gbp-performance");

    expect(response.status).toBe(402);
    expect(mocks.query).not.toHaveBeenCalled();
  });

  it("does not apply the GBP entitlement gate to the following Conversion route", async () => {
    mocks.addonAllowedByKey = {
      gbpPerformanceLeads: false,
      conversionOpportunityEngine: true,
    };

    const response = await request(makeApp()).get("/api/conversion-opportunity-engine");

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ ok: true, source: "ga4", opportunities: [] });
    expect(mocks.addonGateCalls).toEqual(["conversionOpportunityEngine"]);
  });
});
