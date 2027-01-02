/**
 * Revenue Leak — aucune requete /api/revenue-leak tant que les droits ne sont pas connus, ni quand l'add-on
 * est inactif (le serveur repond 402 : le 402 au chargement du tableau de bord est un defaut d'interface).
 *
 * Le vrai code servi (artifacts/flowpoint-export/dashboard.js) est extrait et execute avec node:vm, un apiFetch
 * espion et des droits simules — meme approche que ai-analytics-panels-v1.test.ts. Sont couverts : la garde du
 * Promise.all de loadData(), le client FP_REVENUE_LEAK_API (load / detect / resolve), le rechargement des
 * panneaux lies au site actif, et le rendu verrouille.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

const SERVED = resolve(process.cwd(), "../flowpoint-export/dashboard.js");
const src = readFileSync(SERVED, "utf8");

function between(from: string, to: string): string {
  const a = src.indexOf(from);
  expect(a, `marqueur introuvable : ${from}`).toBeGreaterThan(-1);
  const b = src.indexOf(to, a + from.length);
  expect(b, `marqueur introuvable : ${to}`).toBeGreaterThan(a);
  return src.slice(a, b);
}

// Helpers partages (site actif, droits add-on, carte verrouillee, fpWhenMeReady, panneaux du site actif).
const helperBlock = between("// SITE ACTIF + DROITS ADD-ON", "window.FP_GBP_POSTS_API = {");
// Client Revenue Leak reellement servi.
const revenueLeakBlock = between("// FP REVENUE LEAK API", "// FP FORECAST API");

/** Expression Revenue Leak telle qu'elle figure dans le Promise.all de loadData(). */
function loadDataRevenueLeakExpression(): string {
  const needle = "? apiFetch('/api/revenue-leak') : Promise.resolve(null))";
  const at = src.indexOf(needle);
  expect(at, "la branche Revenue Leak de loadData() est introuvable").toBeGreaterThan(-1);
  const a = src.lastIndexOf("\n    (", at);
  expect(a).toBeGreaterThan(-1);
  const b = src.indexOf("\n    apiFetch('/api/review-intelligence')", at);
  expect(b).toBeGreaterThan(a);
  return src.slice(a, b).trim().replace(/,$/, "");
}

