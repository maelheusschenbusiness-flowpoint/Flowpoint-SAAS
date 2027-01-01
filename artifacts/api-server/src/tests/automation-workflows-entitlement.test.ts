/**
 * Defaut 1 de docs/LIMITATIONS-BETA2.md, volet Automation : au chargement du dashboard, le front appelait
 * GET /api/automation/workflows sans attendre les droits, donc 402 pour toute organisation sans l'add-on
 * `aiWorkflows` (route gardee par requireAddon("aiWorkflows"), voir routes/automation.ts).
 *
 * Les vrais blocs du dashboard servi (helpers de droits, FP_AUTOMATION_API, garde du panneau, FP_ADDONS_API,
 * chargement au demarrage et le panneau « Automations & Workflows » de renderSettings) sont extraits et
 * executes avec node:vm et un apiFetch simule : on compte les GET reels et on inspecte le HTML reellement
 * produit par le panneau. Les delais (fpWhenMeReady) sont pilotes par les minuteurs Vitest.
 *
 * Seule la copie servie (artifacts/flowpoint-export) est corrigee : c'est elle que le serveur envoie au
 * navigateur. La garde est volontairement placee hors du bloc d'aide partage par les deux copies, que
 * ai-analytics-panels-v1.test.ts compare octet a octet ; la derniere assertion de ce fichier verifie que
 * ce contrat est tenu, donc que la copie source n'a pas a etre modifiee.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const files = {
  source: resolve(process.cwd(), "../../src/frontend/dashboard.js"),
  served: resolve(process.cwd(), "../flowpoint-export/dashboard.js"),
} as const;

const WORKFLOWS_GET = "GET /api/automation/workflows";

const STUBBED_APIS = [
  "FP_GBP_API", "FP_GA4_API", "FP_GSC_API", "FP_BEHAVIORAL_API", "FP_CRO_API", "FP_REVENUE_LEAK_API",
  "FP_FORECAST_API", "FP_GBP_POSTS_API", "FP_INTEGRATIONS_API", "FP_CRM_API", "FP_MARKET_INTEL_API",
  "FP_PERMISSIONS_API", "FP_REVIEW_INTEL_API", "FP_LOCAL_MAPS_API", "FP_SSO_API", "FP_AI_CREDITS_API",
];

const src = readFileSync(files.served, "utf8");

/** Decoupe un bloc reel du dashboard entre deux reperes stables. */
function block(from: string, to: string): string {
  const a = src.indexOf(from);
  expect(a, `repere absent : ${from}`).toBeGreaterThan(-1);
  const b = src.indexOf(to, a + from.length);
  expect(b, `repere absent : ${to}`).toBeGreaterThan(a);
  return src.slice(a, b);
}

const HELPERS = block("// SITE ACTIF + DROITS ADD-ON", "window.FP_GBP_POSTS_API = {");
const AUTOMATION = block("window.FP_AUTOMATION_API = {", "// FP ADDONS API");
const ADDONS = block("window.FP_ADDONS_API = {", "// FP AI CREDITS API");
const AUTOLOAD = block("(function _autoLoadGoogleIntegrations() {", "// ── CRM Hub");
// Le vrai panneau de renderSettings, execute tel quel : c'est lui qui appelle la garde.
const PANEL = block("if (sub === 'automations') {", "// SUB: INTÉGRATIONS HUB");

type Boot = {
  calls: string[];
  win: Record<string, any>;
  state: Record<string, any>;
  /** Execute le bloc de chargement au demarrage (IIFE _autoLoadGoogleIntegrations). */
  startup: () => void;
  /** Rend le vrai panneau « Automations & Workflows » et renvoie son HTML. */
  renderPanel: () => string;
  /** Nombre de GET /api/automation/workflows reellement emis. */
  gets: () => number;
  renders: () => number;
};

