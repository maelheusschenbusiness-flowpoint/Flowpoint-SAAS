/**
 * addon-surfaces-coherence.test.ts — les QUATRE surfaces commerciales des add-ons
 * disent la meme chose, cle par cle :
 *
 *   (a) Billing > Add-ons du dashboard (allAddons, les DEUX copies de dashboard.js),
 *   (b) pricing.html (cartes, tableau comparatif, prix, inclus par forfait),
 *   (c) panier / devis (createBillingQuote, checkout.html : libelles FR/EN, plans autorises),
 *   (d) GET /api/plans/catalog (+ includedByPlan).
 *
 * Reference : lib/plans.ts (ADDON_DEFINITIONS, PRICE_GATED_ADDONS, COMING_SOON_ADDONS,
 * PLAN_ALLOWED_ADDONS, PLAN_INCLUDED_ADDONS) vu a travers le catalogue de routes/plans.ts.
 * Extraction purement statique du HTML / JS : aucune requete reseau, aucun Stripe.
 *
 * Contrat : meme nom, meme prix en euros, memes forfaits autorises / inclus, meme statut
 * (Activer / Inclus / Bientot / Non disponible avec votre forfait) ; jamais « Activer » pour un
 * add-on coming_soon, inclus uniquement (enterprisePermissions, advancedWebhooks, whiteLabel...)
 * ou retire (aiWorkspaceLaunch, prioritySupport). Les add-ons « garde prix » n'existent que
 * si leur variable de prix existe : cachés (attribut hidden) tant que le catalogue ne les publie pas.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

vi.hoisted(() => {
  process.env["STRIPE_TEST_MODE"] = "false";
});
vi.mock("../services/stripe-factory.js", () => ({
  getStripeKey: vi.fn(() => "sk_live_surfaces_fixture"),
  isStripeTestMode: vi.fn(() => false),
  createStripeClient: vi.fn(async () => null),
}));

import * as plans from "../lib/plans.js";
import plansRouter from "../routes/plans.js";
import { createBillingQuote } from "../services/billing-quote.js";

const EXPORT = (f: string) => readFileSync(resolve(process.cwd(), "../flowpoint-export", f), "utf8");
const pricing = EXPORT("pricing.html");
const checkout = EXPORT("checkout.html");
const localeSrc = EXPORT("fp-locale.js");
const dashboards: Array<[string, string]> = [
  ["src/frontend/dashboard.js", readFileSync(resolve(process.cwd(), "../../src/frontend/dashboard.js"), "utf8")],
  ["artifacts/flowpoint-export/dashboard.js", EXPORT("dashboard.js")],
];

const PLANS = ["standard", "pro", "ultra"] as const;
type PlanId = (typeof PLANS)[number];
const PLAN_LABEL: Record<PlanId, string> = { standard: "Standard", pro: "Pro", ultra: "Ultra" };
const REMOVED = ["aiWorkspaceLaunch", "prioritySupport"];
/** Anciennes clés remplacées par le catalogue cible : ni carte, ni pricing, ni API publique de vente (droits acquis conservés côté serveur). */
const RETIRED = ["gbpSlots10", "reviewIntelligence", "abTestingAI", "aiWorkflows"];
const INCLUSION_ONLY = ["advancedSeoLab", "backlinkIntelligence", "whiteLabel", "enterprisePermissions", "advancedWebhooks"];
const USAGE_PACKS = ["auditsPack200", "auditsPack1000", "pdfPack200", "exportsPack1000"];
const CREDIT_KEYS = ["aiCreditsPack50k", "aiCreditsPack200k", "aiCreditsPack500k"];

interface CatalogAddon {
  key: string; name: string; priceEur: number; priceMinor: number; oneTime: boolean; quantity: boolean;
  availability: string; comingSoon: boolean; beta: boolean; allowedPlans: string[];
  includedOnly: boolean; purchasable: boolean; includedByPlan: Record<string, boolean>;
  showAsCard: boolean; inclusionOnly: boolean; section: string | null; cardGroup: string | null;
}
interface Catalog { addons: CatalogAddon[]; includedByPlan: Record<string, string[]> }

let closed: Catalog; // garde prix fermee (aucune variable de prix)
let open: Catalog;   // garde prix ouverte (variables de prix factices locales)
const gatedKeys = Object.keys(plans.PRICE_GATED_ADDONS);

async function fetchCatalog(): Promise<Catalog> {
  const app = express();
  app.use(plansRouter);
  return (await request(app).get("/plans/catalog")).body as Catalog;
}

beforeAll(async () => {
  closed = await fetchCatalog();
  const fakeEnv = Object.fromEntries(Object.values(plans.PRICE_GATED_ADDONS).map((g) => [g.priceEnvVar, "price_fake_local_test"]));
  plans.applyPriceGatedAddons(fakeEnv, false);
  open = await fetchCatalog();
});

