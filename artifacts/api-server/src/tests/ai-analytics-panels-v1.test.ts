/**
 * Lot V1 (IA & analytics) — panneaux du tableau de bord : droits add-on, site actif, etats honnetes.
 * Les helpers (verrou add-on, site actif, carte snippet Behavioral AI, bouton de prevision) sont extraits du vrai
 * dashboard.js et executes avec des doublures minimales ; les deux copies (source + servie) sont verifiees.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

const files = {
  source: resolve(process.cwd(), "../../src/frontend/dashboard.js"),
  served: resolve(process.cwd(), "../flowpoint-export/dashboard.js"),
} as const;
const pricing = readFileSync(resolve(process.cwd(), "../flowpoint-export/pricing.html"), "utf8");

function helperBlock(src: string): string {
  const a = src.indexOf("// SITE ACTIF + DROITS ADD-ON");
  const b = src.indexOf("window.FP_GBP_POSTS_API = {", a);
  expect(a).toBeGreaterThan(-1);
  expect(b).toBeGreaterThan(a);
  return src.slice(a, b);
}

function load(src: string, state: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const store: Record<string, string> = {};
  const win: Record<string, unknown> = { STATE: state, FP_DATA: {} };
  const ctx = vm.createContext({
    window: win, STATE: state, document: { getElementById: () => null },
    fpT: (s: string, v?: Record<string, unknown>) => s.replace(/\{(\w+)\}/g, (_m, k) => String(v?.[k] ?? "")),
    escHtml: (s: unknown) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"),
    getLocale: () => "fr", render: () => {}, showToast: () => {}, navigate: () => {}, navigateSub: () => {},
    fpTenantRead: (k: string, d: string) => store[k] ?? d, fpTenantWrite: (k: string, v: string) => { store[k] = v; },
    fpAddonPriceLabel: (k: string) => (k === "behavioralAI" ? "34€/mois" : ""),
    apiFetch: async () => ({ sites: [] }), setTimeout: () => 0, console,
    ...extra,
  });
  vm.runInContext(helperBlock(src) + "\nthis.api = { fpAddonEntitled, fpAddonLockedCard, fpActiveSiteUrl, fpRenderBehaviorSetupCard, fpForecastGenerateButton, fpGbpPostsEntitled, fpWhenMeReady };", ctx);
  return { api: (ctx as unknown as { api: Record<string, (...a: unknown[]) => unknown> }).api, win, store };
}

describe.each(Object.entries(files))("Lot V1 — %s", (_name, path) => {
  const src = readFileSync(path, "utf8");

  it("droit add-on cote interface = me.addons ; inconnu tant que /api/me n'est pas charge", () => {
    expect(load(src, {}).api.fpAddonEntitled("aiCro")).toBe(true);
    expect(load(src, { me: { addons: { aiCro: true } } }).api.fpAddonEntitled("aiCro")).toBe(true);
    expect(load(src, { me: { addons: { aiCro: true } } }).api.fpAddonEntitled("revenueLeak")).toBe(false);
  });

  it("carte verrouillee : prix du catalogue, CTA vers les add-ons, jamais de CTA pour « bientot »", () => {
    const { api } = load(src, { me: { addons: {} } });
    const html = String(api.fpAddonLockedCard("behavioralAI", "Behavioral AI", { includedUltra: true }));
    expect(html).toContain('data-addon-locked="behavioralAI"');
    expect(html).toContain("34€/mois");
    expect(html).toContain("navigate('billing')");
    expect(html).toContain("Inclus dans le forfait Ultra");
    const soon = String(api.fpAddonLockedCard("aiGbpPosting", "AI GBP Posting", { comingSoon: true }));
    expect(soon).not.toContain("<button");
  });

  it("site actif : preference enregistree si elle existe, sinon le premier site enregistre, sinon vide", () => {
    const empty = load(src, { me: { addons: {} } });
    expect(empty.api.fpActiveSiteUrl()).toBe("");
    const two = load(src, { me: { addons: {} } });
    (two.win.FP_SITES as { list: unknown[] }).list = [{ siteUrl: "https://a.test" }, { siteUrl: "https://b.test" }];
    expect(two.api.fpActiveSiteUrl()).toBe("https://a.test");
    two.store["fp:active-site"] = "https://b.test";
    expect(two.api.fpActiveSiteUrl()).toBe("https://b.test");
    two.store["fp:active-site"] = "https://inconnu.test"; // jamais un site non enregistre
    expect(two.api.fpActiveSiteUrl()).toBe("https://a.test");
  });

  it("carte Behavioral AI : etat vide honnete, saisie reservee aux roles d'ecriture, snippet echappe", () => {
    const owner = load(src, { me: { role: "owner", addons: { behavioralAI: true } } });
    (owner.win.FP_SITES as Record<string, unknown>).loaded = true;
    const emptyHtml = String(owner.api.fpRenderBehaviorSetupCard());
    expect(emptyHtml).toContain("Aucun site suivi");
    expect(emptyHtml).toContain('id="fp-beh-snippet-btn"');

    const viewer = load(src, { me: { role: "viewer", addons: { behavioralAI: true } } });
    (viewer.win.FP_SITES as Record<string, unknown>).loaded = true;
    const viewerHtml = String(viewer.api.fpRenderBehaviorSetupCard());
    expect(viewerHtml).not.toContain('id="fp-beh-snippet-btn"');
    expect(viewerHtml).toContain("Seuls les propriétaires");

    const withSnippet = load(src, { me: { role: "owner", addons: { behavioralAI: true } } });
    Object.assign(withSnippet.win.FP_SITES as Record<string, unknown>, {
      loaded: true, list: [{ siteUrl: "https://shop.test", totalEvents: 0 }],
      snippet: { siteUrl: "https://shop.test", code: "<script>x</script>" },
    });
    const html = String(withSnippet.api.fpRenderBehaviorSetupCard());
    expect(html).toContain("&lt;script&gt;x&lt;/script&gt;");
    expect(html).not.toContain("<script>x</script>");
    expect(html).toContain("&lt;/body&gt;"); // l'instruction ne doit pas fermer la page
    expect(html).toContain("Aucun événement reçu");
  });

  it("bouton de prevision : lecture seule et GSC absent => desactive ; site GSC actif => appel avec ce site", () => {
    const noGsc = load(src, { me: { role: "owner" }, gsc: { connected: false } });
    expect(String(noGsc.api.fpForecastGenerateButton())).toContain("disabled");
    expect(String(load(src, { me: { role: "viewer" }, gsc: { connected: true, activeSite: "https://a.test/" } }).api.fpForecastGenerateButton())).toBe("");
    const ok = String(load(src, { me: { role: "member" }, gsc: { connected: true, activeSite: "https://a.test/" } }).api.fpForecastGenerateButton());
    expect(ok).toContain("FP_FORECAST_API.generate(");
    expect(ok).toContain("https://a.test/");
    expect(ok).not.toContain("disabled");
  });

  it("posts GBP : aucun appel sans add-on ni forfait Pro (pas de 402/403 en console)", () => {
    expect(load(src, { me: { plan: "Pro", addons: { aiGbpPosting: true } } }).api.fpGbpPostsEntitled()).toBe(true);
    expect(load(src, { me: { plan: "Pro", addons: {} } }).api.fpGbpPostsEntitled()).toBe(false);
    expect(load(src, { me: { plan: "Standard", addons: { aiGbpPosting: true } } }).api.fpGbpPostsEntitled()).toBe(false);
  });

  it("panneaux : verrou en tete, plus aucune donnee CRO synthetique, plus d'ancre « site actif » jamais renseignee", () => {
    expect(src).toContain("if (!fpAddonEntitled('revenueLeak')) return fpAddonLockedCard('revenueLeak'");
    expect(src).toContain("if (!fpAddonEntitled('aiCro')) return fpAddonLockedCard('aiCro'");
    expect(src).toContain("if (!fpAddonEntitled('behavioralAI')) return fpAddonLockedCard('behavioralAI'");
    expect(src).toContain("if (!_fcEntitled) return fpAddonLockedCard('aiForecasting'");
    expect(src).not.toContain("populated from audits + monitors when no CRO API is connected");
    expect(src).not.toContain("Les sites avec avis visibles en above-the-fold convertissent");
    expect(src).not.toContain("window.FP_DATA?.activeSite || STATE.me?.org?.website");
    expect(src).not.toContain("window.FP_REVENUE_LEAK_API.detect(window.FP_DATA?.activeSite)");
  });

  it("cartes add-on : aucune promesse non livree (heatmaps, replay, ML, +42 %, ±8 %)", () => {
    for (const bad of ["+42% engagement GBP", "+28% taux conversion", "Session replay anonymisé", "Heatmaps clics/scroll", "précision ±8%", "Modèle ML entraîné", "Quick wins classés par impact €"]) {
      expect(src, bad).not.toContain(bad);
    }
    for (const key of ["aiGbpPosting", "aiExecutiveReport", "behavioralAI", "revenueLeak", "aiCro", "aiForecasting"]) {
      expect(src).toContain(`{ key:'${key}', openFn:`);
    }
  });

  it("bandeau GBP lisible et recommandation add-on non codee en dur", () => {
    expect(src).not.toContain("font-weight:800;color:#fff;margin-bottom:6px\">Connectez votre Google Business Profile");
    expect(src).not.toContain("Recommandation IA : <strong>AI Forecasting Engine</strong>");
  });
});

describe("Lot V1 — copies et page tarifs", () => {
  it("le bloc d'aide est identique dans les deux dashboards", () => {
    expect(helperBlock(readFileSync(files.source, "utf8"))).toBe(helperBlock(readFileSync(files.served, "utf8")));
  });

  it("pricing.html : AI GBP Posting n'est pas achetable (vente fermee) ; Behavioral AI affiche 34 €", () => {
    expect(pricing).not.toContain("addToCart(this,'aiGbpPosting'");
    const beh = pricing.slice(pricing.indexOf('fp-addon-name">Behavioral AI'), pricing.indexOf("addToCart(this,'behavioralAI'"));
    expect(beh).toContain('fp-addon-price">34€<');
  });
});
