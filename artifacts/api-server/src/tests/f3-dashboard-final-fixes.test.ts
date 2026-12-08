/**
 * F3 — défauts résiduels des panneaux modifiés :
 *  1. aucun bouton « Créer mission » mort (`_fpMQ(o.title…` non interpolé dans un attribut onclick) ;
 *  2. toute chaîne fpT('…') (dashboard.js) / t('…') (panneaux *-addon.js, seo-data-addons.js) possède une entrée EN ET ES
 *     dans les dictionnaires i18n existants (aucun masquage : le test échoue tant qu'une clé manque) ;
 *  3. incohérences d'affichage : en-tête du panneau flottant, « ROI estimé », Monitors vide, « Templates +99 »,
 *     code mort « Prévision de conversion », Agency Packs auto-chargé, sous-navigation Market Intelligence verrouillé.
 * Les deux copies de dashboard.js (src/frontend et artifacts/flowpoint-export) doivent recevoir chaque correction.
 */
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const exportDir = resolve(process.cwd(), "../flowpoint-export");
const copies: Record<string, string> = {
  "artifacts/flowpoint-export/dashboard.js": readFileSync(resolve(exportDir, "dashboard.js"), "utf8"),
  "src/frontend/dashboard.js": readFileSync(resolve(process.cwd(), "../../src/frontend/dashboard.js"), "utf8"),
};
const css = readFileSync(resolve(exportDir, "dashboard.css"), "utf8");

// ── 1. _fpMQ : arguments réellement interpolés ─────────────────────────────────────────────
function mqCalls(src: string): { line: number; call: string }[] {
  const out: { line: number; call: string }[] = [];
  src.split("\n").forEach((text, i) => {
    for (const m of text.matchAll(/onclick="([^"]*_fpMQ\([^"]*)"/g)) out.push({ line: i + 1, call: m[1] });
  });
  return out;
}
/** Retire ce qui est évalué au rendu (${…}), les littéraux de chaîne et les formes sûres au clic. */
function residualIdentifiers(call: string): string[] {
  let c = call.replace(/\$\{(?:[^{}]|\{[^{}]*\})*\}/g, "");
  c = c.replace(/this\.dataset\.\w+/g, "").replace(/this\.closest\([^)]*\)\??\.dataset\??\.\w+/g, "").replace(/fpT\([^)]*\)/g, "");
  c = c.replace(/'(?:[^'\\]|\\.)*'/g, "''");
  return [...c.matchAll(/(?<![\w$.])([a-zA-Z_]\w*)\.[a-zA-Z_]/g)].map((m) => m[0]).filter((x) => !/^(window|this)\./.test(x));
}

