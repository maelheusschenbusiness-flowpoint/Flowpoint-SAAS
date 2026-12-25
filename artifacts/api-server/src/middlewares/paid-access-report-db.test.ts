/**
 * Modes off / report du controle d'acces payant, sur PostgreSQL reel.
 *
 * Garantie centrale du deploiement progressif : en mode REPORT (defaut) ou OFF, AUCUNE requete cliente n'est
 * refusee, quel que soit l'etat de l'abonnement ; le mode report journalise ce qui serait refuse (tag
 * PAID_ACCESS_WOULD_BLOCK) ; le mode off ne lit meme pas la facturation. Un retour arriere (enforce → report/off)
 * est effectif a la requete suivante, sans redemarrage.
 */
import { vi, describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";

process.env["PAID_ACCESS_CACHE_TTL_MS"] = "0";

vi.mock("@workspace/db", async (importOriginal) => importOriginal<typeof import("@workspace/db")>());
vi.mock("../lib/logger.js", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../services/billing-context.js", async (orig) => {
  const real = await orig<typeof import("../services/billing-context.js")>();
  return { ...real, loadBillingContext: vi.fn(real.loadBillingContext) };
});

import { pool } from "@workspace/db";
import { randomUUID } from "node:crypto";
import type { Request, Response, NextFunction } from "express";
import { logger } from "../lib/logger.js";
import { loadBillingContext } from "../services/billing-context.js";
import {
  requirePaidAccess, enforcePaidAccess, getPaidAccessReportCounters, resetPaidAccessReportState,
} from "./requirePaidAccess.js";

const ORG = randomUUID();
let dbUp = false;

type Out = { nexted: boolean; status: number | null; body: Record<string, unknown> | null; headers: Record<string, string> };
async function call(path: string, method = "GET", orgIdArg: string | null = ORG): Promise<Out> {
  const orgId = orgIdArg ?? undefined;
  const out: Out = { nexted: false, status: null, body: null, headers: {} };
  const req = { path, method, orgId, orgContext: orgId ? { orgId, userId: "u", role: "owner" } : undefined, headers: {} } as unknown as Request;
  const res = {
    status(c: number) { out.status = c; return this; },
    json(p: Record<string, unknown>) { out.body = p; return this; },
    setHeader(k: string, v: string) { out.headers[k] = v; },
  } as unknown as Response;
  await requirePaidAccess(req, res, (() => { out.nexted = true; }) as NextFunction);
  return out;
}

async function setState(o: { status: string; subId?: string | null; periodEnd?: string | null; pastDueSince?: string | null; trialEndsAt?: string | null }) {
  await pool.query(
    `UPDATE organizations SET subscription_status=$2, stripe_subscription_id=$3, current_period_end=$4, past_due_since=$5,
            trial_ends_at=$6, stripe_customer_id='cus_test', trial_consumed_at = NOW() - INTERVAL '30 days' WHERE id=$1::uuid`,
    [ORG, o.status, o.subId ?? null, o.periodEnd ?? null, o.pastDueSince ?? null, o.trialEndsAt ?? null]);
}
const agoDays = (n: number) => new Date(Date.now() - n * 86400_000).toISOString();

beforeAll(async () => {
  try {
    await pool.query(
      `INSERT INTO organizations (id,name,slug,owner_user_id,status,plan,owner_email) VALUES ($1,'Report Org',$2,'u','active','pro',$3) ON CONFLICT (id) DO NOTHING`,
      [ORG, `report-${Date.now()}`, `report-${Date.now()}@example.test`]);
    dbUp = true;
  } catch { dbUp = false; }
});
afterAll(async () => { if (dbUp) await pool.query(`DELETE FROM organizations WHERE id=$1::uuid`, [ORG]); });
beforeEach(() => { resetPaidAccessReportState(); (logger.warn as ReturnType<typeof vi.fn>).mockClear(); (loadBillingContext as ReturnType<typeof vi.fn>).mockClear(); });
afterEach(() => { delete process.env["PAID_ACCESS_MODE"]; });

const STATES: Array<[string, Parameters<typeof setState>[0]]> = [
  ["canceled hors periode", { status: "canceled", subId: "sub_x", periodEnd: agoDays(5) }],
  ["past_due hors grace", { status: "past_due", subId: "sub_x", pastDueSince: agoDays(10), periodEnd: agoDays(-20) }],
  ["unpaid", { status: "unpaid", subId: "sub_x" }],
  ["essai expire / pending_billing", { status: "pending_billing" }],
  ["active sans souscription", { status: "active" }],
];

