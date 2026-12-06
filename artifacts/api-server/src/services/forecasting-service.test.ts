import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Mock pool (overrides the fake global pool of vitest.setup.ts)
const mockQuery = vi.fn();
const mockRelease = vi.fn();
const mockConnect = vi.fn(async () => ({ query: mockQuery, release: mockRelease }));

vi.mock("@workspace/db", () => ({
  pool: { connect: () => mockConnect() },
}));

const mockGa4History = vi.fn();
vi.mock("./ga4-service.js", () => ({ getGA4ForecastHistory: (...a: unknown[]) => mockGa4History(...a) }));

import { projectGA4DailyMetric, generateForecasts, getForecastData, forecastRowId } from "./forecasting-service.js";

/**
 * getForecastData — stored forecast summary (PR #496, re-applied on Flowpoint).
 * Frozen clock, mocked pool (no DB, no network).
 *   - growth goes from days 1-30 to days 31-60 (both in the future);
 *   - a row dated in the past is never counted as a first forecast day.
 */
describe("getForecastData — stored forecasts", () => {
  const NOW = new Date("2026-06-15T12:00:00.000Z");
  const ORG = "org-1";
  const SITE = "https://example.com/";

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    mockQuery.mockReset();
    mockGa4History.mockReset();
    mockGa4History.mockResolvedValue(null);
    mockRelease.mockReset();
    mockConnect.mockClear();
  });
  afterEach(() => { vi.useRealTimers(); });

  function utcDay(offset: number): string {
    const date = new Date(NOW);
    date.setUTCDate(date.getUTCDate() + offset);
    return date.toISOString().slice(0, 10);
  }

  function storedRow(offset: number, traffic: number, confidence = 70): Record<string, unknown> {
    return {
      forecast_date: utcDay(offset),
      predicted_traffic: traffic,
      predicted_conversions: 1,
      predicted_revenue: 10,
      confidence,
      scenario: "realistic",
      source: "gsc",
    };
  }

  function series(days: number, trafficForDay: (day: number) => number, confidence = 70) {
    return Array.from({ length: days }, (_, i) => storedRow(1 + i, trafficForDay(i + 1), confidence));
  }

  const EMPTY_ANSWER = {
    siteUrl: SITE,
    forecasts: [],
    available: false,
    conversionsAvailable: false,
    revenueAvailable: false,
    source: "none",
    reason: "Données historiques insuffisantes pour générer une prévision.",
    summary: {
      expectedTrafficIn30d: 0,
      expectedTrafficIn90d: 0,
      expectedConversionsIn30d: null,
      expectedRevenueIn90d: null,
      confidenceScore: 0,
      growthScenarios: { pessimistic: 0, realistic: 0, optimistic: 0 },
    },
    generatedAt: NOW.toISOString(),
  };

  it("floors the stored read at the current UTC day, scoped by org and site", async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await getForecastData({ orgId: ORG, siteUrl: SITE });
    const [sql, params] = mockQuery.mock.calls[0] as [string, unknown[]];
    expect(sql).toMatch(/forecast_date >= \(NOW\(\) AT TIME ZONE 'UTC'\)::date/);
    expect(sql).toMatch(/FROM seo_forecasts/);
    expect(params).toEqual([ORG, SITE]);
    expect(mockRelease).toHaveBeenCalledTimes(1);
  });

  it("reports a positive growth for a rising forecast", async () => {
    mockQuery.mockResolvedValueOnce({ rows: series(60, d => (d <= 30 ? 100 : 200)) });
    const data = await getForecastData({ orgId: ORG, siteUrl: SITE });
    expect(data.summary.growthScenarios).toEqual({ pessimistic: 60, realistic: 100, optimistic: 140 });
    expect(data.summary.expectedTrafficIn30d).toBe(3000);
  });

  it("reports a negative growth for a declining forecast", async () => {
    mockQuery.mockResolvedValueOnce({ rows: series(60, d => (d <= 30 ? 200 : 100)) });
    const data = await getForecastData({ orgId: ORG, siteUrl: SITE });
    expect(data.summary.growthScenarios).toEqual({ pessimistic: -30, realistic: -50, optimistic: -70 });
  });

  it("reports no growth for a flat forecast", async () => {
    mockQuery.mockResolvedValueOnce({ rows: series(60, () => 100) });
    const data = await getForecastData({ orgId: ORG, siteUrl: SITE });
    expect(data.summary.growthScenarios).toEqual({ pessimistic: 0, realistic: 0, optimistic: 0 });
  });

  it("reports no growth below sixty days instead of NaN", async () => {
    mockQuery.mockResolvedValueOnce({ rows: series(30, () => 100) });
    const data = await getForecastData({ orgId: ORG, siteUrl: SITE });
    expect(data.available).toBe(true);
    for (const v of Object.values(data.summary.growthScenarios)) {
      expect(v).toBe(0);
      expect(Number.isFinite(v)).toBe(true);
    }
  });

  it("reports no growth when the first thirty days carry no traffic", async () => {
    mockQuery.mockResolvedValueOnce({ rows: series(60, d => (d <= 30 ? 0 : 100)) });
    const data = await getForecastData({ orgId: ORG, siteUrl: SITE });
    for (const v of Object.values(data.summary.growthScenarios)) {
      expect(v).toBe(0);
      expect(Number.isFinite(v)).toBe(true);
    }
  });

  it("never presents GSC-sourced conversions/revenue as measured zeros: null + availability flags false", async () => {
    // rows deliberately carry non-null stored values (1 / 10): they must not be trusted without GA4
    mockQuery.mockResolvedValueOnce({ rows: series(60, () => 100) });
    const data = await getForecastData({ orgId: ORG, siteUrl: SITE });
    expect(data.available).toBe(true);
    expect(data.conversionsAvailable).toBe(false);
    expect(data.revenueAvailable).toBe(false);
    expect(data.summary.expectedConversionsIn30d).toBeNull();
    expect(data.summary.expectedRevenueIn90d).toBeNull();
    expect(data.forecasts.every(p => p.predictedConversions === null && p.predictedRevenue === null)).toBe(true);
    // traffic stays a real number
    expect(data.summary.expectedTrafficIn30d).toBe(3000);
    const wire = JSON.parse(JSON.stringify(data));
    expect(wire.summary.expectedConversionsIn30d).toBeNull();
    expect(wire.forecasts[0].predictedRevenue).toBeNull();
  });

  it("the empty state never reports conversions/revenue as 0", async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    const data = await getForecastData({ orgId: ORG, siteUrl: SITE });
    expect(data.conversionsAvailable).toBe(false);
    expect(data.revenueAvailable).toBe(false);
    expect(data.summary.expectedConversionsIn30d).toBeNull();
    expect(data.summary.expectedRevenueIn90d).toBeNull();
  });

  it("ignores rows left over from an earlier generation", async () => {
    const stale = Array.from({ length: 5 }, (_, i) => storedRow(i - 5, 9999, 10));
    mockQuery.mockResolvedValueOnce({ rows: [...stale, ...series(85, () => 100, 80)] });
    const data = await getForecastData({ orgId: ORG, siteUrl: SITE });
    expect(data.summary.expectedTrafficIn30d).toBe(3000);
    expect(data.summary.expectedTrafficIn90d).toBe(8500);
    expect(data.summary.confidenceScore).toBe(80);
    expect(data.forecasts).toHaveLength(85);
    expect(data.forecasts.every(p => p.date >= utcDay(0))).toBe(true);
  });

  it("keeps a row dated today in UTC", async () => {
    mockQuery.mockResolvedValueOnce({ rows: [storedRow(0, 120)] });
    const data = await getForecastData({ orgId: ORG, siteUrl: SITE });
    expect(data.available).toBe(true);
    expect(data.forecasts).toHaveLength(1);
    expect(data.summary.expectedTrafficIn30d).toBe(120);
  });

  it("answers like the empty state for a purely stale forecast", async () => {
    mockQuery.mockResolvedValueOnce({ rows: [storedRow(-3, 9999), storedRow(-2, 9999), storedRow(-1, 9999)] });
    const data = await getForecastData({ orgId: ORG, siteUrl: SITE });
    expect(data).toEqual(EMPTY_ANSWER);
  });

  it("returns the honest empty state when no row exists", async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    const data = await getForecastData({ orgId: ORG, siteUrl: SITE });
    expect(data).toEqual(EMPTY_ANSWER);
    expect(data.available).toBe(false);
    expect(data.forecasts).toEqual([]);
  });

  describe("generateForecasts — ids and transaction", () => {
    const LONG_SITE = "https://sous-domaine-tres-long.exemple-de-site-vraiment-long.com/section/page/";
    const ORG_UUID = "123e4567-e89b-12d3-a456-426614174000";

    it("builds unique fixed-length ids for a long site URL", () => {
      const ids = new Set<string>();
      for (let day = 1; day <= 90; day++) {
        const date = utcDay(day);
        for (const scenario of ["pessimistic", "realistic", "optimistic"]) {
          const id = forecastRowId(ORG_UUID, LONG_SITE, date, scenario);
          expect(id.length).toBeLessThanOrEqual(80);
          ids.add(id);
        }
      }
      expect(ids.size).toBe(270);
    });

    function setupGenerate(failOnInsert?: number) {
      let inserts = 0;
      const ids: string[] = [];
      mockQuery.mockImplementation(async (sql: string, params?: unknown[]) => {
        if (/FROM gsc_sites/.test(sql)) return { rows: [{ site_url: LONG_SITE }] };
        if (/FROM gsc_keyword_data/.test(sql)) {
          return { rows: Array.from({ length: 30 }, (_, i) => ({ date: utcDay(-30 + i), clicks: 10 })) };
        }
        if (/INSERT INTO seo_forecasts/.test(sql)) {
          inserts++;
          if (failOnInsert && inserts === failOnInsert) throw new Error("boom");
          ids.push(String(params?.[0]));
          return { rows: [] };
        }
        return { rows: [] };
      });
      return { ids, calls: () => mockQuery.mock.calls.map(c => String(c[0])) };
    }

    it("writes 270 distinct ids inside one transaction (long URL)", async () => {
      const ctx = setupGenerate();
      await generateForecasts(ORG_UUID, LONG_SITE);
      expect(ctx.ids).toHaveLength(270);
      expect(new Set(ctx.ids).size).toBe(270);
      const calls = ctx.calls();
      const begin = calls.indexOf("BEGIN");
      const commit = calls.indexOf("COMMIT");
      const firstInsert = calls.findIndex(c => /INSERT INTO seo_forecasts/.test(c));
      const lastInsert = calls.map(c => /INSERT INTO seo_forecasts/.test(c)).lastIndexOf(true);
      expect(begin).toBeGreaterThan(-1);
      expect(begin).toBeLessThan(firstInsert);
      expect(lastInsert).toBeLessThan(commit);
      expect(calls).not.toContain("ROLLBACK");
    });

    it("generateForecasts exposes null conversions/revenue (storage keeps 0 in the NOT NULL columns)", async () => {
      setupGenerate();
      const data = await generateForecasts(ORG_UUID, LONG_SITE);
      expect(data.conversionsAvailable).toBe(false);
      expect(data.revenueAvailable).toBe(false);
      expect(data.summary.expectedConversionsIn30d).toBeNull();
      expect(data.summary.expectedRevenueIn90d).toBeNull();
      const inserts = mockQuery.mock.calls.filter(c => /INSERT INTO seo_forecasts/.test(String(c[0])));
      expect(inserts.length).toBe(270);
      expect(String(inserts[0]![0])).toMatch(/\$5,\$8,\$9,/);
      expect(inserts[0]![1]).toEqual(expect.arrayContaining([0, "gsc"])); // 0 stored (NOT NULL DEFAULT 0), source 'gsc' = never read back as a measure
    });

    it("projects conversions/revenue only from >= 14 measured GA4 days and tags the rows gsc+ga4", async () => {
      setupGenerate();
      mockGa4History.mockResolvedValue(Array.from({ length: 30 }, (_, i) => ({
        date: utcDay(-30 + i), sessions: 100, conversions: 4, revenue: 200,
      })));
      await generateForecasts(ORG_UUID, LONG_SITE);
      const inserts = mockQuery.mock.calls.filter(c => /INSERT INTO seo_forecasts/.test(String(c[0])));
      const realistic = inserts.find(c => (c[1] as unknown[])[6] === "realistic")!;
      expect((realistic[1] as unknown[])[7]).toBe(4);
      expect((realistic[1] as unknown[])[8]).toBe(200);
      expect((realistic[1] as unknown[])[9]).toBe("gsc+ga4");
    });

    it("does not project from fewer than 14 GA4 days nor from non measured (null) days", async () => {
      setupGenerate();
      mockGa4History.mockResolvedValue(Array.from({ length: 30 }, (_, i) => ({
        date: utcDay(-30 + i), sessions: 100, conversions: i < 20 ? null : 4, revenue: 200,
      })));
      await generateForecasts(ORG_UUID, LONG_SITE);
      const inserts = mockQuery.mock.calls.filter(c => /INSERT INTO seo_forecasts/.test(String(c[0])));
      expect((inserts[0]![1] as unknown[])[9]).toBe("gsc");
    });

    it("projectGA4DailyMetric answers null (never 0) without a measured history", () => {
      expect(projectGA4DailyMetric([1, 2, 3], 1, 1)).toBeNull();
      expect(projectGA4DailyMetric(Array(14).fill(Number.NaN), 1, 1)).toBeNull();
      expect(projectGA4DailyMetric(Array(14).fill(10), 5, 1.1)).toBe(11);
    });

    it("rolls back everything when one insert fails", async () => {
      const ctx = setupGenerate(100);
      await expect(generateForecasts(ORG_UUID, LONG_SITE)).rejects.toThrow("boom");
      const calls = ctx.calls();
      expect(calls).toContain("ROLLBACK");
      expect(calls).not.toContain("COMMIT");
      expect(mockRelease).toHaveBeenCalledTimes(1);
    });
  });
});