/** Garde add-on du panneau « revenue-leak » telle qu'elle figure dans le rendu. */
function renderGuard(): string {
  const m = src.match(/if \(!fpAddonEntitled\('revenueLeak'\)\) return fpAddonLockedCard\('revenueLeak'[^\n]*/);
  expect(m, "la garde de rendu Revenue Leak est introuvable").toBeTruthy();
  return (m as RegExpMatchArray)[0];
}

type Api = {
  fpAddonEntitled: (k: string) => boolean;
  fpActiveSiteUrl: () => string;
  renderRevenueLeakPanel: () => string;
  loadDataRevenueLeak: () => Promise<unknown>;
  fpReloadSiteScopedPanels: () => Promise<void>;
};

function build(me: unknown, opts: { sites?: string[] } = {}) {
  const calls: string[] = [];
  const timers: Array<() => void> = [];
  const store: Record<string, string> = {};
  const state: Record<string, unknown> = { me };
  const win: Record<string, unknown> = {
    STATE: state,
    FP_DATA: {},
    FP_SITES: {
      list: (opts.sites || []).map((siteUrl) => ({ siteUrl })),
      loaded: true, loading: false, error: null, snippet: null,
    },
    // Autres add-ons du rechargement « site actif » : doublures, ce correctif ne les touche pas.
    FP_BEHAVIORAL_API: { load: async () => { calls.push("/api/behavioral"); } },
    FP_CRO_API: { load: async () => { calls.push("/api/cro"); } },
  };
  const ctx = vm.createContext({
    window: win, STATE: state, document: { getElementById: () => null },
    fpT: (s: string, v?: Record<string, unknown>) => s.replace(/\{(\w+)\}/g, (_m, k) => String(v?.[k] ?? "")),
    escHtml: (s: unknown) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"),
    getLocale: () => "fr", render: () => {}, showToast: () => {}, navigate: () => {}, navigateSub: () => {},
    fpTenantRead: (k: string, d: string) => store[k] ?? d,
    fpTenantWrite: (k: string, v: string) => { store[k] = v; },
    fpAddonPriceLabel: () => "29€/mois",
    apiFetch: async (url: string) => {
      calls.push(String(url));
      return { ok: true, opportunities: [{ id: "leak-1" }], summary: { total: 1 }, windowDays: 30 };
    },
    setTimeout: (fn: () => void) => { timers.push(fn); return timers.length; },
    console: { warn: () => {}, log: () => {}, error: () => {} },
  });

  vm.runInContext(
    `${helperBlock}\n${revenueLeakBlock}\n` +
      `function renderRevenueLeakPanel() { ${renderGuard()} return 'PANEL'; }\n` +
      `function loadDataRevenueLeak() { return ${loadDataRevenueLeakExpression()}; }\n` +
      "this.api = { fpAddonEntitled, fpActiveSiteUrl, renderRevenueLeakPanel, loadDataRevenueLeak," +
      " fpReloadSiteScopedPanels: window.fpReloadSiteScopedPanels };",
    ctx,
  );

  /** Vide la file des setTimeout (fpWhenMeReady) en laissant les microtaches s'executer. */
  const flush = async (rounds = 400) => {
    for (let i = 0; i < rounds; i++) {
      const fn = timers.shift();
      if (!fn) break;
      fn();
      await Promise.resolve();
      await Promise.resolve();
    }
    await Promise.resolve();
  };

  return {
    calls,
    leakCalls: () => calls.filter((u) => u.includes("/api/revenue-leak")),
    state, win, flush,
    rl: win.FP_REVENUE_LEAK_API as { load: (s?: string) => Promise<void>; detect: (s: string) => Promise<void>; resolve: (id: string, b?: unknown) => Promise<void> },
    api: (ctx as unknown as { api: Api }).api,
  };
}

describe("Revenue Leak — pas de 402 quand l'add-on est inactif (dashboard servi)", () => {
  it("droits en attente : aucun appel /api/revenue-leak, y compris en chargements concurrents", async () => {
    const t = build(null, { sites: ["https://shop.test"] });
    await Promise.all([
      t.rl.load(),
      t.rl.load("https://shop.test"),
      t.api.loadDataRevenueLeak(),
      t.api.fpReloadSiteScopedPanels(),
    ]);
    await t.flush();
    expect(t.leakCalls()).toEqual([]);
  });

  it("droits connus sans addons exploitables : aucun appel /api/revenue-leak", async () => {
    for (const me of [{}, { addons: null }, { addons: undefined }]) {
      const t = build(me, { sites: ["https://shop.test"] });
      await Promise.all([t.rl.load(), t.api.loadDataRevenueLeak(), t.api.fpReloadSiteScopedPanels()]);
      await t.flush();
      expect(t.leakCalls(), JSON.stringify(me)).toEqual([]);
    }
  });

  it("add-on inactif (addons vide ou revenueLeak=false) : aucun appel et rendu verrouille", async () => {
    for (const addons of [{}, { revenueLeak: false }, { behavioralAI: true }]) {
      const t = build({ addons }, { sites: ["https://shop.test"] });
      await Promise.all([t.rl.load(), t.api.loadDataRevenueLeak(), t.api.fpReloadSiteScopedPanels()]);
      await t.rl.detect("https://shop.test");
      await t.rl.resolve("leak-1");
      await t.flush();
      expect(t.leakCalls(), JSON.stringify(addons)).toEqual([]);
      expect(t.api.fpAddonEntitled("revenueLeak")).toBe(false);
      expect(t.api.renderRevenueLeakPanel()).toContain('data-addon-locked="revenueLeak"');
    }
  });

  it("add-on actif : chargement normal, site actif conserve, FP_DATA.revenueLeak alimente, pas de carte verrouillee", async () => {
    const t = build({ addons: { revenueLeak: true } }, { sites: ["https://shop.test"] });
    await t.rl.load();
    await t.flush();
    expect(t.leakCalls()).toEqual(["/api/revenue-leak?siteUrl=https%3A%2F%2Fshop.test"]);
    expect(t.api.fpActiveSiteUrl()).toBe("https://shop.test");
    const data = (t.win.FP_DATA as { revenueLeak?: Record<string, unknown> }).revenueLeak;
    expect(data?._fromRealData).toBe(true);
    expect(data?.opportunities).toEqual([{ id: "leak-1" }]);
    expect(t.api.renderRevenueLeakPanel()).toBe("PANEL");
  });

  it("add-on actif : loadData() et le rechargement du site actif appellent bien la route", async () => {
    const t = build({ addons: { revenueLeak: true } }, { sites: ["https://shop.test"] });
    await t.api.loadDataRevenueLeak();
    expect(t.leakCalls()).toEqual(["/api/revenue-leak"]);
    await t.api.fpReloadSiteScopedPanels();
    await t.flush();
    expect(t.leakCalls()).toEqual(["/api/revenue-leak", "/api/revenue-leak?siteUrl=https%3A%2F%2Fshop.test"]);
  });

  it("droits recus apres coup : le chargement differe s'execute une seule fois avec le site actif", async () => {
    const t = build(null, { sites: ["https://shop.test"] });
    await Promise.all([t.rl.load(), t.rl.load()]);
    await Promise.resolve();
    expect(t.leakCalls()).toEqual([]);

    // /api/me repond : les droits deviennent connus, le chargement autorise part alors seulement.
    (t.state as { me: unknown }).me = { addons: { revenueLeak: true } };
    await t.flush();
    expect(t.leakCalls()).toEqual(["/api/revenue-leak?siteUrl=https%3A%2F%2Fshop.test"]);
    expect((t.win.FP_DATA as { revenueLeak?: Record<string, unknown> }).revenueLeak?._fromRealData).toBe(true);
  });

  it("detect / resolve : aucune requete tant que le droit n'est pas confirme", async () => {
    const pending = build(null, { sites: ["https://shop.test"] });
    await pending.rl.detect("https://shop.test");
    await pending.rl.resolve("leak-1");
    await pending.flush();
    expect(pending.leakCalls()).toEqual([]);

    const entitled = build({ addons: { revenueLeak: true } }, { sites: ["https://shop.test"] });
    await entitled.rl.detect("https://shop.test");
    expect(entitled.leakCalls()).toEqual(["/api/revenue-leak/detect"]);
  });
});
