/**
 * Lot V2 (SEO data) : panneaux Keyword Domination Engine, Advanced SEO Lab, Backlink Intelligence,
 * AI Market Intelligence. Verifie, sur les DEUX copies de dashboard.js, que les routes de panneaux sont
 * branchees, que les cartes ouvrent un panneau, que le bouton « Créer mission » n'est plus mort, et que
 * les revendications marketing non implementees ont disparu. Le rendu des panneaux est execute avec un DOM minimal.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const read = (p: string) => readFileSync(resolve(process.cwd(), p), "utf8");
const DASHBOARDS: Record<string, string> = {
  "src/frontend/dashboard.js": read("../../src/frontend/dashboard.js"),
  "artifacts/flowpoint-export/dashboard.js": read("../flowpoint-export/dashboard.js"),
};
const ADDON_JS = read("../flowpoint-export/seo-data-addons.js");
const HTML = read("../flowpoint-export/dashboard.html");

describe.each(Object.entries(DASHBOARDS))("%s", (_n, src) => {
  it("branche les trois routes de panneau et leur ouverture depuis la carte add-on", () => {
    for (const route of ["keyword-domination", "advanced-seo-lab", "backlink-intelligence"]) {
      expect(src).toContain(`'${route}'`);
    }
    for (const fn of ["fpOpenKeywordDomination", "fpOpenAdvancedSeoLab", "fpOpenBacklinkIntelligence", "fpOpenMarketIntelligence"]) {
      expect(src).toContain(`window.${fn} = function`);
      // Advanced SEO Lab et Backlink Intelligence sont des fonctionnalités incluses sans carte commerciale
      // (catalogue à 32 cartes) : leur panneau reste ouvrable (route + fonction), mais plus depuis une carte.
      if (fn === "fpOpenAdvancedSeoLab" || fn === "fpOpenBacklinkIntelligence") expect(src).not.toContain(`openFn:'${fn}'`);
      else expect(src).toContain(`openFn:'${fn}'`);
    }
  });
  it("un add-on inclus garde un bouton Ouvrir", () => {
    expect(src).toMatch(/a\.openFn \? `<button[^`]*Ouvrir[^`]*` : ''\) \+ `<button[^`]*Déjà inclus/);
  });
  it("Market Intelligence : plus de bouton mort ni d'etat « analyse en cours » trompeur", () => {
    const mi = src.slice(src.indexOf("function renderMarketIntelligence"), src.indexOf("RENDER: PERMISSIONS"));
    expect(mi).not.toContain("onclick=\"_fpMQ(o.title");
    expect(mi).not.toContain("Analyse du marché en cours");
    expect(src).toContain("window.fpMiGenerateReport");
    expect(src).toContain("data-fp-state=\"locked\"");
  });
  it("revendications non implementees retirees des cartes", () => {
    for (const claim of ["+40% couverture sémantique", "Gap analysis vs top 10 SERP", "Détection liens toxiques automatique", "Newsletter IA hebdomadaire secteur", "Veille concurrentielle IA 24/7", "Alertes volatilité algo Google"]) {
      expect(src).not.toContain(claim);
    }
  });
  it("ne modifie ni nom ni statut des add-ons du lot", () => {
    for (const name of ["Keyword Domination Engine", "AI Market Intelligence"]) {
      expect(src).toContain(`name:'${name}'`);
    }
    // Inclusions seules : pas de carte commerciale, mais clé, garde et panneau conservés.
    for (const name of ["Advanced SEO Lab", "Backlink Intelligence"]) {
      expect(src).not.toContain(`name:'${name}'`);
    }
    expect(src).toContain("window.navigate('advanced-seo-lab')");
    expect(src).toContain("window.navigate('backlink-intelligence')");
  });
});

describe("seo-data-addons.js", () => {
  it("est charge par dashboard.html", () => {
    expect(HTML).toContain("seo-data-addons.js");
  });

  function run(apiAction: (m: string, p: string, b?: unknown) => Promise<unknown>) {
    const nodes: Record<string, { innerHTML: string }> = {};
    const win: Record<string, unknown> = { apiAction, navigate: () => {}, fpT: (v: string) => v, STATE: { audits: [], me: {} } };
    new Function("window", ADDON_JS)(win);
    const body = { innerHTML: "", setAttribute() {}, querySelector: () => null, querySelectorAll: () => [] };
    const root = {
      set innerHTML(v: string) { (root as { _h: string })._h = v; },
      get innerHTML() { return (root as { _h: string })._h; },
      _h: "",
      querySelector: (sel: string) => (sel === "[data-fp-body]" ? body : null),
    };
    void nodes;
    return { win: win as { FP_ADDON_RENDERERS: Record<string, (r: unknown) => Promise<void>> }, root, body };
  }

  it("Keyword Domination : etat verrouille FR sur 402 (jamais le message anglais brut)", async () => {
    const { win, root, body } = run(async () => { throw Object.assign(new Error("Keyword Domination Engine requires an active add-on subscription."), { status: 402, code: "ADDON_REQUIRED" }); });
    await win.FP_ADDON_RENDERERS.keywordDomination(root);
    expect(body.innerHTML).toContain("Add-on non activé");
    expect(body.innerHTML).not.toContain("requires an active");
  });

  it("Keyword Domination : etat vide honnete sans mot-cle suivi", async () => {
    const { win, root, body } = run(async () => ({ summary: { tracked: 0 }, opportunities: [], atRisk: [] }));
    await win.FP_ADDON_RENDERERS.keywordDomination(root);
    expect(body.innerHTML).toContain("Aucun mot-clé suivi");
  });

  it("Keyword Domination : difficulte inconnue affichee « — » et echappement HTML", async () => {
    const { win, root, body } = run(async () => ({
      summary: { tracked: 1, top3: 0, strikingDistance: 1, atRisk: 0 },
      opportunities: [{ keyword: "<img src=x onerror=1>", position: 5, change: 1, searchVolume: 100, difficulty: null, difficultyKnown: false, priorityScore: 40 }],
      atRisk: [],
    }));
    await win.FP_ADDON_RENDERERS.keywordDomination(root);
    expect(body.innerHTML).not.toContain("<img src=x");
    expect(body.innerHTML).toContain("&lt;img");
    expect(body.innerHTML).toContain("<td>—</td>");
  });
});
