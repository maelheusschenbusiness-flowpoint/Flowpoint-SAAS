/**
 * Local Domination Maps : aucune requete /api/local-maps* tant que les droits (me.addons) ne sont pas
 * connus, et aucune requete du tout lorsque l'add-on est inactif — le serveur repondrait 402 et le
 * tableau de bord afficherait une erreur au lieu de son etat « verrouille ».
 *
 * Le vrai code du tableau de bord servi (artifacts/flowpoint-export/dashboard.js) est execute dans un
 * bac a sable (aucun navigateur, aucun reseau) avec apiFetch simule et temporisateurs controles, sur
 * le modele de crm-hub-ui.test.ts. Trois cas : droits en attente, add-on inactif, add-on actif.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

const dashboard = readFileSync(resolve(process.cwd(), "../flowpoint-export/dashboard.js"), "utf8");

function slice(from: string, to: string, offset = 0): string {
  const a = dashboard.indexOf(from);
  expect(a, from).toBeGreaterThan(-1);
  const b = dashboard.indexOf(to, a + from.length);
  expect(b, to).toBeGreaterThan(a);
  return dashboard.slice(a, b + offset);
}

const autoLoadSource = slice("(function _autoLoadGoogleIntegrations() {", "\n})();", "\n})();".length);
const localMapsApiSource = slice("window.FP_LOCAL_MAPS_API = {", "\n};\n", 4);
const whenMeReadySource = slice("function fpWhenMeReady(fn, tries) {", "\n}\n", 3);
const addonEntitledSource = slice("function fpAddonEntitled(key) {", "\n}\n", 3);
const addonLockedCardSource = slice("function fpAddonLockedCard(key, name, opts) {", "\n}\n", 3);
const dominationSource = slice("function renderLocalDominationMaps() {", "function renderLocalCompetitorMap()");
const competitorSource = slice("function renderLocalCompetitorMap() {", "\ndocument.addEventListener('click'");

/** Toutes les autres API chargees au demarrage sont neutralisees : seul Local Maps est le vrai code. */
const stubbedApis = [...autoLoadSource.matchAll(/window\.(FP_[A-Z0-9_]+)\./g)]
  .map((m) => m[1]!)
  .filter((name) => name !== "FP_LOCAL_MAPS_API" && name !== "FP_MISSIONS_API" && name !== "FP_DATA");

const HEATMAPS = [{ id: "h1", name: "Paris Centre", keyword: "plombier", grid_size: 7, radius_km: 5, dominance_score: 52 }];
const COMPETITORS = [{ id: "c1", name: "Rival SARL", address: "12 rue X", rank: 2, rating: "4.5", review_count: 31, authority_score: 72, is_local_pack: true, category: "Plomberie" }];

interface Harness {
  calls: string[];
  localMapsCalls: string[];
  window: Record<string, any>;
  STATE: Record<string, any>;
  renders: () => number;
  advance: (ms: number) => Promise<void>;
  loadDirect: () => Promise<void>;
  relaunchAutoLoad: () => Promise<void>;
}

/** Demarre le bloc de chargement automatique reel avec des temporisateurs controles. */
function boot(me: Record<string, unknown> | null): Harness {
  const calls: string[] = [];
  let now = 0;
  let seq = 0;
  let renders = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const STATE: Record<string, any> = {};
  if (me) STATE["me"] = me;
  const win: Record<string, any> = { FP_DATA: {}, STATE, fpLoadBehavioralSites: async () => undefined };
  for (const name of stubbedApis) win[name] = { load: async () => undefined };

  const context: Record<string, unknown> = {
    window: win,
    STATE,
    console,
    apiFetch: async (path: string) => {
      calls.push(path);
      if (path === "/api/local-maps") return { heatmaps: HEATMAPS, opportunities: [], stats: { avgDominanceScore: 52, totalCompetitors: 1 } };
      if (path === "/api/local-maps/competitors") return { competitors: COMPETITORS };
      return {};
    },
    render: () => { renders += 1; },
    document: { readyState: "complete", addEventListener: () => undefined },
    setTimeout: (fn: () => void, ms?: number) => { const id = ++seq; timers.set(id, { at: now + (ms || 0), fn }); return id; },
    clearTimeout: (id: number) => { timers.delete(id); },
  };
  runInNewContext(`${whenMeReadySource}\n${localMapsApiSource}\n${autoLoadSource}`, context);

  const drain = async () => { for (let i = 0; i < 25; i += 1) await new Promise((r) => setImmediate(r)); };
  const advance = async (ms: number) => {
    const target = now + ms;
    for (let guard = 0; guard < 5000; guard += 1) {
      const due = [...timers.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]);
      now = Math.max(now, due[1].at);
      due[1].fn();
      await drain();
    }
    now = target;
    await drain();
  };

  return {
    calls,
    get localMapsCalls() { return calls.filter((p) => p.startsWith("/api/local-maps")); },
    window: win,
    STATE,
    renders: () => renders,
    advance,
    loadDirect: async () => { await win["FP_LOCAL_MAPS_API"].load(); await drain(); },
    relaunchAutoLoad: async () => { win["fpLocalMapsAutoLoad"](); await drain(); },
  };
}

