/**
 * SIMULATION de l'activation (PAID_ACCESS_MODE=enforce) sur des fixtures ANONYMISEES reproduisant les QUATRE
 * organisations reelles de production (releve du 25/12, agregats sans donnee personnelle) :
 *   Q  organisation QA interne (is_internal_qa=true), plan ultra, statut `none`, sans abonnement ;
 *   K  standard `canceled` SANS current_period_end ;
 *   D  standard `past_due` SANS past_due_since ;
 *   T  standard `trialing` (etat exact de l'essai a confirmer : variantes T1..T4).
 * Aucune organisation `active`. Aucune donnee de production n'est lue : identifiants et e-mails synthetiques.
 * Le test VERROUILLE le resultat attendu par route et, si PAID_ACCESS_SIM_OUT est defini, ecrit le tableau Markdown
 * de docs/portage-lot2/SIMULATION-PAID-ACCESS.md. Chaque cas passe par le VRAI middleware + le VRAI loadBillingContext.
 */
import { vi, describe, it, expect, beforeAll, afterAll } from "vitest";
import { writeFileSync } from "node:fs";

process.env["PAID_ACCESS_MODE"] = "enforce";
process.env["PAID_ACCESS_CACHE_TTL_MS"] = "0";

vi.mock("@workspace/db", async (importOriginal) => importOriginal<typeof import("@workspace/db")>());
vi.mock("../lib/logger.js", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { pool } from "@workspace/db";
import { randomUUID } from "node:crypto";
import type { Request, Response, NextFunction } from "express";
import { requirePaidAccess } from "./requirePaidAccess.js";

let dbUp = false;
const DAY = 86400_000;
const inDays = (n: number) => new Date(Date.now() + n * DAY).toISOString();
const agoDays = (n: number) => new Date(Date.now() - n * DAY).toISOString();

type Verdict = "OK" | "LECTURE SEULE" | "REFUSE" | "503";
async function verdict(orgId: string, method: string, path: string): Promise<Verdict> {
  let status: number | null = null; let code: string | undefined; let nexted = false;
  const req = { path, method, orgId, orgContext: { orgId, userId: "u", role: "owner" }, headers: {} } as unknown as Request;
  const res = {
    status(c: number) { status = c; return this; },
    json(b: { code?: string }) { code = b?.code; return this; },
    setHeader() {},
  } as unknown as Response;
  await requirePaidAccess(req, res, (() => { nexted = true; }) as NextFunction);
  if (nexted) return "OK";
  if (status === 402 && code === "SUBSCRIPTION_READ_ONLY") return "LECTURE SEULE";
  if (status === 402) return "REFUSE";
  return "503";
}

/** Routes representatives des routes reelles de l'API (methode, chemin relatif au montage /api). */
const ROUTES: Array<[string, string, string]> = [
  ["GET", "/me", "Profil, droits, etat d'acces"],
  ["GET", "/overview", "Tableau de bord"],
  ["GET", "/audits", "Lire les audits"],
  ["POST", "/audits", "Lancer un audit"],
  ["GET", "/monitors", "Lire les moniteurs"],
  ["POST", "/monitors", "Creer un moniteur"],
  ["DELETE", "/monitors/abc", "Supprimer un moniteur"],
  ["GET", "/reports", "Lire les rapports"],
  ["POST", "/reports", "Generer un rapport"],
  ["POST", "/ai/chat", "Assistant IA (consomme des credits)"],
  ["POST", "/ai-credits/consume", "Consommer des credits IA"],
  ["PATCH", "/team/members/x", "Modifier l'equipe"],
  ["POST", "/addons/seoChangeImpact/activate", "Activer un add-on"],
  ["GET", "/settings/data-export", "EXPORT de ses donnees"],
  ["DELETE", "/settings/data", "SUPPRESSION de ses donnees (droit a l'effacement)"],
  ["DELETE", "/billing/account", "Suppression du compte"],
  ["GET", "/billing/subscription", "Lire l'abonnement"],
  ["POST", "/billing/portal", "Portail de facturation Stripe"],
  ["POST", "/billing/reactivate", "Reactiver / reprendre l'abonnement"],
  ["POST", "/billing/checkout-ai-credits", "Acheter des credits IA"],
  ["POST", "/auth/logout", "Se deconnecter"],
  ["PATCH", "/preferences", "Preferences utilisateur"],
  ["PATCH", "/me/settings", "Parametres metier"],
  ["POST", "/webhooks/stripe", "Webhook Stripe"],
  ["POST", "/billing/webhook", "Webhook Stripe (alias)"],
];

interface Fixture { key: string; label: string; plan: string; status: string; subId: string | null; periodEnd: string | null; pastDueSince: string | null; cancelAtPeriodEnd?: boolean; anchor?: string; qa?: boolean; trialEndsAt?: string | null; trialConsumed?: boolean }
const FIXTURES: Fixture[] = [
  { key: "Q", label: "Org QA interne (is_internal_qa=true) — ultra, statut none, sans abonnement", plan: "ultra", status: "none", subId: null, periodEnd: null, pastDueSince: null, qa: true, trialConsumed: false },
  { key: "Q'", label: "Meme organisation QA si le drapeau etait absent (preuve que le drapeau seul protege)", plan: "ultra", status: "none", subId: null, periodEnd: null, pastDueSince: null, trialConsumed: false },
  { key: "K0", label: "Org K — standard, canceled SANS fin de periode ; regle activee maintenant (J0)", plan: "standard", status: "canceled", subId: "sub_sim_k", periodEnd: null, pastDueSince: null, anchor: agoDays(0) },
  { key: "K13", label: "Org K — idem, regle activee il y a 13 j (grace de 14 j en cours)", plan: "standard", status: "canceled", subId: "sub_sim_k", periodEnd: null, pastDueSince: null, anchor: agoDays(13) },
  { key: "K15", label: "Org K — idem, regle activee il y a 15 j (grace echue)", plan: "standard", status: "canceled", subId: "sub_sim_k", periodEnd: null, pastDueSince: null, anchor: agoDays(15) },
  { key: "D0", label: "Org D — standard, past_due ; migration 030 appliquee a l'instant (J0)", plan: "standard", status: "past_due", subId: "sub_sim_d", periodEnd: inDays(10), pastDueSince: agoDays(0) },
  { key: "D2", label: "Org D — idem a J+2 (grace de 3 j en cours)", plan: "standard", status: "past_due", subId: "sub_sim_d", periodEnd: inDays(10), pastDueSince: agoDays(2) },
  { key: "D4", label: "Org D — idem a J+4 (grace echue, sans paiement)", plan: "standard", status: "past_due", subId: "sub_sim_d", periodEnd: inDays(10), pastDueSince: agoDays(4) },
  { key: "D*", label: "Org D — migration 030 NON appliquee (past_due_since NULL), ancre de regle = il y a 4 j", plan: "standard", status: "past_due", subId: "sub_sim_d", periodEnd: inDays(10), pastDueSince: null, anchor: agoDays(4) },
  { key: "T1", label: "Org T — trialing, souscription Stripe, essai en cours (J+7)", plan: "standard", status: "trialing", subId: "sub_sim_t", periodEnd: inDays(7), pastDueSince: null, trialEndsAt: inDays(7), trialConsumed: true },
  { key: "T2", label: "Org T — trialing, souscription Stripe, essai ECHU (Stripe continue : devient active)", plan: "standard", status: "trialing", subId: "sub_sim_t", periodEnd: inDays(20), pastDueSince: null, trialEndsAt: agoDays(1), trialConsumed: true },
  { key: "T3", label: "Org T — trialing SANS souscription, essai reel echu (carte jamais debitee)", plan: "standard", status: "trialing", subId: null, periodEnd: null, pastDueSince: null, trialEndsAt: agoDays(1), trialConsumed: true },
  { key: "T4", label: "Org T — trialing SANS souscription ni trial_consumed_at (faux essai de l'ancien code)", plan: "standard", status: "trialing", subId: null, periodEnd: null, pastDueSince: null, trialEndsAt: inDays(3), trialConsumed: false },
];

const results = new Map<string, Verdict[]>();
const ids = new Map<string, string>();

beforeAll(async () => {
  try {
    await pool.query("SELECT 1");
    for (const f of FIXTURES) {
      const id = randomUUID(); ids.set(f.key, id);
      await pool.query(
        `INSERT INTO organizations (id, name, slug, owner_user_id, status, plan, owner_email, subscription_status, stripe_customer_id, stripe_subscription_id,
                                    current_period_end, past_due_since, cancel_at_period_end, trial_consumed_at, is_internal_qa, trial_ends_at)
         VALUES ($1,$2,$3,'sim','active',$4,$5,$6,'cus_sim',$7,$8,$9,$10, $11, $12, $13)`,
        [id, `Simulation ${f.key}`, `sim-${f.key.toLowerCase().replace(/\*/g, "x")}-${Date.now()}`, f.plan, `sim-${f.key.replace(/\*/g, "x")}-${Date.now()}@example.test`,
         f.status, f.subId, f.periodEnd, f.pastDueSince, f.cancelAtPeriodEnd === true,
         f.trialConsumed === false ? null : new Date(Date.now() - 60 * DAY).toISOString(), f.qa === true, f.trialEndsAt ?? null]);
    }
    dbUp = true;
  } catch { dbUp = false; return; }
  for (const f of FIXTURES) {
    if (f.anchor) process.env["PAST_DUE_RULE_ACTIVATED_AT"] = f.anchor; else delete process.env["PAST_DUE_RULE_ACTIVATED_AT"];
    // D** : ancre = demarrage du processus de test, donc « maintenant » → grace en cours
    const row: Verdict[] = [];
    for (const [m, p] of ROUTES) row.push(await verdict(ids.get(f.key)!, m, p));
    results.set(f.key, row);
  }
  delete process.env["PAST_DUE_RULE_ACTIVATED_AT"];
});

afterAll(async () => {
  if (!dbUp) return;
  await pool.query(`DELETE FROM organizations WHERE id = ANY($1::uuid[])`, [[...ids.values()]]);
  const out = process.env["PAID_ACCESS_SIM_OUT"];
  if (out) writeFileSync(out, renderMarkdown());
});

const idx = (m: string, p: string) => ROUTES.findIndex(([mm, pp]) => mm === m && pp === p);
const verdictOf = (key: string, m: string, p: string) => results.get(key)![idx(m, p)];

const tout = (k: string) => results.get(k)!.filter((v) => v !== "OK");
const ECRITURES = [["POST", "/audits"], ["POST", "/monitors"], ["DELETE", "/monitors/abc"], ["POST", "/reports"], ["POST", "/ai/chat"],
  ["POST", "/ai-credits/consume"], ["PATCH", "/team/members/x"], ["POST", "/addons/seoChangeImpact/activate"], ["PATCH", "/me/settings"]] as const;
const OUVERTES = [["POST", "/billing/portal"], ["POST", "/billing/reactivate"], ["POST", "/billing/checkout-ai-credits"], ["GET", "/billing/subscription"],
  ["DELETE", "/settings/data"], ["DELETE", "/billing/account"], ["POST", "/auth/logout"], ["PATCH", "/preferences"], ["GET", "/me"],
  ["GET", "/settings/data-export"], ["POST", "/webhooks/stripe"], ["POST", "/billing/webhook"]] as const;

describe("simulation de production — enforce, etats reels du 25/12", () => {
  it("(a) organisation QA interne : JAMAIS bloquee, toutes routes et methodes ; sans le drapeau elle le serait", () => {
    if (!dbUp) return;
    expect(tout("Q")).toEqual([]);
    expect(verdictOf("Q'", "GET", "/overview")).toBe("REFUSE"); // le drapeau, et lui seul, protege
  });
  it("(b) canceled sans fin de periode : acces complet pendant la grace de 14 j depuis l'activation, puis lecture seule sans perte", () => {
    if (!dbUp) return;
    expect(tout("K0")).toEqual([]);
    expect(tout("K13")).toEqual([]);
    expect(verdictOf("K15", "GET", "/overview")).toBe("OK");
    expect(verdictOf("K15", "GET", "/settings/data-export")).toBe("OK");
    for (const [m, p] of ECRITURES) expect(verdictOf("K15", m, p), `K15 ${m} ${p}`).toBe("LECTURE SEULE");
    for (const [m, p] of OUVERTES) expect(verdictOf("K15", m, p), `K15 ${m} ${p}`).toBe("OK");
  });
  it("(d) past_due : acces complet pendant la grace de 3 j (J0, J+2) ; lecture seule apres (J+4 ou ancre ancienne)", () => {
    if (!dbUp) return;
    expect(tout("D0")).toEqual([]);
    expect(tout("D2")).toEqual([]);
    for (const k of ["D4", "D*"]) {
      expect(verdictOf(k, "GET", "/overview")).toBe("OK");
      for (const [m, p] of ECRITURES) expect(verdictOf(k, m, p), `${k} ${m} ${p}`).toBe("LECTURE SEULE");
      for (const [m, p] of OUVERTES) expect(verdictOf(k, m, p), `${k} ${m} ${p}`).toBe("OK");
    }
  });
  it("(c) trialing : essai en cours ou souscription Stripe = acces complet ; essai echu SANS souscription = 402 mais /me, facturation, export, effacement ouverts", () => {
    if (!dbUp) return;
    expect(tout("T1")).toEqual([]);
    expect(tout("T2")).toEqual([]);
    for (const k of ["T3", "T4"]) {
      expect(verdictOf(k, "GET", "/overview")).toBe("REFUSE");
      expect(verdictOf(k, "POST", "/audits")).toBe("REFUSE");
      for (const [m, p] of OUVERTES) expect(verdictOf(k, m, p), `${k} ${m} ${p}`).toBe("OK");
    }
  });
});

function renderMarkdown(): string {
  const cols = FIXTURES.map((f) => f.key);
  const sym: Record<Verdict, string> = { "OK": "OK", "LECTURE SEULE": "LECTURE SEULE", "REFUSE": "REFUSE", "503": "503" };
  let md = "<!-- Genere par src/middlewares/paid-access-prod-simulation.test.ts (PAID_ACCESS_SIM_OUT). Ne pas editer a la main. -->\n\n";
  md += "| Cle | Fixture | Plan | Statut | past_due_since | Periode payee jusqu'a |\n|---|---|---|---|---|---|\n";
  for (const f of FIXTURES) {
    const when = (v: string | null) => { if (v === null) return "—"; const d = Math.round((new Date(v).getTime() - Date.now()) / DAY); return d === 0 ? "maintenant" : d < 0 ? `il y a ${-d} j` : `dans ${d} j`; };
    md += `| ${f.key} | ${f.label} | ${f.plan} | ${f.status}${f.cancelAtPeriodEnd ? " (+cancel_at_period_end)" : ""} | ${when(f.pastDueSince)} | ${when(f.periodEnd)} |\n`;
  }
  md += `\n| Methode | Route | Usage | ${cols.join(" | ")} |\n|---|---|---|${cols.map(() => "---").join("|")}|\n`;
  ROUTES.forEach(([m, p, u], i) => {
    md += `| ${m} | \`/api${p}\` | ${u} | ${cols.map((c) => sym[results.get(c)![i]]).join(" | ")} |\n`;
  });
  return md;
}