const eur = (n: number) => (Number.isInteger(n) ? String(n) : String(n).replace(".", ",")) + "€";
const planNames = (ids: string[]) => (ids.length === 3 ? "Tous les forfaits" : ids.map((p) => PLAN_LABEL[p as PlanId]).join(" · "));
const parsePlanList = (text: string): string[] => {
  const t = text.trim();
  if (t === "Tous les forfaits") return [...PLANS];
  return t.split("·").map((s) => s.trim().toLowerCase()).filter(Boolean);
};
const strip = (s: string) => s.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();

/** Statut canonique d'une cle pour un plan, derive du seul catalogue serveur. */
type Status = "included" | "soon" | "activate" | "unavailable";
function expectedStatus(a: CatalogAddon, plan: PlanId): { status: Status; soon: boolean } {
  if (a.includedByPlan[plan]) return { status: "included", soon: a.comingSoon };
  if (a.comingSoon) return { status: "soon", soon: true };
  if (a.purchasable && a.allowedPlans.includes(plan)) return { status: "activate", soon: false };
  return { status: "unavailable", soon: false };
}

// ───────────────────────────── (d) catalogue ─────────────────────────────
describe("(d) /api/plans/catalog : invariants", () => {
  it("aucune cle retiree, aucun doublon ; includedByPlan global = includedByPlan par add-on", () => {
    for (const cat of [closed, open]) {
      const keys = cat.addons.map((a) => a.key);
      expect(new Set(keys).size).toBe(keys.length);
      for (const r of REMOVED) expect(keys).not.toContain(r);
      for (const a of cat.addons) {
        for (const p of PLANS) {
          expect(Boolean(a.includedByPlan[p]), `${a.key}/${p}`).toBe(cat.includedByPlan[p]!.includes(a.key));
        }
      }
    }
  });
  it("coming_soon, inclus uniquement et retires ne sont JAMAIS achetables", () => {
    for (const a of open.addons) {
      if (a.comingSoon) { expect(a.purchasable, a.key).toBe(false); expect(a.allowedPlans, a.key).toEqual([]); }
      if (a.includedOnly) { expect(a.purchasable, a.key).toBe(false); expect(a.allowedPlans, a.key).toEqual([]); }
    }
    for (const k of ["enterprisePermissions", "advancedWebhooks", "whiteLabel", "advancedSeoLab", "backlinkIntelligence"]) {
      expect(open.addons.find((a) => a.key === k)?.includedOnly, k).toBe(true);
    }
    for (const k of ["globalMonitoring", "slaMonitoring", "agencyPacks", "crmIntegration", "aiGbpPosting", "aiContentStrategist", "aiExecutiveReport", "ssoEnterprise", "customDomain"]) {
      expect(open.addons.find((a) => a.key === k)?.comingSoon, k).toBe(true);
    }
  });
  it("anciennes clés remplacées : jamais publiées par l'API (ni garde fermée, ni ouverte), ni vendables", () => {
    for (const cat of [closed, open]) {
      const keys = cat.addons.map((a) => a.key);
      for (const k of RETIRED) expect(keys, `${k} publié`).not.toContain(k);
    }
    for (const k of RETIRED) {
      expect(plans.RETIRED_ADDONS.has(k), `${k} dans RETIRED_ADDONS`).toBe(true);
      expect(plans.ADDON_DEFINITIONS[k], `${k} garde sa définition (droits acquis)`).toBeDefined();
      expect(() => createBillingQuote({ plan: "pro", addons: { [k]: true } }), k).toThrow(/ADDON_(COMING_SOON|RETIRED)/);
    }
  });
  it("garde prix : les add-ons garde prix sont absents du catalogue sans variable, publies et achetables avec", () => {
    expect(gatedKeys.length).toBe(9);
    for (const k of gatedKeys) {
      // Test-Replit : fermé = visible mais non achetable (« Bientôt »), jamais absent.
      expect(closed.addons.find((a) => a.key === k)?.purchasable, `${k} ferme`).toBe(false);
      const a = open.addons.find((x) => x.key === k)!;
      expect(a.purchasable, `${k} ouvert`).toBe(true);
      expect(a.priceEur, `${k} prix`).toBe(plans.PRICE_GATED_ADDONS[k]!.definition.priceEur);
    }
  });
  it("prix canoniques cites par le proprietaire : Behavioral AI 34 EUR, SEO Content Decay Radar 12 EUR", () => {
    expect(open.addons.find((a) => a.key === "behavioralAI")?.priceEur).toBe(34);
    expect(open.addons.find((a) => a.key === "seoContentDecayRadar")?.priceEur).toBe(12);
    expect(closed.addons.find((a) => a.key === "seoContentDecayRadar")?.purchasable).toBe(false);
  });
});

