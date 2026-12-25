/**
 * /api/admin/test-session : DESACTIVEE DEFINITIVEMENT en production (decision du proprietaire).
 *  - production, Render / hebergement, Stripe LIVE : 404 meme avec ADMIN_TEST_SESSION_ENABLED=true et ADMIN_KEY valide ;
 *  - environnement isole (test / local, sans hebergement ni cle LIVE) : ouverte seulement avec la variable explicite
 *    ET ADMIN_KEY valide ; sinon 404 / 401.
 */
import { vi, describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";

vi.mock("@workspace/db", async (importOriginal) => importOriginal<typeof import("@workspace/db")>());

import request from "supertest";
import { randomUUID } from "node:crypto";
import type { Express } from "express";
import { pool } from "@workspace/db";
import { adminTestSessionAllowed, isHostedRuntime, isStripeLiveMode } from "../lib/security-config.js";

const KEYS = ["NODE_ENV", "RENDER", "RENDER_SERVICE_NAME", "RENDER_EXTERNAL_URL", "ADMIN_TEST_SESSION_ENABLED", "STRIPE_TEST_MODE", "STRIPE_SECRET_KEY", "STRIPE_LIVE_API_KEY"] as const;
const saved: Record<string, string | undefined> = {};
for (const k of KEYS) saved[k] = process.env[k];
const ADMIN_KEY = process.env["ADMIN_KEY"] ?? "ci-admin-key-pour-verification-automatique-32car";
const org = randomUUID();

function setEnv(o: Partial<Record<(typeof KEYS)[number], string>>) {
  for (const k of KEYS) { if (k in o) process.env[k] = o[k]; else delete process.env[k]; }
}
afterEach(() => { for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

describe("adminTestSessionAllowed (fonction pure)", () => {
  it("production : jamais, meme avec la variable", () => {
    expect(adminTestSessionAllowed({ NODE_ENV: "production", ADMIN_TEST_SESSION_ENABLED: "true" })).toBe(false);
    expect(adminTestSessionAllowed({ NODE_ENV: "production" })).toBe(false);
  });
  it("Render / hebergement : jamais, meme hors production et avec la variable", () => {
    for (const marker of ["RENDER", "RENDER_SERVICE_NAME", "RENDER_EXTERNAL_URL", "FLY_APP_NAME", "VERCEL", "K_SERVICE", "DYNO", "REPLIT_DEPLOYMENT"]) {
      expect(adminTestSessionAllowed({ NODE_ENV: "development", [marker]: "x", ADMIN_TEST_SESSION_ENABLED: "true" }), marker).toBe(false);
      expect(isHostedRuntime({ [marker]: "x" }), marker).toBe(true);
    }
  });
  it("Stripe LIVE : jamais (cle live, ou mode TEST non declare avec une cle de production)", () => {
    expect(adminTestSessionAllowed({ NODE_ENV: "test", STRIPE_SECRET_KEY: "sk_live_abc", ADMIN_TEST_SESSION_ENABLED: "true" })).toBe(false);
    expect(adminTestSessionAllowed({ NODE_ENV: "test", STRIPE_LIVE_API_KEY: "rk_live_abc", STRIPE_TEST_MODE: "true", ADMIN_TEST_SESSION_ENABLED: "true" })).toBe(false);
    expect(adminTestSessionAllowed({ NODE_ENV: "test", STRIPE_PUBLISHABLE_KEY: "pk_live_abc", ADMIN_TEST_SESSION_ENABLED: "true" })).toBe(false);
    expect(adminTestSessionAllowed({ NODE_ENV: "test", STRIPE_SECRET_KEY: "sk_test_abc", ADMIN_TEST_SESSION_ENABLED: "true" })).toBe(false); // mode TEST non declare : echec ferme
    expect(isStripeLiveMode({ STRIPE_SECRET_KEY: "sk_live_x" })).toBe(true);
  });
  it("environnement isole : OK uniquement avec la variable explicite", () => {
    expect(adminTestSessionAllowed({ NODE_ENV: "test", STRIPE_TEST_MODE: "true", ADMIN_TEST_SESSION_ENABLED: "true" })).toBe(true);
    expect(adminTestSessionAllowed({ NODE_ENV: "development", STRIPE_SECRET_KEY: "sk_test_abc", STRIPE_TEST_MODE: "true", ADMIN_TEST_SESSION_ENABLED: "true" })).toBe(true);
    expect(adminTestSessionAllowed({ NODE_ENV: "test", STRIPE_TEST_MODE: "true" })).toBe(false);
    expect(adminTestSessionAllowed({ NODE_ENV: "test", STRIPE_TEST_MODE: "true", ADMIN_TEST_SESSION_ENABLED: "1" })).toBe(false);
  });
});

describe("POST /api/admin/test-session (application reelle)", () => {
  let app: Express;
  beforeAll(async () => {
    process.env["API_SECRET_KEY"] = `test-service-${randomUUID()}`;
    ({ default: app } = await import("../app.js"));
  });
  afterAll(async () => {
    await pool.query(`DELETE FROM user_sessions WHERE org_id = $1`, [org]).catch(() => undefined);
    await pool.query(`DELETE FROM organizations WHERE id::text = $1`, [org]).catch(() => undefined);
  });
  const call = () => request(app).post("/api/admin/test-session").set("x-admin-key", ADMIN_KEY).send({ orgId: org, ttlMinutes: 5 });

  it("production + variable activee + ADMIN_KEY valide : toujours 404", async () => {
    setEnv({ NODE_ENV: "production", ADMIN_TEST_SESSION_ENABLED: "true", STRIPE_TEST_MODE: "true" });
    const r = await call();
    expect(r.status).toBe(404);
    expect(JSON.stringify(r.body)).not.toContain("fp_prodtest_");
  });
  it("Render (hors production) + variable activee : toujours 404", async () => {
    setEnv({ NODE_ENV: "test", RENDER: "true", ADMIN_TEST_SESSION_ENABLED: "true", STRIPE_TEST_MODE: "true" });
    expect((await call()).status).toBe(404);
  });
  it("Stripe en mode LIVE + variable activee : 404", async () => {
    setEnv({ NODE_ENV: "test", ADMIN_TEST_SESSION_ENABLED: "true", STRIPE_SECRET_KEY: "sk_live_000000", STRIPE_TEST_MODE: "false" });
    expect((await call()).status).toBe(404);
  });
  it("environnement isole sans la variable : 404 (variable explicite exigee)", async () => {
    setEnv({ NODE_ENV: "test", STRIPE_TEST_MODE: "true" });
    expect((await call()).status).toBe(404);
  });
  it("environnement isole + variable : ADMIN_KEY absente => 401/403, valide => session emise", async () => {
    setEnv({ NODE_ENV: "test", ADMIN_TEST_SESSION_ENABLED: "true", STRIPE_TEST_MODE: "true" });
    const sans = await request(app).post("/api/admin/test-session").send({ orgId: org });
    expect([401, 403]).toContain(sans.status);
    const ok = await call();
    expect(ok.status).toBe(200);
    expect(ok.body.ok).toBe(true);
    expect(String(ok.body.token)).toMatch(/^fp_prodtest_/);
  });
});
