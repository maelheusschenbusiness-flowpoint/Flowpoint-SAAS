/**
 * Avant « enforce » : (1) les GET a effet de bord ou a cout ne passent pas en lecture seule ; (2) la liste des
 * prefixes exemptes est FIGEE (toute extension doit etre relue : un prefixe exempte ouvre aussi les ecritures de ses
 * sous-chemins de regularisation).
 */
import { vi, describe, it, expect, beforeAll, afterAll } from "vitest";

process.env["PAID_ACCESS_MODE"] = "enforce";
process.env["PAID_ACCESS_CACHE_TTL_MS"] = "0";
// `enforce` hors tests exige une ancre persistee (PAST_DUE_RULE_ACTIVATED_AT) : voir paid-access-mode.test.ts.

vi.mock("@workspace/db", async (importOriginal) => importOriginal<typeof import("@workspace/db")>());

import request from "supertest";
import { randomUUID } from "node:crypto";
import type { Express } from "express";
import { pool } from "@workspace/db";
import {
  isSideEffectGetPath, isSafeMethod, isPaidAccessExemptPath, PAID_ACCESS_EXEMPT_PREFIXES, PAID_ACCESS_READ_ONLY_GET_BLOCKED,
} from "./requirePaidAccess.js";

describe("GET a effet de bord ou a cout : traites comme des ecritures en lecture seule", () => {
  it("isSideEffectGetPath : GET/HEAD sur les chemins listes (segment), pas sur leurs voisins", () => {
    for (const p of ["/overview/insights", "/behavioral/snippet", "/seo/maps", "/local-seo/citations", "/competitors/suggestions", "/pagespeed/mobile", "/pagespeed/history"]) {
      expect(isSideEffectGetPath("GET", p), p).toBe(true);
      expect(isSideEffectGetPath("HEAD", p), p).toBe(true);
      expect(isSafeMethod("GET", p), p).toBe(false);
    }
    for (const p of ["/overview", "/overview/insights-extra", "/competitors", "/seo/status", "/local-seo/status", "/audits"]) {
      expect(isSideEffectGetPath("GET", p), p).toBe(false);
      expect(isSafeMethod("GET", p), p).toBe(true);
    }
    expect(isSafeMethod("GET")).toBe(true); // sans chemin : comportement historique
    expect(isSafeMethod("POST", "/overview")).toBe(false);
  });

  it("aucun GET a cout n'est exempte du blocage (sinon la liste serait sans effet)", () => {
    for (const p of PAID_ACCESS_READ_ONLY_GET_BLOCKED) expect(isPaidAccessExemptPath(p), p).toBe(false);
  });
});

describe("prefixes exemptes : liste figee", () => {
  it("toute modification de EXEMPT_PREFIXES doit etre relue et mise a jour ici", () => {
    expect([...PAID_ACCESS_EXEMPT_PREFIXES].sort()).toEqual([
      "/addons", "/admin", "/ai-credits", "/auth", "/billing", "/crm/oauth", "/crm/webhook", "/diagnostics", "/health", "/healthz",
      "/me", "/onboarding", "/org", "/organizations", "/permissions", "/plans", "/preferences", "/public", "/qa", "/roles",
      "/security", "/sessions", "/settings", "/sso", "/status", "/stripe", "/team/invitations", "/version", "/webhooks",
    ].sort());
  });
  it("les prefixes a risque ne sont PAS exemptes (donnees metier, IA, rapports, integrations)", () => {
    for (const p of ["/ai", "/audits", "/monitors", "/reports", "/keywords", "/competitors", "/crm", "/team", "/overview", "/integrations", "/google", "/gsc"]) {
      expect(isPaidAccessExemptPath(p), p).toBe(false);
    }
  });
  it("comparaison par segment : « /me » n'ouvre pas « /members » ni « /meeting »", () => {
    expect(isPaidAccessExemptPath("/me")).toBe(true);
    expect(isPaidAccessExemptPath("/me/settings")).toBe(true);
    expect(isPaidAccessExemptPath("/members")).toBe(false);
    expect(isPaidAccessExemptPath("/meeting")).toBe(false);
  });
});

describe("application reelle : organisation en lecture seule (past_due hors grace)", () => {
  let app: Express;
  const created: string[] = [];
  const make = async (status: string, pastDueDays: number | null) => {
    const { createSession } = await import("../services/sessions.js");
    const id = randomUUID(); created.push(id);
    await pool.query(
      `INSERT INTO organizations (id,name,plan,subscription_status,owner_email,stripe_customer_id,stripe_subscription_id,current_period_end,past_due_since,trial_consumed_at)
       VALUES ($1,'GET effets de bord','pro',$2,$3,$4,$5,NOW()+INTERVAL '5 days',$6,NOW()-INTERVAL '60 days')`,
      [id, status, `se-${id.slice(0, 8)}@test.invalid`, `cus_se_${id.slice(0, 8)}`, `sub_se_${id.slice(0, 8)}`,
        pastDueDays === null ? null : new Date(Date.now() - pastDueDays * 86_400_000).toISOString()]);
    const token = await createSession({ userId: randomUUID(), userUuid: randomUUID(), orgId: id, email: `o-${id.slice(0, 8)}@test.invalid`, role: "owner" });
    return { Authorization: `Bearer ${token}` };
  };
  beforeAll(async () => {
    process.env["API_SECRET_KEY"] = `test-service-${randomUUID()}`;
    ({ default: app } = await import("../app.js"));
  });
  afterAll(async () => {
    await pool.query(`DELETE FROM user_sessions WHERE org_id::text = ANY($1)`, [created]).catch(() => undefined);
    await pool.query(`DELETE FROM organizations WHERE id::text = ANY($1)`, [created]).catch(() => undefined);
  });

  it("lecture seule : un GET ordinaire passe, les GET a effet de bord / cout sont refuses 402 SUBSCRIPTION_READ_ONLY", async () => {
    const h = await make("past_due", 10);
    const lecture = await request(app).get("/api/overview").set(h);
    expect(lecture.status === 402 && lecture.body?.code === "SUBSCRIPTION_READ_ONLY").toBe(false);
    for (const p of ["/api/overview/insights", "/api/behavioral/snippet", "/api/local-seo/citations", "/api/pagespeed/mobile", "/api/seo/maps"]) {
      const r = await request(app).get(p).set(h);
      expect(r.status, p).toBe(402);
      expect(r.body.code, p).toBe("SUBSCRIPTION_READ_ONLY");
    }
  });
  it("compte actif : ces GET ne sont pas bloques par l'acces payant", async () => {
    const h = await make("active", null);
    for (const p of ["/api/overview/insights", "/api/local-seo/citations", "/api/pagespeed/mobile"]) {
      const r = await request(app).get(p).set(h);
      expect(r.body?.code === "SUBSCRIPTION_READ_ONLY" || r.body?.code === "SUBSCRIPTION_REQUIRED", p).toBe(false);
    }
  });
});