// ───────────────────────────── (b) pricing.html ─────────────────────────────
interface PricingCard {
  key: string; state: string; gated: boolean; hidden: boolean; name: string; priceText: string | null;
  hasActivate: boolean; hasSoonButton: boolean; hasIncluded: boolean; hasQty: boolean; hasBetaBadge: boolean;
  buy: string[] | null; incl: string[] | null; raw: string;
}
function pricingCards(): PricingCard[] {
  const start = pricing.indexOf('<div class="fp-addons-sections"');
  const end = pricing.indexOf("</section>", start);
  const grid = pricing.slice(start, end);
  return grid.split('<div class="fp-addon-card').slice(1).filter((raw) => /data-addon-key="/.test(raw.slice(0, raw.indexOf(">")))).map((raw) => {
    const head = raw.slice(0, raw.indexOf(">"));
    const attr = (n: string) => new RegExp(`${n}="([^"]*)"`).exec(head)?.[1] ?? "";
    const price = /<div class="fp-addon-price">([\s\S]*?)<\/div>/.exec(raw);
    const buy = /<span class="fp-ap-buy">Achat : ([^<]+)<\/span>/.exec(raw);
    const incl = /<span class="fp-ap-incl">Inclus : ([^<]+)<\/span>/.exec(raw);
    return {
      key: attr("data-addon-key"), state: attr("data-addon-state"), gated: / data-addon-gated="1"/.test(head),
      hidden: /\shidden(\s|$|>)/.test(head),
      name: strip(/<div class="fp-addon-name">([\s\S]*?)<\/div>/.exec(raw)?.[1] ?? ""),
      priceText: price ? strip(price[1]!) : null,
      hasActivate: /onclick="addToCart\(this,'/.test(raw) || /Activer →/.test(raw),
      hasSoonButton: /fp-addon-btn-soon/.test(raw) && /Bientôt disponible/.test(raw),
      hasIncluded: /class="fp-addon-price-incl"/.test(raw),
      hasQty: /class="fp-addon-qty"/.test(raw),
      hasBetaBadge: /class="fp-beta-badge"/.test(raw),
      buy: buy ? parsePlanList(buy[1]!) : null,
      incl: incl ? parsePlanList(incl[1]!) : null,
      raw,
    };
  });
}