describe("getForecastData — site par defaut", () => {
  beforeEach(() => { mockQuery.mockReset(); mockRelease.mockReset(); mockConnect.mockClear(); });

  it("sans siteUrl, lit les previsions du site Search Console actif (jamais « default »)", async () => {
    const poolQuery = vi.fn(async () => ({ rows: [{ site_url: "https://shop.example.test/" }] }));
    const db = await import("@workspace/db");
    (db.pool as unknown as { query: unknown }).query = poolQuery;
    mockQuery.mockResolvedValue({ rows: [] });
    await getForecastData({ orgId: "org-1" });
    expect(poolQuery).toHaveBeenCalledWith(expect.stringContaining("gsc_sites"), ["org-1"]);
    const selectCall = mockQuery.mock.calls.find((c) => String(c[0]).includes("seo_forecasts"));
    expect(selectCall?.[1]).toEqual(["org-1", "https://shop.example.test/"]);
  });

  it("sans site actif, le repli reste « default » (aucune prevision inventee)", async () => {
    const db = await import("@workspace/db");
    (db.pool as unknown as { query: unknown }).query = vi.fn(async () => ({ rows: [] }));
    mockQuery.mockResolvedValue({ rows: [] });
    const out = await getForecastData({ orgId: "org-1" });
    expect(out.available).toBe(false);
    const selectCall = mockQuery.mock.calls.find((c) => String(c[0]).includes("seo_forecasts"));
    expect(selectCall?.[1]).toEqual(["org-1", "default"]);
  });
});