const escHtml = (v: unknown) => String(v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** Rend les deux vues Local Maps avec les vrais helpers d'add-on du tableau de bord. */
function renderViews(me: Record<string, unknown> | null, localMaps: Record<string, unknown> | undefined) {
  const STATE: Record<string, any> = { currentSection: "local-seo" };
  if (me) STATE["me"] = me;
  const win: Record<string, any> = { FP_DATA: localMaps ? { localMaps } : {}, STATE };
  const context: Record<string, unknown> = {
    window: win,
    STATE,
    console,
    escHtml,
    getLocale: () => "fr",
    PREVIEW_MODE: false,
    fpT: (s: string) => s,
    navigate: () => undefined,
    statCard: (label: string, value: string, delta: string) => `<stat>${label}|${value}|${delta}</stat>`,
    aiBlock: (text: string) => `<ai>${text}</ai>`,
  };
  runInNewContext(
    `${addonEntitledSource}\n${addonLockedCardSource}\n${dominationSource}\n${competitorSource}\n`
    + "this.maps = renderLocalDominationMaps(); this.competitors = renderLocalCompetitorMap();",
    context,
  );
  return { maps: context["maps"] as string, competitors: context["competitors"] as string };
}

/** Actions qui declenchent une requete protegee par l'add-on : interdites dans l'etat verrouille. */
const PROTECTED_ACTIONS = [
  "FP_LOCAL_MAPS_API",
  "_showCreateHeatmapModal",
  "_submitCreateHeatmap",
  "_discoverLocalCompetitors",
  "fp-local-add-competitor",
  "FP_MAPS_API",
];

describe("Local Maps : droits en attente (/api/me pas encore arrive)", () => {
  it("aucune requete /api/local-maps* tant que me.addons est inconnu, et aucun verrouillage premature", async () => {
    const h = boot(null);
    await h.advance(3000);
    expect(h.localMapsCalls).toEqual([]);
    expect(h.window["FP_DATA"].localMaps).toBeUndefined();
  });

  it("un appel direct a load() pendant l'attente ne declenche aucune requete ni verrouillage", async () => {
    const h = boot(null);
    await h.advance(3000);
    await h.loadDirect();
    expect(h.localMapsCalls).toEqual([]);
    expect(h.window["FP_DATA"].localMaps).toBeUndefined();
    // L'appel direct ne consomme pas le chargement automatique : il part bien a l'arrivee des droits.
    h.STATE["me"] = { addons: { localDominationMaps: true } };
    await h.advance(1000);
    expect(h.localMapsCalls.sort()).toEqual(["/api/local-maps", "/api/local-maps/competitors"]);
  });

  it("le chargement automatique part des que les droits arrivent et que l'add-on est actif", async () => {
    const h = boot(null);
    await h.advance(3000);
    expect(h.localMapsCalls).toEqual([]);
    h.STATE["me"] = { addons: { localDominationMaps: true } };
    await h.advance(1000);
    expect(h.localMapsCalls.sort()).toEqual(["/api/local-maps", "/api/local-maps/competitors"]);
    expect(h.window["FP_DATA"].localMaps.heatmaps).toEqual(HEATMAPS);
  });

  // fpWhenMeReady abandonne apres 80 essais de 250 ms (~20 s) : le relais Local Maps doit survivre a cette
  // expiration, sinon un /api/me lent laisse la vue vide jusqu'a un rechargement manuel.
  it.each([[30_000], [120_000], [600_000]])("droits arrivant apres %i ms : le chargement automatique part quand meme", async (delay) => {
    const h = boot(null);
    await h.advance(delay);
    expect(h.localMapsCalls).toEqual([]);
    expect(h.window["FP_DATA"].localMaps).toBeUndefined();
    h.STATE["me"] = { addons: { localDominationMaps: true } };
    await h.advance(5000);
    expect(h.localMapsCalls.sort()).toEqual(["/api/local-maps", "/api/local-maps/competitors"]);
    expect(h.window["FP_DATA"].localMaps.heatmaps).toEqual(HEATMAPS);
  });

  it("droits arrivant tardivement et add-on inactif : toujours zero requete, etat verrouille", async () => {
    const h = boot(null);
    await h.advance(60_000);
    h.STATE["me"] = { addons: { marketIntelligence: true } };
    await h.advance(5000);
    expect(h.localMapsCalls).toEqual([]);
    expect(h.window["FP_DATA"].localMaps).toMatchObject({ status: "locked" });
  });

  it("aucun doublon : le relais rappele ne declenche jamais une seconde paire de requetes", async () => {
    const h = boot(null);
    await h.advance(30_000);
    await h.relaunchAutoLoad();
    h.STATE["me"] = { addons: { localDominationMaps: true } };
    await h.advance(5000);
    await h.relaunchAutoLoad();
    await h.advance(30_000);
    expect(h.calls.filter((p) => p === "/api/local-maps")).toHaveLength(1);
    expect(h.calls.filter((p) => p === "/api/local-maps/competitors")).toHaveLength(1);
  });

  it("les deux vues ne verrouillent pas pendant l'attente des droits", () => {
    const html = renderViews(null, undefined);
    expect(html.maps).not.toContain('data-addon-locked="localDominationMaps"');
    expect(html.competitors).not.toContain('data-addon-locked="localDominationMaps"');
  });
});

describe("Local Maps : add-on inactif (droits connus)", () => {
  const inactive = [
    ["clé absente", { addons: { marketIntelligence: true } }],
    ["clé à false", { addons: { localDominationMaps: false, marketIntelligence: true } }],
  ] as const;

  it.each(inactive)("%s : zero requete au demarrage, etat verrouille renseigne", async (_label, me) => {
    const h = boot(me as Record<string, unknown>);
    await h.advance(25000);
    expect(h.localMapsCalls).toEqual([]);
    expect(h.window["FP_DATA"].localMaps).toMatchObject({ status: "locked" });
    expect(typeof h.window["FP_DATA"].localMaps.loadedAt).toBe("number");
  });

  it("un appel direct a load() ne declenche aucune requete non plus", async () => {
    const h = boot({ addons: { marketIntelligence: true } });
    await h.advance(25000);
    await h.loadDirect();
    expect(h.localMapsCalls).toEqual([]);
    expect(h.window["FP_DATA"].localMaps).toMatchObject({ status: "locked" });
  });

  it("les deux vues affichent la carte verrouillee, sans aucune action protegee", () => {
    const html = renderViews({ addons: { marketIntelligence: true }, plan: "Pro" }, { status: "locked", loadedAt: 1 });
    for (const [name, view] of Object.entries(html)) {
      expect(view, name).toContain('data-addon-locked="localDominationMaps"');
      expect(view, name).toContain("Local Domination Maps");
      for (const action of PROTECTED_ACTIONS) expect(view, `${name} / ${action}`).not.toContain(action);
    }
  });
});

describe("Local Maps : add-on actif", () => {
  it("exactement un GET /api/local-maps et un GET /api/local-maps/competitors au demarrage", async () => {
    const h = boot({ addons: { localDominationMaps: true } });
    await h.advance(25000);
    expect(h.calls.filter((p) => p === "/api/local-maps")).toHaveLength(1);
    expect(h.calls.filter((p) => p === "/api/local-maps/competitors")).toHaveLength(1);
    expect(h.localMapsCalls).toHaveLength(2);
  });

  it("donnees et concurrents conserves tels quels", async () => {
    const h = boot({ addons: { localDominationMaps: true } });
    await h.advance(25000);
    const data = h.window["FP_DATA"].localMaps;
    expect(data.heatmaps).toEqual(HEATMAPS);
    expect(data.competitors).toEqual(COMPETITORS);
    expect(data.stats).toMatchObject({ avgDominanceScore: 52 });
    expect(typeof data.loadedAt).toBe("number");
  });

  it("rendu normal des deux vues, sans carte verrouillee", () => {
    const html = renderViews(
      { addons: { localDominationMaps: true }, plan: "Pro" },
      { heatmaps: HEATMAPS, competitors: COMPETITORS, opportunities: [], stats: { avgDominanceScore: 52, totalCompetitors: 1 }, loadedAt: 1 },
    );
    for (const view of Object.values(html)) expect(view).not.toContain("data-addon-locked");
    expect(html.maps).toContain("Local Domination Maps");
    expect(html.maps).toContain("Paris Centre");
    expect(html.competitors).toContain("Rival SARL");
  });
});

describe("Local Maps : structure du chargement automatique", () => {
  it("un seul declencheur, le relais dedie : jamais dans la liste non gardee du demarrage", () => {
    expect(autoLoadSource.match(/FP_LOCAL_MAPS_API\.load\(\)/g)).toHaveLength(1);
    const relay = autoLoadSource.slice(autoLoadSource.indexOf("window.fpLocalMapsAutoLoad = function"));
    expect(relay).toContain("window.FP_LOCAL_MAPS_API.load()");
    // Le relais se re-arme tant que les droits sont inconnus : aucune limite d'essais.
    expect(relay).toContain("setTimeout(window.fpLocalMapsAutoLoad");
  });

  it("les autres modules gardes passent toujours par fpWhenMeReady, laisse inchange", () => {
    const block = autoLoadSource.slice(autoLoadSource.indexOf("fpWhenMeReady(() => {"));
    const inside = block.slice(0, block.indexOf("\n    });"));
    for (const api of ["FP_BEHAVIORAL_API", "FP_CRO_API", "FP_REVENUE_LEAK_API", "FP_FORECAST_API", "FP_GBP_POSTS_API"]) {
      expect(inside, api).toContain(`window.${api}.load()`);
    }
    expect(inside).not.toContain("FP_LOCAL_MAPS_API");
    // fpWhenMeReady garde son abandon apres 80 essais (~20 s) : c'est la raison d'etre du relais dedie.
    expect(whenMeReadySource).toContain("if (tries > 80) return;");
  });
});