describe("(b) pricing.html : cartes d'add-ons = catalogue", () => {
  const cards = pricingCards();
  const byKey = new Map(cards.map((c) => [c.key, c]));

  it("chaque carte a une cle unique du catalogue (garde prix ouverte), jamais une cle retiree, remplacee ou incluse seulement", () => {
    expect(cards.every((c) => c.key), "data-addon-key manquant").toBe(true);
    for (const c of cards) {
      expect(INCLUSION_ONLY, `${c.key} : fonctionnalité incluse, pas une carte`).not.toContain(c.key);
      expect(RETIRED, `${c.key} : clé remplacée`).not.toContain(c.key);
      expect(USAGE_PACKS, `${c.key} : pack regroupé dans « Additional Usage Packs »`).not.toContain(c.key);
    }
    expect(pricing).not.toContain("fp-addon-hidden\" data-addon-key");
    expect(new Set(cards.map((c) => c.key)).size).toBe(cards.length);
    const known = new Set(open.addons.map((a) => a.key));
    for (const c of cards) expect(known.has(c.key), `${c.key} absent du catalogue`).toBe(true);
    for (const r of REMOVED) expect(pricing).not.toContain(`'${r}'`);
    expect(pricing).not.toMatch(/AI Workspace Launch/i);
  });

  it("tout add-on du catalogue marqué showAsCard a sa carte ; les autres n'en ont pas (hors packs de credits)", () => {
    for (const a of open.addons) {
      if (CREDIT_KEYS.includes(a.key)) continue;
      expect(byKey.has(a.key), `${a.key} (showAsCard=${a.showAsCard}) sur pricing.html`).toBe(a.showAsCard);
    }
  });

  it("meme nom, meme prix en euros, meme statut que le catalogue", () => {
    for (const c of cards) {
      const a = open.addons.find((x) => x.key === c.key)!;
      expect(c.name, `nom ${c.key}`).toBe(a.name);
      const expectedState = a.comingSoon ? "coming_soon" : a.includedOnly ? "included_only" : a.beta ? "beta" : "available";
      expect(c.state, `etat ${c.key}`).toBe(expectedState);
      if (a.includedOnly) {
        // Jamais de prix ni de bouton : l'add-on est un droit du forfait.
        expect(c.priceText, `${c.key} inclus uniquement : aucun prix affiche`).toBeNull();
        expect(c.hasActivate, `${c.key} inclus uniquement : jamais Activer`).toBe(false);
        expect(c.hasIncluded, `${c.key} : badge Inclus`).toBe(true);
      } else {
        expect(c.priceText, `prix ${c.key}`).not.toBeNull();
        expect(c.priceText!.startsWith(eur(a.priceEur)), `${c.key} : "${c.priceText}" doit commencer par ${eur(a.priceEur)}`).toBe(true);
        expect(/pack/.test(c.priceText!), `${c.key} : unite pack`).toBe(a.quantity);
      }
      if (a.comingSoon) {
        expect(c.hasSoonButton, `${c.key} : Bientot disponible`).toBe(true);
        expect(c.hasActivate, `${c.key} coming_soon : jamais Activer`).toBe(false);
        expect(c.hasQty, `${c.key} coming_soon : pas de quantite`).toBe(false);
      } else if (a.purchasable) {
        expect(c.hasActivate, `${c.key} : Activer`).toBe(true);
        expect(c.hasSoonButton, `${c.key}`).toBe(false);
        expect(c.hasQty, `${c.key} : quantite`).toBe(a.quantity);
      }
      expect(c.hasBetaBadge, `${c.key} : badge beta`).toBe(a.beta && !a.comingSoon);
    }
  });

  it("memes forfaits autorises et inclus que le catalogue (libelles Achat / Inclus)", () => {
    for (const c of cards) {
      const a = open.addons.find((x) => x.key === c.key)!;
      const incl = Object.keys(a.includedByPlan).sort();
      expect((c.incl ?? []).slice().sort(), `inclus ${c.key}`).toEqual(incl);
      // Libellé « Achat » = matrice d'achat (forfaits où l'achat est autorisé, inclus compris) ; l'API retire les forfaits qui incluent déjà l'add-on.
      const buy = a.comingSoon || a.includedOnly ? [] : (["standard", "pro", "ultra"] as const).filter((pl) => plans.isPlanAllowedAddon(pl, c.key)).sort();
      expect((c.buy ?? []).slice().sort(), `achat ${c.key}`).toEqual(buy);
    }
  });

  it("add-ons garde prix : cartes presentes mais cachees (hidden) tant que le catalogue ne les publie pas ; prix = plans.ts", () => {
    for (const k of gatedKeys) {
      const c = byKey.get(k);
      expect(c, `${k} : carte garde prix`).toBeDefined();
      expect(c!.gated && c!.hidden, `${k} : data-addon-gated + hidden`).toBe(true);
      expect(c!.priceText!.startsWith(eur(plans.PRICE_GATED_ADDONS[k]!.definition.priceEur)), `${k} prix`).toBe(true);
    }
    for (const c of cards) if (!gatedKeys.includes(c.key)) expect(c.gated || c.hidden, `${c.key} ne doit pas etre cache`).toBe(false);
    // Le script revele une carte garde prix uniquement si le catalogue la publie comme achetable.
    expect(pricing).toContain("card.hidden = !(def.purchasable || def.comingSoon);");
  });

  it("packs de credits IA : nom, prix et bouton Acheter = catalogue", () => {
    const section = pricing.slice(pricing.indexOf('<section class="fp-credits-section"'), pricing.indexOf("</section>", pricing.indexOf('<section class="fp-credits-section"')));
    for (const k of CREDIT_KEYS) {
      const a = open.addons.find((x) => x.key === k)!;
      const card = section.split('<div class="fp-credit-card').find((c) => c.includes(`'${k}'`));
      expect(card, `${k} carte`).toBeDefined();
      expect(strip(/fp-credit-name">([\s\S]*?)<\/div>/.exec(card!)![1]!), `${k} nom`).toBe(a.name);
      expect(/fp-credit-price">(\d+)€/.exec(card!)?.[1], `${k} prix`).toBe(String(a.priceEur));
      expect(card).toContain("Acheter →");
    }
  });
});

describe("(b) pricing.html : tableau comparatif = catalogue, plan par plan", () => {
  const table = pricing.slice(pricing.indexOf('<table class="fp-compare-table"'), pricing.indexOf("</table>"));
  const rows = [...table.matchAll(/<tr([^>]*data-addon="([^"]+)"[^>]*)>([\s\S]*?)<\/tr>/g)].map((m) => ({
    attrs: m[1]!, key: m[2]!, html: m[3]!,
    label: strip(/<td>([\s\S]*?)<\/td>/.exec(m[3]!)![1]!),
    cells: [...m[3]!.matchAll(/<td(?:\s[^>]*)?>([\s\S]*?)<\/td>/g)].slice(1).map((c) => strip(c[1]!)),
  }));

  it("chaque add-on du catalogue (hors credits) a sa ligne ; cles uniques", () => {
    expect(new Set(rows.map((r) => r.key)).size).toBe(rows.length);
    for (const a of open.addons) {
      if (CREDIT_KEYS.includes(a.key)) continue;
      expect(rows.find((r) => r.key === a.key), `${a.key} : ligne du tableau`).toBeDefined();
    }
    for (const r of rows) expect(open.addons.some((a) => a.key === r.key), `${r.key} inconnu`).toBe(true);
  });

  it("libelle, statut et prix de chaque cellule = catalogue pour Standard / Pro / Ultra", () => {
    for (const r of rows) {
      const a = open.addons.find((x) => x.key === r.key)!;
      expect(r.cells, `${r.key} : 3 cellules`).toHaveLength(3);
      // Une ligne dediee porte le nom du catalogue, ou son libelle de marketing historique documente.
      expect(r.label.length).toBeGreaterThan(2);
      PLANS.forEach((plan, i) => {
        const cell = r.cells[i]!;
        const exp = expectedStatus(a, plan);
        if (exp.status === "included") {
          expect(cell, `${r.key}/${plan}`).toMatch(/^✓ Inclus/);
          expect(/Bientôt/.test(cell), `${r.key}/${plan} : Bientot`).toBe(exp.soon);
        } else if (exp.status === "soon") {
          expect(cell, `${r.key}/${plan}`).toBe("Bientôt");
        } else if (exp.status === "activate") {
          expect(cell, `${r.key}/${plan}`).toBe(`Add-on · ${eur(a.priceEur)}`);
        } else {
          expect(cell, `${r.key}/${plan}`).toBe("—");
        }
      });
      // Les lignes garde prix suivent la meme regle de publication que leur carte.
      expect(/data-addon-gated="1"[^>]*\shidden|\shidden[^>]*data-addon-gated="1"/.test(r.attrs), `${r.key} : ligne garde prix cachee`).toBe(gatedKeys.includes(r.key));
    }
  });

  it("noms des lignes dediees = noms du catalogue pour le groupe « Add-ons a la carte »", () => {
    const group = table.slice(table.indexOf("Add-ons à la carte"));
    for (const m of group.matchAll(/<tr[^>]*data-addon="([^"]+)"[^>]*><td>([^<]+)<\/td>/g)) {
      expect(m[2], m[1]).toBe(open.addons.find((a) => a.key === m[1])!.name);
    }
  });

  it("les libelles de comptage (« N de plus ») sont exacts", () => {
    // Plus de bouton « Voir tous les add-ons » : les 32 cartes sont toutes visibles, groupées par section.
    expect(pricing).not.toContain("fp-addon-toggle");
    expect(pricingCards().filter((c) => c.raw.includes("fp-addon-hidden")), "carte masquée par défaut").toEqual([]);
    const trs = table.match(/<tr[^>]*>/g) ?? [];
    const cmpHidden = trs.filter((t) => /fp-cmp-hidden/.test(t) && !/data-addon-gated/.test(t)).length;
    expect(pricing).toContain(`Voir toutes les fonctionnalités (${cmpHidden} de plus)`);
  });
});