describe("F3 — boutons _fpMQ (mission) correctement interpolés", () => {
  for (const [name, src] of Object.entries(copies)) {
    it(`${name} : aucun _fpMQ ne référence une variable de rendu au moment du clic`, () => {
      const calls = mqCalls(src);
      expect(calls.length).toBeGreaterThan(10);
      const dead = calls.map((c) => ({ ...c, left: residualIdentifiers(c.call) })).filter((c) => c.left.length);
      expect(dead, JSON.stringify(dead)).toEqual([]);
    });
    it(`${name} : aucun texte dynamique brut n'est injecté dans une chaîne JS d'attribut onclick (_fpMQ)`, () => {
      const bad = mqCalls(src).filter((c) => /_fpMQ\(\s*'[^']*\$\{/.test(c.call));
      expect(bad, JSON.stringify(bad)).toEqual([]);
    });
    it(`${name} : les boutons Opportunités passent le titre via data-title`, () => {
      expect(src).toContain(`data-title="\${escHtml(o.title||o.keyword||'Opportunité locale')}" onclick="window._fpMQ(this.dataset.title,'Local SEO','high',true)"`);
      expect(src).toContain(`onclick="window._fpMQ(this.dataset.title,'Keywords','high',true)"`);
      expect(src).not.toMatch(/onclick="_fpMQ\(x\.label/);
    });
  }
});

// ── 2. i18n : EN + ES pour toutes les clés fpT / t ─────────────────────────────────────────
function dictionaries(src: string): { EN: Record<string, string>; ES: Record<string, string> } {
  const lines = src.split("\n");
  const find = (re: RegExp, from = 0) => { for (let i = from; i < lines.length; i++) if (re.test(lines[i])) return i; return -1; };
  const inner = (start: RegExp, end: RegExp) => {
    const s = find(start);
    const e = find(end, s + 1);
    expect(s).toBeGreaterThan(-1);
    expect(e).toBeGreaterThan(s);
    return new Function(`return ({${lines.slice(s + 1, e).join("\n")}\n})`)() as Record<string, string>;
  };
  const en = inner(/^ {2}var FP_I18N_EN = \{/, /^ {2}\};/);
  const extra = inner(/^ {2}var FP_I18N_EN_EXTRA = \{/, /^ {2}\};/);
  const es = inner(/^ {4}es: \{/, /^ {4}\},?$/);
  return { EN: { ...extra, ...en }, ES: es };
}
function literalKeys(src: string, fn: string): Map<string, number> {
  const out = new Map<string, number>();
  const re = new RegExp(`(?<![\\w$.])(?:${fn})\\(\\s*('(?:[^'\\\\\\n]|\\\\.)*'|"(?:[^"\\\\\\n]|\\\\.)*")`, "g");
  for (const m of src.matchAll(re)) {
    let value: string;
    try { value = new Function(`return ${m[1]}`)() as string; } catch { continue; }
    if (!/[A-Za-zÀ-ÿ]/.test(value) || value.includes("${") || value.endsWith("\\")) continue;
    if (!out.has(value)) out.set(value, src.slice(0, m.index).split("\n").length);
  }
  return out;
}

describe("F3 — traductions EN et ES des chaînes fpT / t des panneaux", () => {
  const addonFiles = readdirSync(exportDir).filter((f) => /-addon\.js$|^seo-data-addons\.js$/.test(f));

  it("les fichiers de panneaux add-on sont bien détectés", () => {
    expect(addonFiles.length).toBeGreaterThanOrEqual(10);
  });

  for (const [name, src] of Object.entries(copies)) {
    const { EN, ES } = dictionaries(src);
    it(`${name} : dictionnaires EN/ES chargés`, () => {
      expect(Object.keys(EN).length).toBeGreaterThan(3000);
      expect(Object.keys(ES).length).toBeGreaterThan(3000);
    });
    it(`${name} : chaque fpT('…') a une entrée EN et une entrée ES`, () => {
      const keys = literalKeys(src, "fpT|window\\.fpT");
      expect(keys.size).toBeGreaterThan(1000);
      const missingEn = [...keys].filter(([k]) => !(k in EN)).map(([k, l]) => `${l}: ${k}`);
      const missingEs = [...keys].filter(([k]) => !(k in ES)).map(([k, l]) => `${l}: ${k}`);
      expect(missingEn.length, `EN manquant : ${missingEn.slice(0, 20).join(" | ")}`).toBe(0);
      expect(missingEs.length, `ES manquant : ${missingEs.slice(0, 20).join(" | ")}`).toBe(0);
    });
    it(`${name} : les traductions ajoutées ne sont ni vides ni identiques au français quand elles contiennent du français`, () => {
      const bad = Object.entries(ES).filter(([k, v]) => typeof v !== "string" || v.trim() === "" || (/[àâçéèêëîïôûùüœ]/i.test(k) && k.length > 25 && v === k));
      expect(bad.slice(0, 10)).toEqual([]);
    });
    for (const file of addonFiles) {
      it(`${name} : panneau ${file} — chaque t('…') a une entrée EN et ES`, () => {
        const keys = literalKeys(readFileSync(resolve(exportDir, file), "utf8"), "t|fpT|window\\.fpT");
        expect(keys.size).toBeGreaterThan(5);
        const missing = [...keys].filter(([k]) => !(k in EN) || !(k in ES)).map(([k, l]) => `${file}:${l}: ${k}`);
        expect(missing, missing.slice(0, 15).join(" | ")).toEqual([]);
      });
    }
  }

  for (const [name, src] of Object.entries(copies)) {
    it(`${name} : le catalogue des add-ons (Facturation) est traduit en EN et ES (noms, descriptions, atouts, fonctionnalités)`, () => {
      const { EN, ES } = dictionaries(src);
      const start = src.indexOf("const allAddons = [");
      const end = src.indexOf("\n    ];", start);
      expect(start).toBeGreaterThan(-1);
      expect(end).toBeGreaterThan(start);
      // Les quatre packs de quotas (usagePackDefs, interface « Additional Usage Packs ») sont traduits au même titre que les cartes.
      const packsStart = src.indexOf("const usagePackDefs = [", end);
      const packsEnd = src.indexOf("\n    ];", packsStart);
      expect(packsStart).toBeGreaterThan(end);
      expect(packsEnd).toBeGreaterThan(packsStart);
      const block = src.slice(start, end) + "\n" + src.slice(packsStart, packsEnd);
      const values = new Set<string>();
      for (const m of block.matchAll(/(?:roi|desc|tag|cat|name):'((?:[^'\\]|\\.)*)'/g)) values.add(m[1]!.replace(/\\'/g, "'"));
      for (const list of block.matchAll(/features:\[(.*?)\]/g)) {
        for (const f of list[1]!.matchAll(/'((?:[^'\\]|\\.)*)'/g)) values.add(f[1]!.replace(/\\'/g, "'"));
      }
      // 32 cartes + 4 packs de quotas (catalogue cible) : le seuil suit la taille réelle du catalogue (≈ 290 valeurs).
      expect(values.size).toBeGreaterThan(250);
      const missing = [...values].filter((v) => !(v in EN) || !(v in ES));
      expect(missing.length, missing.slice(0, 15).join(" | ")).toBe(0);
      for (const label of ["Ce que vous obtenez", "Prix", "Atout principal"]) {
        expect(label in EN && label in ES, label).toBe(true);
      }
    });
  }

  it("les deux copies de dashboard.js partagent les mêmes dictionnaires EN/ES", () => {
    const [a, b] = Object.values(copies).map(dictionaries);
    expect(Object.keys(a.EN).sort()).toEqual(Object.keys(b.EN).sort());
    expect(Object.keys(a.ES).sort()).toEqual(Object.keys(b.ES).sort());
  });
});

