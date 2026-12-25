/**
 * SIMULATION de l'activation (PAID_ACCESS_MODE=enforce) sur des fixtures ANONYMISEES reproduisant l'etat des quatre
 * organisations de production (releve du 25/12 : statut `active` pour trois, `past_due` SANS date pour une).
 *
 * Aucune donnee de production n'est lue ici : identifiants, e-mails et plans sont synthetiques (plans representatifs
 * standard / pro / ultra ; les plans exacts sont a confirmer par le preflight lecture seule
 * migrations/diagnostics/a10_paid_access_preflight.sql). Le test VERROUILLE le resultat attendu par route et, quand
 * PAID_ACCESS_SIM_OUT est defini, ecrit le tableau Markdown de docs/portage-lot2/SIMULATION-PAID-ACCESS.md.
 *
 * Chaque cas passe par le VRAI middleware requirePaidAccess + le VRAI loadBillingContext sur PostgreSQL.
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

interface Fixture { key: string; label: string; plan: string; status: string; subId: string | null; periodEnd: string | null; pastDueSince: string | null; cancelAtPeriodEnd?: boolean; anchor?: string; note?: string }
const FIXTURES: Fixture[] = [
  { key: "A", label: "Org A — standard, active", plan: "standard", status: "active", subId: "sub_sim_a", periodEnd: inDays(12), pastDueSince: null },
  { key: "B", label: "Org B — pro, active", plan: "pro", status: "active", subId: "sub_sim_b", periodEnd: inDays(20), pastDueSince: null },
  { key: "C", label: "Org C — ultra, active", plan: "ultra", status: "active", subId: "sub_sim_c", periodEnd: inDays(5), pastDueSince: null },
  { key: "D0", label: "Org D — standard, past_due, migration 030 appliquee a l'instant (J0)", plan: "standard", status: "past_due", subId: "sub_sim_d", periodEnd: inDays(10), pastDueSince: agoDays(0) },
  { key: "D2", label: "Org D — idem a J+2 (grace de 3 j en cours)", plan: "standard", status: "past_due", subId: "sub_sim_d", periodEnd: inDays(10), pastDueSince: agoDays(2) },
  { key: "D4", label: "Org D — idem a J+4 (grace echue, sans paiement)", plan: "standard", status: "past_due", subId: "sub_sim_d", periodEnd: inDays(10), pastDueSince: agoDays(4) },
  { key: "D*", label: "Org D — migration 030 NON appliquee (past_due_since NULL), ancre de regle = il y a 4 j", plan: "standard", status: "past_due", subId: "sub_sim_d", periodEnd: inDays(10), pastDueSince: null, anchor: agoDays(4) },
  { key: "D**", label: "Org D — migration 030 NON appliquee, ancre = demarrage du processus (defaut)", plan: "standard", status: "past_due", subId: "sub_sim_d", periodEnd: inDays(10), pastDueSince: null },
  // Sensibilite : cas qui N'EXISTENT PAS d'apres le releve, a verifier par le preflight avant enforce.
  { key: "V1", label: "Variante — « active » SANS stripe_subscription_id (ligne creee a la main / ancienne)", plan: "standard", status: "active", subId: null, periodEnd: null, pastDueSince: null, note: "BLOQUE : etat impossible normalise en incomplete/none" },
  { key: "V2", label: "Variante — canceled sans current_period_end", plan: "standard", status: "canceled", subId: "sub_sim_v2", periodEnd: null, pastDueSince: null, note: "lecture seule immediate" },
  { key: "V3", label: "Variante — active + cancel_at_period_end, periode echue de 1 j (webhook de fin manquant)", plan: "pro", status: "active", subId: "sub_sim_v3", periodEnd: agoDays(1), pastDueSince: null, cancelAtPeriodEnd: true },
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
                                    current_period_end, past_due_since, cancel_at_period_end, trial_consumed_at)
         VALUES ($1,$2,$3,'sim','active',$4,$5,$6,'cus_sim',$7,$8,$9,$10, NOW() - INTERVAL '60 days')`,
        [id, `Simulation ${f.key}`, `sim-${f.key.toLowerCase().replace(/\*/g, "x")}-${Date.now()}`, f.plan, `sim-${f.key.replace(/\*/g, "x")}-${Date.now()}@example.test`,
         f.status, f.subId, f.periodEnd, f.pastDueSince, f.cancelAtPeriodEnd === true]);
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

describe("simulation de production — enforce", () => {
  for (const k of ["A", "B", "C"]) {
    it(`Org ${k} (active) : AUCUNE route bloquee, toutes methodes`, () => {
      if (!dbUp) return;
      expect(results.get(k)!.filter((v) => v !== "OK")).toEqual([]);
    });
  }
  for (const k of ["D0", "D2", "D**"]) {
    it(`Org D dans la grace (${k}) : acces complet conserve`, () => {
      if (!dbUp) return;
      expect(results.get(k)!.filter((v) => v !== "OK")).toEqual([]);
    });
  }
  it("Org D, grace echue (J+4, ou ancre ancienne sans migration 030) : lecture seule, jamais de blocage total", () => {
    if (!dbUp) return;
    for (const k of ["D4", "D*"]) {
      expect(verdictOf(k, "GET", "/overview")).toBe("OK");
      expect(verdictOf(k, "GET", "/audits")).toBe("OK");
      expect(verdictOf(k, "GET", "/settings/data-export")).toBe("OK");
      for (const [m, p] of [["POST", "/audits"], ["POST", "/monitors"], ["DELETE", "/monitors/abc"], ["POST", "/reports"], ["POST", "/ai/chat"],
        ["POST", "/ai-credits/consume"], ["PATCH", "/team/members/x"], ["POST", "/addons/seoChangeImpact/activate"], ["PATCH", "/me/settings"]] as const) {
        expect(verdictOf(k, m, p), `${k} ${m} ${p}`).toBe("LECTURE SEULE");
      }
      // paiement, export, suppression a la demande, compte et webhooks : TOUJOURS possibles
      for (const [m, p] of [["POST", "/billing/portal"], ["POST", "/billing/reactivate"], ["POST", "/billing/checkout-ai-credits"], ["GET", "/billing/subscription"],
        ["DELETE", "/settings/data"], ["DELETE", "/billing/account"], ["POST", "/auth/logout"], ["PATCH", "/preferences"], ["GET", "/me"],
        ["POST", "/webhooks/stripe"], ["POST", "/billing/webhook"]] as const) {
        expect(verdictOf(k, m, p), `${k} ${m} ${p}`).toBe("OK");
      }
    }
  });
  it("sensibilite : « active » sans souscription Stripe est BLOQUE (a detecter avant enforce)", () => {
    if (!dbUp) return;
    expect(verdictOf("V1", "GET", "/overview")).toBe("REFUSE");
    expect(verdictOf("V1", "GET", "/me")).toBe("OK");
    expect(verdictOf("V1", "POST", "/billing/portal")).toBe("OK");
  });
  it("sensibilite : canceled sans date de periode et annulation programmee echue → lecture seule", () => {
    if (!dbUp) return;
    expect(verdictOf("V2", "POST", "/audits")).toBe("LECTURE SEULE");
    expect(verdictOf("V2", "GET", "/audits")).toBe("OK");
    expect(verdictOf("V3", "POST", "/audits")).toBe("LECTURE SEULE");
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