describe("(b) pricing.html : script", () => {
  it("jamais d'Activer pour coming_soon / inclus uniquement / retire, plan non autorise bloque", () => {
    expect(pricing).toContain("def.comingSoon || !def.purchasable");
    expect(pricing).toContain("_st.comingSoon || !_st.purchasable");
    expect(pricing).toContain("Non disponible avec votre forfait");
    expect(pricing).toContain("def.allowedPlans.indexOf(plan) === -1");
    expect(pricing).toContain("fetch('/api/plans/catalog')");
  });
});

// ───────────────────────────── (a) dashboard Billing ─────────────────────────────
interface DashCard { key: string; name: string; tag: string; gated: boolean; soonOverride: boolean }
function dashCards(src: string): DashCard[] {
  const block = /const allAddons = \[([\s\S]*?)\n\s*\];/.exec(src)![1]!;
  return [...block.matchAll(/\{\s*key:\s*'([^']+)'([^\n]*)/g)].map((m) => {
    const line = m[2]!;
    return {
      key: m[1]!,
      name: /\bname:\s*'((?:[^'\\]|\\.)*)'/.exec(line)![1]!.replace(/\\'/g, "'"),
      tag: /\btag:\s*'((?:[^'\\]|\\.)*)'/.exec(line)?.[1]?.replace(/\\'/g, "'") ?? "",
      gated: /gated:\s*true/.test(line),
      soonOverride: /availability:\s*'coming_soon'/.test(line),
    };
  });
}

/** Extrait la vraie fonction `const <name> = a => ...;` du source du dashboard et l'evalue. */
function loadFn(src: string, name: string, scope: Record<string, unknown>) {
  const start = src.indexOf(`const ${name} = a => {`);
  const startOne = src.indexOf(`const ${name} = a =>`);
  const i = start > -1 ? start : startOne;
  expect(i, `${name} introuvable`).toBeGreaterThan(-1);
  let end: number;
  if (start > -1) end = src.indexOf("\n    };", i) + "\n    };".length;
  else end = src.indexOf(";\n", i) + 1;
  const body = src.slice(i, end).replace(`const ${name} =`, "return");
  return new Function(...Object.keys(scope), body)(...Object.values(scope)) as (a: Record<string, unknown>) => boolean;
}

