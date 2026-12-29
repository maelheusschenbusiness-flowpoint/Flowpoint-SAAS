/**
 * routes/connectors.ts — isolation inter-organisations (base REELLE).
 * Avant correctif : GET listait les connecteurs de TOUTES les organisations et
 * connect/disconnect/sync ciblaient `WHERE provider = $1` sans `org_id`.
 */
import { vi, describe, it, expect, beforeAll, afterAll } from "vitest";
import express from "express";
import request from "supertest";

vi.mock("@workspace/db", async (importOriginal) => importOriginal<typeof import("@workspace/db")>());
vi.mock("../lib/logger.js", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn(), fatal: vi.fn() },
}));
vi.mock("../services/store.js", () => ({
  store: { broadcast: vi.fn(), logActivity: vi.fn().mockResolvedValue(undefined), me: { plan: "standard" } },
}));

import { pool } from "@workspace/db";
import connectorsRouter from "./connectors.js";

const A = "conn-iso-org-a";
const B = "conn-iso-org-b";
const app = (org: string) => {
  const a = express(); a.use(express.json());
  a.use((req, _res, next) => { (req as any).orgId = org; (req as any).orgContext = { orgId: org, role: "admin" }; next(); });
  a.use(connectorsRouter); return a;
};
const row = (org: string) => pool.query(`SELECT connected, status, access_token FROM connectors WHERE org_id=$1 AND provider='slack'`, [org]);

beforeAll(async () => { await pool.query(`DELETE FROM connectors WHERE org_id = ANY($1)`, [[A, B]]); });
afterAll(async () => { await pool.query(`DELETE FROM connectors WHERE org_id = ANY($1)`, [[A, B]]); });

describe("connectors : isolation par organisation", () => {
  it("connect par A et par B cree DEUX lignes distinctes", async () => {
    await request(app(A)).post("/connectors/slack/connect").send({ accessToken: "tok-A" });
    await request(app(B)).post("/connectors/slack/connect").send({ accessToken: "tok-B" });
    expect((await row(A)).rows).toHaveLength(1);
    expect((await row(B)).rows).toHaveLength(1);
    expect((await row(A)).rows[0].access_token).toBe("tok-A");
    expect((await row(B)).rows[0].access_token).toBe("tok-B");
  });
  it("A se deconnecte : la ligne de B est INTACTE", async () => {
    await request(app(A)).post("/connectors/slack/disconnect").expect(200);
    expect((await row(A)).rows[0].connected).toBe(false);
    const b = (await row(B)).rows[0];
    expect(b.connected).toBe(true);
    expect(b.access_token).toBe("tok-B");
  });
  it("sync par A ne touche pas B ; GET ne montre pas les lignes de l'autre organisation", async () => {
    const before = (await pool.query(`SELECT last_sync FROM connectors WHERE org_id=$1 AND provider='slack'`, [B])).rows[0].last_sync;
    await request(app(A)).post("/connectors/slack/sync");
    const after = (await pool.query(`SELECT last_sync FROM connectors WHERE org_id=$1 AND provider='slack'`, [B])).rows[0].last_sync;
    expect(after).toBe(before);
    const list = await request(app(A)).get("/connectors").expect(200);
    const slack = list.body.filter((c: any) => c.provider === "slack");
    expect(slack).toHaveLength(1);
    expect(slack[0].orgId).toBe(A);
    expect(JSON.stringify(list.body)).not.toContain(B);
  });
});
