/**
 * Test sur un vrai PostgreSQL (schema jetable) : la requete GSC (fenetres 30j / 30j precedents) et le merge des
 * reglages enregistres (seuils conserves quand seules les ponderations sont reecrites). Isolation par org_id.
 * Utilise PORTFOLIO_PRIORITIES_DATABASE_URL, a defaut DATABASE_URL (schema jetable) ; ignore sans base.
 */
import express from "express";
import request from "supertest";
import pg from "pg";
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("../middlewares/planGate.js", () => ({ requireAddon: () => (_q: unknown, _s: unknown, n: () => void) => n() }));
vi.mock("../middlewares/requireRole.js", () => ({ canWrite: (_q: unknown, _s: unknown, n: () => void) => n() }));
import router from "./agency-portfolio-priorities.js";

const URL = process.env["PORTFOLIO_PRIORITIES_DATABASE_URL"] ?? process.env["DATABASE_URL"];
const day = (offset: number) => new Date(Date.now() - offset * 86_400_000).toISOString().slice(0, 10);

describe.skipIf(!URL)("agency-portfolio-priorities sur PostgreSQL réel", () => {
  const schema = `apf_${randomBytes(4).toString("hex")}`;
  const client = new pg.Client({ connectionString: URL });
  const appFor = (orgId: string) => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      Object.assign(req, { orgId, orgDb: (sql: string, values?: unknown[]) => client.query(sql, values as unknown[]) });
      next();
    });
    app.use(router);
    return app;
  };

  beforeAll(async () => {
    await client.connect();
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET search_path TO ${schema}`);
    await client.query(`CREATE TABLE audits (id TEXT PRIMARY KEY, org_id TEXT, url TEXT, score INT, status TEXT, issues INT, created_at TIMESTAMP)`);
    await client.query(`CREATE TABLE gsc_page_data (id TEXT PRIMARY KEY, org_id TEXT, page TEXT, date TEXT, impressions INT, clicks INT)`);
    await client.query(`CREATE TABLE agency_portfolio_priority_settings (org_id TEXT PRIMARY KEY, settings JSONB NOT NULL, updated_at TIMESTAMPTZ)`);
    await client.query(`INSERT INTO audits VALUES
      ('a1','org-a','https://one.test',80,'ok',1,NOW() - INTERVAL '2 days'),
      ('a2','org-a','https://one.test',82,'ok',0,NOW() - INTERVAL '20 days'),
      ('a3','org-a','https://two.test',35,'ok',30,NOW() - INTERVAL '3 days'),
      ('b1','org-b','https://other.test',90,'ok',0,NOW() - INTERVAL '1 days')`);
    await client.query(`INSERT INTO gsc_page_data VALUES
      ('g1','org-a','https://one.test/p','${day(5)}',1000,300),
      ('g2','org-a','https://one.test/p','${day(40)}',2000,1000),
      ('g3','org-b','https://one.test/p','${day(5)}',1,1)`);
  });
  afterAll(async () => {
    await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    await client.end();
  });

  it("classe d'après les données mesurées, par organisation", async () => {
    const a = (await request(appFor("org-a")).get("/agency-portfolio-priorities").expect(200)).body;
    expect(a.priorities.map((p: { domain: string; priority: string }) => [p.domain, p.priority])).toEqual([["two.test", "urgent"], ["one.test", "urgent"]]);
    const one = a.priorities.find((p: { domain: string }) => p.domain === "one.test");
    expect(one).toMatchObject({ monthlyOrganicClicks: 300, previousMonthlyOrganicClicks: 1000, clicksChangePct: -70, issueCount: 1 });
    const b = (await request(appFor("org-b")).get("/agency-portfolio-priorities").expect(200)).body;
    expect(b.priorities.map((p: { domain: string }) => p.domain).sort()).toEqual(["one.test", "other.test"]);
    expect(b.priorities.find((p: { domain: string }) => p.domain === "one.test").monthlyOrganicClicks).toBe(1);
  });

  it("conserve les seuils enregistrés quand on réécrit seulement les pondérations", async () => {
    await request(appFor("org-a")).put("/agency-portfolio-priorities/settings").send({ priorityWeights: { "one.test": 5 }, thresholds: { urgentScore: 50, watchScore: 70 } }).expect(200);
    await request(appFor("org-a")).put("/agency-portfolio-priorities/settings").send({ priorityWeights: { "one.test": 2 } }).expect(200);
    const body = (await request(appFor("org-a")).get("/agency-portfolio-priorities").expect(200)).body;
    expect(body.settings).toEqual({ priorityWeights: { "one.test": 2 }, thresholds: { urgentScore: 50, watchScore: 70 } });
    expect(body.thresholds.urgentScore).toBe(50);
  });
});