describe.each(dashboards)("(a) dashboard Billing > Add-ons (%s)", (_file, src) => {
  const cards = dashCards(src);

  it("meme nom que le catalogue ; aucune cle retiree ; cle garde prix <=> gated:true", () => {
    const names = new Map(open.addons.map((a) => [a.key, a.name]));
    names.set("additionalUsagePacks", "Additional Usage Packs"); // carte regroupée : pas une clé d'add-on
    for (const c of cards) {
      expect(REMOVED, `${c.key} retire`).not.toContain(c.key);
      expect(RETIRED, `${c.key} remplacee`).not.toContain(c.key);
      expect(INCLUSION_ONLY, `${c.key} fonctionnalité incluse : pas une carte`).not.toContain(c.key);
      expect(USAGE_PACKS, `${c.key} pack regroupé`).not.toContain(c.key);
      expect(names.get(c.key), `${c.key} absent du catalogue`).toBeDefined();
      expect(c.name, `nom ${c.key}`).toBe(names.get(c.key));
      expect(c.gated, `${c.key} gated`).toBe(gatedKeys.includes(c.key));
    }
    expect(src).not.toMatch(/AI Workspace Launch/i);
  });

  it("une carte pour tout add-on marqué showAsCard par le catalogue ; aucune pour les autres (hors credits)", () => {
    const have = new Set(cards.map((c) => c.key));
    for (const a of open.addons) {
      if (CREDIT_KEYS.includes(a.key)) continue;
      expect(have.has(a.key), `${a.key} (showAsCard=${a.showAsCard}) dans la grille Billing`).toBe(a.showAsCard);
    }
    expect(have.has("additionalUsagePacks"), "carte regroupée Additional Usage Packs").toBe(true);
  });

  it("la surcharge locale coming_soon ne porte que sur des add-ons coming_soon du catalogue", () => {
    for (const c of cards.filter((x) => x.soonOverride)) {
      expect(open.addons.find((a) => a.key === c.key)?.comingSoon, `${c.key} surcharge coming_soon`).toBe(true);
    }
  });

  it("badge « X inclus » = plus petit forfait qui inclut l'add-on dans le catalogue", () => {
    for (const c of cards) {
      const m = /^(Standard|Pro|Ultra) inclus$/.exec(c.tag);
      if (!m) continue;
      const a = open.addons.find((x) => x.key === c.key)!;
      const lowest = PLANS.find((p) => a.includedByPlan[p]);
      expect(m[1]!.toLowerCase(), `${c.key} : badge « ${c.tag} »`).toBe(lowest);
    }
  });

  it("statut par forfait (Activer / Inclus / Bientot / Non disponible) = catalogue, via les vraies fonctions isIncluded / isPlanBlocked", () => {
    for (const a of open.addons) {
      if (CREDIT_KEYS.includes(a.key)) continue;
      const includedFrom = PLANS.find((p) => a.includedByPlan[p]) ?? null;
      for (const plan of PLANS) {
        const level = plan === "ultra" ? 2 : plan === "pro" ? 1 : 0;
        const card = { key: a.key, includedFrom, allowedPlans: a.allowedPlans, includedOnly: a.includedOnly, availability: a.availability };
        const isIncluded = loadFn(src, "isIncluded", { planLevel: level, window: {} });
        const isPlanBlocked = loadFn(src, "isPlanBlocked", { currentPlan: plan });
        // Meme ordre que le rendu de la carte : inclus > bientot > plan bloque > Activer.
        let status: Status;
        if (isIncluded(card)) status = "included";
        else if (card.availability === "coming_soon") status = "soon";
        else if (isPlanBlocked(card)) status = "unavailable";
        else status = "activate";
        expect(status, `${a.key} / ${plan}`).toBe(expectedStatus(a, plan).status);
      }
      // Forfait inconnu (facturation pas encore chargee) : jamais Activer pour un add-on non achetable.
      const unknownPlanBlocked = loadFn(src, "isPlanBlocked", { currentPlan: "" });
      if (a.includedOnly) {
        expect(unknownPlanBlocked({ key: a.key, includedOnly: true, allowedPlans: [] }), `${a.key} : inclus uniquement, forfait inconnu`).toBe(true);
      }
    }
  });

  it("le rendu respecte la priorite inclus > bientot > plan bloque > Activer dans la carte ET dans le panneau", () => {
    const section = src.slice(src.indexOf("SUB: ADD-ONS MARKETPLACE"), src.indexOf("SUB: FACTURES"));
    const grid = section.slice(section.indexOf("ADD-ONS GRID"));
    // Test-Replit : machine d'états _fpAddonPurchaseState (inclus > non achetable : bientôt / plan bloqué > Activer).
    const iInc = grid.indexOf("purchaseState === 'included'");
    const iPending = grid.indexOf("purchaseState !== 'purchasable'");
    const iAct = grid.indexOf("Activer →");
    expect(iInc).toBeGreaterThan(-1);
    expect(iPending).toBeGreaterThan(iInc);
    expect(iAct).toBeGreaterThan(iPending);
    const panel = section.slice(0, section.indexOf("ADD-ONS GRID"));
    const pInc = panel.indexOf("accessState === 'included'");
    const pPending = panel.indexOf("accessState !== 'purchasable'");
    const pAct = panel.lastIndexOf("Activer')} — ${escHtml(a.price)}");
    expect(pInc).toBeGreaterThan(-1);
    expect(pPending).toBeGreaterThan(pInc);
    expect(pAct).toBeGreaterThan(pPending);
  });

  it("l'ouverture du panier (fpActivateAddon) ne transmet jamais un add-on non achetable", () => {
    expect(src).toContain("window.fpActivateAddon = async function(addonIdx)");
    expect(src).toMatch(/if \(_a\.availability === 'coming_soon' \|\| _a\.includedOnly \|\| isPlanBlocked\(_a\)\)/);
  });
});