function boot(opts: { me?: unknown; workflows?: unknown[]; previewMode?: boolean } = {}): Boot {
  const calls: string[] = [];
  const store: Record<string, string> = {};
  let renders = 0;
  const state: Record<string, any> = { me: opts.me ?? null, subRoute: "automations", loading: false };
  const win: Record<string, any> = { STATE: state, FP_DATA: {} };
  for (const key of STUBBED_APIS) win[key] = { load: async () => ({}), loadStatus: async () => ({}) };
  win.FP_MISSIONS_API = { load: async () => [] };

  const ctx = vm.createContext({
    window: win,
    STATE: state,
    PREVIEW_MODE: !!opts.previewMode,
    document: { readyState: "complete", getElementById: () => null, addEventListener: () => {} },
    navigator: {},
    URL,
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    console: { warn: () => {}, log: () => {}, error: () => {} },
    fpT: (s: string, v?: Record<string, unknown>) => String(s).replace(/\{(\w+)\}/g, (_m, k) => String(v?.[k] ?? "")),
    escHtml: (s: unknown) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"),
    getLocale: () => "fr",
    render: () => { renders += 1; },
    showToast: () => {}, navigate: () => {}, navigateSub: () => {},
    fpTenantRead: (k: string, d: string) => store[k] ?? d,
    fpTenantWrite: (k: string, v: string) => { store[k] = v; },
    // Add-on retire du catalogue commercial : le serveur ne publie plus son prix.
    fpAddonPriceLabel: () => "",
    // Helpers de presentation de renderSettings, remplaces par des equivalents inertes : ce qui est teste ici
    // est la garde et la liste des workflows, pas le style des cartes.
    aiBlock: (text: string) => `<div class="fp-ai-block">${text}</div>`,
    statCard: (t: string, v: string, s: string) => `<div class="fp-stat">${t}:${v} ${s}</div>`,
    displayStat: (_real: unknown, fallback: string) => fallback,
    svgIcon: () => '<svg stroke="currentColor"></svg>',
    badge: (text: string) => `<span class="fp-badge">${text}</span>`,
    setTimeout: (fn: () => void, ms?: number) => setTimeout(fn, ms),
    clearTimeout: (id: unknown) => clearTimeout(id as ReturnType<typeof setTimeout>),
    apiFetch: async (p: string, init?: { method?: string }) => {
      calls.push(`${(init && init.method) || "GET"} ${p}`);
      if (p === "/api/automation/workflows") return { workflows: opts.workflows ?? [] };
      if (p === "/api/addons") return { addons: {}, orgAddons: [], definitions: {}, quotas: {}, plan: "pro" };
      return {};
    },
  });

  vm.runInContext(
    `${HELPERS}\n${AUTOMATION}\n${ADDONS}\n` +
      // Le panneau est reinsere dans une fonction pour etre rendu a la demande, corps inchange.
      `this.__renderPanel = function (sub, isPro) {\n${PANEL}\nreturn '';\n};`,
    ctx,
    { filename: "dashboard-blocks.js" },
  );

  const renderPanel = (ctx as unknown as { __renderPanel: (sub: string, isPro: boolean) => string }).__renderPanel;

  return {
    calls, win, state,
    startup: () => { vm.runInContext(AUTOLOAD, ctx, { filename: "dashboard-autoload.js" }); },
    renderPanel: () => String(renderPanel("automations", true)),
    gets: () => calls.filter((c) => c === WORKFLOWS_GET).length,
    renders: () => renders,
  };
}