describe("PAID_ACCESS_MODE=report (defaut) — jamais de refus, tout est journalise", () => {
  for (const [label, st] of STATES) {
    it(`${label} : ecritures ET lectures passent`, async () => {
      if (!dbUp) return;
      await setState(st);
      // defaut : variable absente
      for (const [m, p] of [["POST", "/audits"], ["GET", "/overview"], ["DELETE", "/monitors/1"], ["PATCH", "/team/members/1"], ["POST", "/ai-credits/consume"]] as const) {
        const r = await call(p, m);
        expect(r.nexted, `${m} ${p}`).toBe(true);
        expect(r.status).toBeNull();
        expect(r.headers["X-FP-Access-Mode"]).toBeUndefined();
      }
    });
  }
  it("journalise PAID_ACCESS_WOULD_BLOCK (dedoublonne) avec identifiants non personnels", async () => {
    if (!dbUp) return;
    await setState(STATES[1][1]);
    await call("/audits", "POST"); await call("/monitors", "POST"); await call("/team/x", "PATCH");
    const c = getPaidAccessReportCounters();
    expect(c.would_read_only).toBe(3);
    const calls = (logger.warn as ReturnType<typeof vi.fn>).mock.calls.filter(([o]) => o?.tag === "PAID_ACCESS_WOULD_BLOCK");
    expect(calls.length).toBe(2); // POST (dedoublonne) puis PATCH
    const payload = calls[0][0];
    expect(payload).toMatchObject({ kind: "would_read_only", orgId: ORG, method: "POST", status: "past_due", reason: "past_due_grace_expired" });
    expect(JSON.stringify(payload)).not.toMatch(/@|owner_email|cus_|sub_/);
  });
  it("etat bloque (essai expire) : would_deny compte, rien n'est refuse", async () => {
    if (!dbUp) return;
    await setState({ status: "pending_billing" });
    const r = await call("/overview", "GET");
    expect(r.nexted).toBe(true);
    expect(getPaidAccessReportCounters().would_deny).toBe(1);
  });
  it("etat de facturation illisible (organisation inconnue) : journalise would_unavailable, ne bloque pas", async () => {
    if (!dbUp) return;
    const r = await call("/overview", "GET", randomUUID());
    expect(r.nexted).toBe(true);
    expect(r.status).toBeNull();
    expect(getPaidAccessReportCounters().would_unavailable).toBe(1);
  });
  it("une exception du chargeur de facturation ne fait jamais tomber la requete", async () => {
    if (!dbUp) return;
    (loadBillingContext as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("boom"));
    const r = await call("/overview", "GET", randomUUID());
    expect(r.nexted).toBe(true);
    expect(r.status).toBeNull();
  });
  it("enforcePaidAccess (gardes planGate) renvoie true en report", async () => {
    if (!dbUp) return;
    await setState(STATES[0][1]);
    const out: Out = { nexted: false, status: null, body: null, headers: {} };
    const req = { path: "/audits", method: "POST", orgId: ORG, headers: {} } as unknown as Request;
    const res = { status() { out.status = 1; return this; }, json() { return this; }, setHeader() {} } as unknown as Response;
    expect(await enforcePaidAccess(req, res)).toBe(true);
    expect(out.status).toBeNull();
  });
  it("valeur invalide de PAID_ACCESS_MODE → report (jamais enforce)", async () => {
    if (!dbUp) return;
    process.env["PAID_ACCESS_MODE"] = "enforced-typo";
    await setState(STATES[1][1]);
    const r = await call("/audits", "POST");
    expect(r.nexted).toBe(true);
  });
});

describe("PAID_ACCESS_MODE=off — aucun controle, aucune lecture de facturation", () => {
  it("n'appelle jamais loadBillingContext et laisse tout passer", async () => {
    if (!dbUp) return;
    process.env["PAID_ACCESS_MODE"] = "off";
    await setState(STATES[1][1]);
    for (const [m, p] of [["POST", "/audits"], ["GET", "/overview"], ["DELETE", "/team/x"], ["POST", "/billing/portal"]] as const) {
      expect((await call(p, m)).nexted).toBe(true);
    }
    expect(loadBillingContext).not.toHaveBeenCalled();
    expect(getPaidAccessReportCounters()).toEqual({ would_deny: 0, would_read_only: 0, would_unavailable: 0 });
  });
});

describe("retour arriere immediat enforce → report / off, sans redemarrage", () => {
  it("la decision suit la variable a chaque requete", async () => {
    if (!dbUp) return;
    await setState(STATES[1][1]);
    process.env["PAID_ACCESS_MODE"] = "enforce";
    const refused = await call("/audits", "POST");
    expect(refused.status).toBe(402);
    expect(refused.body?.["code"]).toBe("SUBSCRIPTION_READ_ONLY");
    expect(refused.nexted).toBe(false);
    process.env["PAID_ACCESS_MODE"] = "report";
    expect((await call("/audits", "POST")).nexted).toBe(true);
    process.env["PAID_ACCESS_MODE"] = "enforce";
    expect((await call("/audits", "POST")).status).toBe(402);
    process.env["PAID_ACCESS_MODE"] = "off";
    expect((await call("/audits", "POST")).nexted).toBe(true);
  });
});

describe("requetes sans contexte d'organisation (webhooks signes, public, service)", () => {
  it("jamais evaluees, quel que soit le mode", async () => {
    if (!dbUp) return;
    for (const mode of ["off", "report", "enforce"]) {
      process.env["PAID_ACCESS_MODE"] = mode;
      for (const orgId of [null, "default"]) {
        for (const [m, p] of [["POST", "/webhooks/stripe"], ["POST", "/billing/webhook"], ["POST", "/crm/webhook"], ["POST", "/public/payment-intent"], ["POST", "/audits"]] as const) {
          const r = await call(p, m, orgId);
          expect(r.nexted, `${mode} ${orgId} ${m} ${p}`).toBe(true);
        }
      }
    }
    expect(loadBillingContext).not.toHaveBeenCalled();
  });
});