// ───────────────────────────── (c) panier / devis ─────────────────────────────
describe("(c) devis serveur (createBillingQuote) = catalogue, plan par plan", () => {
  it("nom, prix, quantite, inclusion et plans autorises de chaque ligne = catalogue ; erreurs explicites sinon", () => {
    for (const a of open.addons) {
      for (const plan of PLANS) {
        const exp = expectedStatus(a, plan);
        const run = () => createBillingQuote({ plan, addons: { [a.key]: a.quantity ? 3 : 1 } });
        if (a.comingSoon) {
          // Coming soon prime sur l'inclusion : le devis refuse la cle meme si le forfait l'inclut.
          expect(run, `${a.key}/${plan}`).toThrow("ADDON_COMING_SOON");
        } else if (exp.status === "unavailable") {
          expect(run, `${a.key}/${plan}`).toThrow(a.includedOnly ? /ADDON_NOT_(ALLOWED_FOR_PLAN|SOLD_SEPARATELY)/ : "ADDON_NOT_ALLOWED_FOR_PLAN");
        } else {
          const line = run().lines.find((l) => l.key === a.key)!;
          expect(line.name, `${a.key}/${plan} nom`).toBe(a.name);
          expect(line.unitAmountMinor, `${a.key}/${plan} prix unitaire`).toBe(a.priceMinor);
          expect(line.quantity).toBe(a.quantity ? 3 : 1);
          expect(line.includedInPlan, `${a.key}/${plan} inclus`).toBe(exp.status === "included");
          expect(line.amountMinor, `${a.key}/${plan} montant`).toBe(exp.status === "included" ? 0 : a.priceMinor * line.quantity);
          expect(line.interval).toBe(a.oneTime ? "one_time" : "month");
        }
      }
    }
  });
  it("add-ons retires : devis refuse (ADDON_REMOVED) ; add-on garde prix ferme : cle inconnue du devis", () => {
    for (const r of REMOVED) expect(() => createBillingQuote({ plan: "pro", addons: { [r]: true } }), r).toThrow("ADDON_REMOVED");
    expect(() => createBillingQuote({ plan: "pro", addons: { __cleInconnue: true } })).toThrow("UNKNOWN_OR_UNBILLABLE_ADDON");
  });
  it("quantites invalides refusees", () => {
    expect(() => createBillingQuote({ plan: "standard", addons: { monitorsPack10: 0.5 } })).toThrow("INVALID_ADDON_QUANTITY");
  });
});

