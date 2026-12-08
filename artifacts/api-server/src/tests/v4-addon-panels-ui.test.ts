/**
 * Lot V4 (8 add-ons de remplacement) : garde d'acces des panneaux, cache d'ecriture et etats honnetes.
 * Les deux copies de dashboard.js (artifacts/flowpoint-export et src/frontend) doivent rester alignees sur ces
 * comportements. Aucun navigateur, aucun appel reseau : les fonctions extraites sont executees dans un bac a sable.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

const exportDir = resolve(process.cwd(), "../flowpoint-export");
const copies = {
  "artifacts/flowpoint-export/dashboard.js": readFileSync(resolve(exportDir, "dashboard.js"), "utf8"),
  "src/frontend/dashboard.js": readFileSync(resolve(process.cwd(), "../../src/frontend/dashboard.js"), "utf8"),
};
const panel = (name: string) => readFileSync(resolve(exportDir, `${name}-addon.js`), "utf8");

const KEYS: Array<[string, string]> = [
  ["gbp-performance-leads", "gbpPerformanceLeads"],
  ["local-presence-optimizer", "localPresenceOptimizer"],
  ["local-landing-opportunities", "localLandingOpportunities"],
  ["conversion-opportunity-engine", "conversionOpportunityEngine"],
  ["seo-change-impact", "seoChangeImpact"],
  ["agency-portfolio-priorities", "agencyPortfolioPriorities"],
  ["technical-seo-fix-verification", "technicalSeoFixVerification"],
  ["organic-campaign-tracker", "organicCampaignTracker"],
];

function extractGate(source: string): string {
  const start = source.indexOf("window.fpAddonGate = function(root, key) {");
  expect(start).toBeGreaterThan(-1);
  const end = source.indexOf("\n};\n", start);
  return source.slice(start, end + 4);
}

class FakeRoot {
  innerHTML = "";
  private handlers: Record<string, () => void> = {};
  querySelector(selector: string) {
    const has = this.innerHTML.includes(selector.replace(/^\[|\]$/g, ""));
    return has ? { addEventListener: (_: string, fn: () => void) => { this.handlers[selector] = fn; } } : null;
  }
  click(selector: string) { this.handlers[selector]?.(); }
}

function runGate(source: string, state: Record<string, unknown>, key: string) {
  const calls: unknown[][] = [];
  const sandbox: Record<string, unknown> = {
    window: {} as Record<string, unknown>,
    STATE: state,
    fpT: (value: string) => value,
    escHtml: (value: string) => String(value).replace(/[&<>"']/g, "_"),
    navigate: (...args: unknown[]) => { calls.push(args); },
  };
  (sandbox["window"] as Record<string, unknown>)["__x"] = 1;
  runInNewContext(extractGate(source).replace("window.fpAddonGate", "globalThis.fpAddonGate"), sandbox);
  const root = new FakeRoot();
  const allowed = (sandbox["fpAddonGate"] as (r: unknown, k: string) => boolean)(root, key);
  return { allowed, root, calls };
}

describe.each(Object.entries(copies))("garde d'acces des panneaux V4 (%s)", (_name, source) => {
  it("branche la garde sur les 8 routes d'add-on", () => {
    for (const [slug, key] of KEYS) {
      expect(source).toMatch(new RegExp(`getElementById\\('fp-addon-${slug}'\\);\\s+const renderAddon = window\\.FP_ADDON_RENDERERS\\?\\.${key};\\s+if \\(root && renderAddon && window\\.fpAddonGate\\(root, '${key}'\\)\\) renderAddon\\(root\\);`));
    }
  });

  it("laisse passer un add-on actif et n'appelle jamais l'API pour un add-on inactif", () => {
    const active = runGate(source, { me: { plan: "pro", addons: { seoChangeImpact: true } } }, "seoChangeImpact");
    expect(active.allowed).toBe(true);
    expect(active.root.innerHTML).toBe("");
    const locked = runGate(source, {
      me: { plan: "pro", addons: {} },
      billingCatalog: { addonsByKey: { seoChangeImpact: { name: "SEO Change Impact", priceMinor: 1500, allowedPlans: ["standard", "pro", "ultra"] } } },
    }, "seoChangeImpact");
    expect(locked.allowed).toBe(false);
    expect(locked.root.innerHTML).toContain("SEO Change Impact");
    expect(locked.root.innerHTML).toContain("15 €/mois");
    expect(locked.root.innerHTML).toContain("data-fp-addon-lock-cta");
    locked.root.click("[data-fp-addon-lock-cta]");
    expect(locked.calls).toEqual([["billing", "addons"]]);
  });

  it("n'affiche pas de prix ni d'achat quand le forfait n'est pas autorisé (Local Presence sur Standard)", () => {
    const blocked = runGate(source, {
      me: { plan: "standard", addons: {} },
      billingCatalog: { addonsByKey: { localPresenceOptimizer: { name: "Local Presence Optimizer", priceMinor: 900, allowedPlans: ["pro", "ultra"] } } },
    }, "localPresenceOptimizer");
    expect(blocked.allowed).toBe(false);
    expect(blocked.root.innerHTML).toContain("pas disponible avec votre forfait");
    expect(blocked.root.innerHTML).not.toContain("data-fp-addon-lock-cta");
    expect(blocked.root.innerHTML).not.toContain("9 €/mois");
  });

  it("dit que l'add-on n'est pas ouvert à la vente quand le catalogue ne le publie pas", () => {
    const missing = runGate(source, { me: { plan: "pro", addons: {} }, billingCatalog: { addonsByKey: {} } }, "gbpPerformanceLeads");
    expect(missing.allowed).toBe(false);
    expect(missing.root.innerHTML).toContain("pas encore ouvert à la vente");
    expect(missing.root.innerHTML).not.toContain("data-fp-addon-lock-cta");
  });

  it("invalide le cache de lecture après une écriture et ne rejoue pas les erreurs 4xx", () => {
    expect(source).toContain("force: options.force === true");
    expect(source).toMatch(/_fpDeleteApiCachePath\(_base\);\s+_fpDeleteApiCachePath\(_base\.replace\(/);
    expect(source).toContain("if (e && e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429) break;");
  });
});

describe("panneaux V4 : états honnêtes", () => {
  it("les deux copies de dashboard.js portent la même garde", () => {
    const [a, b] = Object.values(copies).map(extractGate);
    expect(a).toBe(b);
  });

  it("aucun panneau n'affiche un message serveur brut ni un bouton Réessayer pour un 402", () => {
    for (const [slug] of KEYS) {
      const source = panel(slug);
      expect(source).not.toMatch(/String\(error\?\.message \|\| t\(/);
      expect(source).toContain("402");
    }
  });

  it("Conversion Opportunity Engine distingue GA4 non connecté et Organic Campaign Tracker GSC non connecté", () => {
    expect(panel("conversion-opportunity-engine")).toContain('data.state === "ga4_not_connected"');
    expect(panel("organic-campaign-tracker")).toContain('data.state === "gsc_not_connected"');
    expect(panel("gbp-performance-leads")).toContain("data-gpl-connect");
  });

  it("Agency Portfolio et SEO Change Impact n'appellent plus « critiques » un total agrégé de problèmes", () => {
    expect(panel("agency-portfolio-priorities")).not.toContain("problèmes critiques");
    expect(panel("seo-change-impact")).not.toContain("Problèmes critiques");
  });
});