describe("Automation workflows — aucun 402 au chargement (dashboard servi)", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("droits inconnus : aucun GET au demarrage, meme quand /api/addons a deja repondu", async () => {
    const t = boot({ me: null });
    t.startup();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(t.calls).toContain("GET /api/addons"); // le chargement normal des add-ons n'est pas bloque
    expect(t.gets()).toBe(0);
    expect(t.win.FP_DATA.automation).toBeUndefined();
  });

  it("droits connus sans aiWorkflows : zero GET, carte verrouillee rendue, rendus repetes sans boucle", async () => {
    const t = boot({ me: { addons: { marketIntelligence: true } } });
    t.startup();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(t.gets()).toBe(0);

    const html = t.renderPanel();
    expect(html).toContain('data-addon-locked="aiWorkflows"');
    expect(html).toContain("Automations &amp; Workflows — add-on AI Automation Workflows requis");
    // La carte verrouillee remplace le panneau : ni liste de workflows ni templates.
    expect(html).not.toContain("Workflows configurés");
    expect(html).not.toContain("Templates de workflows");

    for (let i = 0; i < 5; i += 1) {
      expect(t.renderPanel()).toContain('data-addon-locked="aiWorkflows"');
      await vi.advanceTimersByTimeAsync(500);
    }
    expect(t.gets()).toBe(0);
    expect(t.win.FP_DATA.automation).toMatchObject({ status: "locked", workflows: [] });
  });

  it("aiWorkflows faux explicitement : zero GET (le droit absent et le droit faux sont traites pareil)", async () => {
    const t = boot({ me: { addons: { aiWorkflows: false } } });
    t.startup();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(t.gets()).toBe(0);
    expect(t.renderPanel()).toContain('data-addon-locked="aiWorkflows"');
    expect(t.gets()).toBe(0);
  });

  it("add-on actif ou inclus : un seul GET, workflow visible dans le panneau, aucune carte verrouillee", async () => {
    // me.addons vaut vrai aussi bien pour un add-on achete que pour un add-on inclus au forfait (/api/me).
    const t = boot({
      me: { addons: { aiWorkflows: true } },
      workflows: [{ id: "wf1", name: "Rapport mensuel simule", enabled: true, category: "Reporting", runs_count: 4 }],
    });
    t.startup();
    t.renderPanel(); // panneau ouvert alors que le chargement du demarrage est encore en vol
    await vi.advanceTimersByTimeAsync(1_000);

    expect(t.gets()).toBe(1);

    const html = t.renderPanel();
    expect(html).not.toContain("data-addon-locked"); // aucune carte verrouillee pour un compte autorise
    expect(html).toContain("Rapport mensuel simule"); // le workflow simule est bien rendu
    expect(html).toContain("Workflows configurés");
    expect(html).toContain("4 exécutions");
    expect(t.win.FP_DATA.automation).toMatchObject({ status: "ok" });
    expect(t.state.workflows).toHaveLength(1); // compteur du Command Center synchronise

    await vi.advanceTimersByTimeAsync(2_000);
    expect(t.gets()).toBe(1);
  });

  it("add-on actif et aucun workflow : un seul GET, panneau rafraichi, aucune boucle sur la reponse vide", async () => {
    const t = boot({ me: { addons: { aiWorkflows: true } }, workflows: [] });
    t.startup();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(t.gets()).toBe(1);
    expect(t.win.FP_DATA.automation).toMatchObject({ status: "ok", workflows: [] });
    expect(t.renders()).toBeGreaterThan(0); // l'etat « charge, vide » declenche bien un rendu

    for (let i = 0; i < 5; i += 1) {
      const html = t.renderPanel();
      expect(html).not.toContain("data-addon-locked");
      expect(html).toContain("Workflows configurés");
      await vi.advanceTimersByTimeAsync(500);
    }
    expect(t.gets()).toBe(1);
  });

  it("droits retardes puis autorises : zero GET avant /api/me, un apres, workflow visible", async () => {
    const t = boot({ me: null, workflows: [{ id: "wf1", name: "Audit simule", enabled: true }] });
    t.startup();
    t.renderPanel();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(t.gets()).toBe(0);
    expect(t.calls).toContain("GET /api/addons"); // /api/addons a repondu en premier : toujours aucun GET automation

    t.state.me = { addons: { aiWorkflows: true } };
    await vi.advanceTimersByTimeAsync(1_000);

    expect(t.gets()).toBe(1);
    const html = t.renderPanel();
    expect(html).toContain("Audit simule");
    expect(html).not.toContain("data-addon-locked");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(t.gets()).toBe(1);
  });

  it("droits retardes puis inactifs : zero GET et carte verrouillee une fois /api/me resolu", async () => {
    const t = boot({ me: null });
    t.startup();
    t.renderPanel();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(t.gets()).toBe(0);

    t.state.me = { addons: { aiWorkflows: false } };
    await vi.advanceTimersByTimeAsync(1_000);

    expect(t.gets()).toBe(0);
    expect(t.win.FP_DATA.automation).toMatchObject({ status: "locked" });
    expect(t.renderPanel()).toContain('data-addon-locked="aiWorkflows"');
  });

  it("mode apercu : ni requete ni carte verrouillee (le panneau de demonstration reste intact)", async () => {
    const t = boot({ me: { addons: {} }, previewMode: true });
    t.startup();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(t.gets()).toBe(0);

    const html = t.renderPanel();
    expect(html).not.toContain("data-addon-locked");
    expect(html).toContain("Workflows configurés");
  });

  it("points d'appel : chargement initial dans fpWhenMeReady, /api/addons hors de l'attente, panneau par la garde", () => {
    const start = AUTOLOAD.indexOf("fpWhenMeReady(() => {");
    expect(start).toBeGreaterThan(-1);
    const end = AUTOLOAD.indexOf("\n    });", start);
    expect(end).toBeGreaterThan(start);
    const automation = AUTOLOAD.indexOf("window.FP_AUTOMATION_API.load(");
    const addons = AUTOLOAD.indexOf("window.FP_ADDONS_API.load(");
    expect(automation).toBeGreaterThan(start);
    expect(automation).toBeLessThan(end); // le chargement Automation attend les droits
    expect(addons).toBeGreaterThan(end);  // /api/addons reste independant

    expect(PANEL).toContain("const _automationGate = PREVIEW_MODE ? '' : fpAutomationPanelGate();");
    expect(PANEL).toContain("if (_automationGate) return _automationGate;");
    expect(PANEL).not.toContain("if (!PREVIEW_MODE && (!window.FP_DATA || !window.FP_DATA.automation) && window.FP_AUTOMATION_API) {");

    // L'etat verrouille vient des droits connus, jamais d'un code de reponse : on ne masque aucun 402.
    expect(AUTOMATION).not.toMatch(/===\s*402|==\s*402|ADDON_REQUIRED/);
    expect(AUTOMATION).toContain("fpWhenMeReady");
    expect(AUTOMATION).toContain("fpAddonEntitled('aiWorkflows')");
  });

  it("la garde reste hors du bloc d'aide partage, identique dans les deux copies", () => {
    // ai-analytics-panels-v1.test.ts compare ce bloc octet a octet entre les deux copies : y placer la garde
    // obligerait a dupliquer la correction dans src/frontend/dashboard.js.
    expect(AUTOMATION).toContain("function fpAutomationPanelGate()");
    expect(HELPERS).not.toContain("fpAutomationPanelGate");

    const sourceSrc = readFileSync(files.source, "utf8");
    const helpersOf = (text: string) => {
      const a = text.indexOf("// SITE ACTIF + DROITS ADD-ON");
      const b = text.indexOf("window.FP_GBP_POSTS_API = {", a);
      return text.slice(a, b);
    };
    expect(helpersOf(sourceSrc)).toBe(HELPERS);
    // La carte verrouillee est reutilisee telle quelle, sans nouvelle option dans le bloc partage.
    expect(HELPERS).toContain("function fpAddonLockedCard(key, name, opts)");
  });
});