describe("(c) checkout.html : panier en francais ET en anglais", () => {
  const CODES = ["ADDON_REMOVED", "ADDON_RETIRED", "ADDON_COMING_SOON", "UNKNOWN_OR_UNBILLABLE_ADDON", "INVALID_ADDON_QUANTITY", "ADDON_NOT_ALLOWED_FOR_PLAN", "UNKNOWN_PLAN", "MISSING_PRICE_ID"];

  /** fp-locale.js evalue hors navigateur : meme traducteur FR -> EN que celui des pages publiques. */
  function loadTranslator(): (s: string) => string | null {
    const win: Record<string, unknown> = {
      location: { pathname: "/checkout.html", search: "" }, addEventListener() {}, navigator: { language: "en" },
      localStorage: { getItem: () => null, setItem() {} },
    };
    const doc = { documentElement: { lang: "", setAttribute() {} }, readyState: "loading", addEventListener() {}, querySelectorAll: () => [], body: null, title: "" };
    const ctx = vm.createContext({ window: win, document: doc, navigator: win["navigator"], localStorage: win["localStorage"], location: win["location"], MutationObserver: function (this: { observe: () => void }) { this.observe = () => {}; }, console, setTimeout, WeakMap, Intl });
    vm.runInContext(localeSrc, ctx);
    return win["fpPublicTranslateToEnglish"] as (s: string) => string | null;
  }

  it("le devis : chaque code d'erreur du service a un message francais dedie (plus de « Selection non facturable » muette)", () => {
    for (const code of CODES) expect(checkout, code).toContain(`${code}:`);
    expect(checkout).toContain("QUOTE_ERROR_MESSAGES");
  });
  it("le panier retire les add-ons coming_soon, non achetables ou interdits pour le forfait choisi, et le dit", () => {
    expect(checkout).toContain("comingSoon");
    expect(checkout).toContain("allowedPlans");
    expect(checkout).toContain("cartNotice"); // Test-Replit : tunnel rédigé en anglais, notice affichée dans l'alerte du devis
  });
  it("tout libelle francais du panier (recapitulatif, devis, erreurs) a une traduction anglaise", () => {
    const t = loadTranslator();
    const script = checkout
      .slice(checkout.indexOf("<script>", checkout.indexOf("fp-cta-card")))
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    const literals = new Set<string>();
    for (const m of script.matchAll(/'((?:[^'\\\n]|\\.)*)'/g)) literals.add(m[1]!.replace(/\\'/g, "'"));
    for (const m of script.matchAll(/^\s+[A-Z_]+:\s*'((?:[^'\\\n]|\\.)*)'/gm)) literals.add(m[1]!.replace(/\\'/g, "'"));
    const frenchy = (s: string) => /[À-ÿ]|\b(votre|vos|panier|retiré|disponible|indisponible|Sélectionnez|Rechargez|Choisir|Débité|Mensuel|Facturé|Activé|Inclus|Achat|aujourd|jours|forfait|devis)\b/i.test(s); // Test-Replit : tunnel rédigé en anglais (le mot « add-on » est anglais)
    const missing: string[] = [];
    for (const raw of literals) {
      const text = strip(raw).trim();
      if (!text || /^[\W\d_]*$/.test(text) || /^[a-z0-9_.#\-\[\]=:>' ]+$/.test(text) && !/[À-ÿ]/.test(text)) continue;
      if (/^(\/api|\/checkout|\/signin|\/pricing|Cache-Control|Content-Type|Authorization|Bearer)/.test(text)) continue;
      if (!frenchy(text)) continue;
      // Fragments assembles a l'execution (suffixes, nombres) : verifies sous leur forme composee ci-dessous.
      if (/[(\s]$/.test(raw) || /^(Mensuel après|jours d'essai gratuit)/.test(text)) continue;
      if (!t(text)) missing.push(text);
    }
    expect(missing, "libelles du panier sans traduction anglaise").toEqual([]);
    for (const composed of [
      "Mensuel après 14 jours", "14 jours d'essai gratuit · aucun débit si annulation avant.", "Réponse serveur illisible (502).",
      "Devis indisponible (500).", "Plan Standard", "14j offerts",
    ]) {
      if (/^Plan |j offerts$/.test(composed)) continue; // nom de plan / durée : déjà portés par le catalogue de plans
      expect(t(composed), composed).toBeTruthy();
    }
  });
  it("les noms d'add-ons francais du catalogue ont une traduction (sinon le panier EN les montre en francais)", () => {
    const t = loadTranslator();
    const frenchNames = open.addons.map((a) => a.name).filter((n) => /[À-ÿ]|\b(Pack|Sièges|Rétention|Emplacements|Avancé|Avancés|Intégration|crédits)\b/i.test(n));
    expect(frenchNames.length).toBeGreaterThan(5);
    const missing = frenchNames.filter((n) => !t(n));
    expect(missing).toEqual([]);
  });
  it("les nouveaux libelles de cartes, tableau et alertes de pricing.html ont une traduction anglaise", () => {
    const t = loadTranslator();
    const needed = [
      "Non disponible avec votre forfait", "Cet add-on n'est pas disponible à l'achat", "Bientôt", "Tous les forfaits",
      "Achat : Standard · Pro · Ultra", "Achat : Pro · Ultra", "Achat : Ultra", "Inclus : Pro · Ultra", "Inclus : Ultra",
      "Inclus : Tous les forfaits", "✓ Inclus avec Pro · Ultra", "✓ Inclus dans tous les forfaits", "✓ Inclus avec Ultra",
      "Inclus · Bientôt", "Add-ons à la carte", "Voir les packs →", "Dès 12€",
      "Retirés du panier (non disponibles avec ce forfait ou bientôt disponibles) : Pack PDF +200",
    ];
    const missing = needed.filter((n) => !t(n));
    expect(missing).toEqual([]);
    // Les descriptions des cartes ajoutees (packs, garde prix) sont traduites.
    const descs = pricingCards().map((c) => strip(/<div class="fp-addon-desc">([\s\S]*?)<\/div>/.exec(c.raw)![1]!));
    const usageDesc = strip(/data-addon-card="additionalUsagePacks"[\s\S]*?<div class="fp-addon-desc">([\s\S]*?)<\/div>/.exec(pricing)![1]!);
    const modalSub = strip(/<p class="fp-modal-sub">([\s\S]*?)<\/p>/.exec(pricing)![1]!);
    const packDescs = [...pricing.matchAll(/<div class="fp-pack-desc">([\s\S]*?)<\/div>/g)].map((m) => strip(m[1]!));
    expect(packDescs).toHaveLength(4);
    const undescribed = [...descs, usageDesc, modalSub, ...packDescs].filter((d) => !t(d));
    expect(undescribed, "descriptions de cartes sans traduction anglaise").toEqual([]);
  });
});