// ── 3. Incohérences résiduelles ────────────────────────────────────────────────────────────
describe("F3 — incohérences d'affichage résiduelles", () => {
  it("le conteneur du panneau flottant passe au-dessus de la barre supérieure (titre d'en-tête visible)", () => {
    const topbar = Number(/\.fp-topbar\s*\{\s*z-index:\s*(\d+)/.exec(css)?.[1]);
    const wrapper = Number(/\.fp-float-panel-wrapper\s*\{\s*z-index:\s*(\d+)/.exec(css)?.[1]);
    expect(topbar).toBeGreaterThan(0);
    expect(wrapper).toBeGreaterThan(topbar);
  });

  for (const [name, src] of Object.entries(copies)) {
    it(`${name} : le détail d'un add-on n'a plus de libellé « ROI estimé » ni de croix dupliquée`, () => {
      const detail = src.slice(src.indexOf("window.fpShowAddonDetail = function"), src.indexOf("window.fpShowAddonDetail = function") + 9000);
      expect(detail).not.toContain("ROI estimé");
      expect(detail).toContain("fpT('Atout principal')");
      expect(src.split("✦ ${escHtml(fpT(a.roi))}").length - 1).toBe(2);
      expect(detail).not.toContain("onclick=\"closeFloatPanel&&closeFloatPanel()\" style=\"width:28px");
      expect(src).not.toContain("statCard('ROI estimé', '—', 'Connectez analytics'");
      expect(src).not.toMatch(/roi:\s*PREVIEW_MODE \? '[^']*'\s*:\s*'ROI estimé'/);
    });
    it(`${name} : plus d'atout d'add-on présentant une moyenne ou une garantie chiffrée non mesurée`, () => {
      for (const claim of ["roi:'+22% conversion moyenne'", "roi:'+38% note moyenne'", "roi:'+65% efficacité contenu'", "roi:'SLA 99.9% garanti'"]) {
        expect(src.includes(claim), claim).toBe(false);
      }
    });
    it(`${name} : Monitors sans monitor affiche un état vide honnête (pas de « Performance nominale »)`, () => {
      expect(src).toContain("monitors.length === 0\n        ? fpT('Aucun monitor configuré : ajoutez un site pour démarrer la surveillance.");
      expect(src).toContain("monitors.length === 0\n        ? []");
      expect(src).toContain("v: monitors.length === 0 ? '—' : `${avgLatency}ms`");
    });
    it(`${name} : Hub d'intégrations n'affiche plus « Templates +99 »`, () => {
      expect(src).not.toContain("'+99'");
      expect(src).toContain("statCard('Templates', String(_tplTotal), 'prêts à utiliser', 'up')");
      expect(src).toContain("['templates', '📦 Templates',  String(_tplTotal)]");
      expect(src).toContain("statCard('Templates dispo', String(templates.length)");
    });
    it(`${name} : panneau CRO sans code mort « Prévision de conversion »`, () => {
      const code = src.split("\n").filter((l) => !/^\s{4}"/.test(l)).join("\n");
      expect(code).not.toContain("Prévision de conversion");
      expect(code).not.toContain("Réduire le taux de rebond mobile de 32%");
      expect(code).not.toContain("const forecast = [];");
    });
    it(`${name} : Agency Packs se charge automatiquement à l'ouverture (un seul essai)`, () => {
      const start = src.indexOf("function renderAgencyPacksPanel()");
      const body = src.slice(start, start + 1200);
      expect(body).toContain("!panelState.loaded && !panelState.loading && !panelState.error && !panelState.autoTried");
      expect(body).toContain("panelState.autoTried = true");
      expect(body).toContain("window.FP_V1_ADDON_PANELS.loadAgencyPacks()");
    });
    it(`${name} : Market Intelligence verrouillé / en erreur / en chargement n'affiche pas la sous-navigation générique`, () => {
      expect(src).toContain("const _miSubNavHidden = STATE.route === 'market-intelligence'");
      expect(src).toContain("const subItems = _miSubNavHidden ? null : SUB_NAVS[STATE.route];");
    });
  }
});
