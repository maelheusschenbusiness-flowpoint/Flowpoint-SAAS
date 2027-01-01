/**
 * Anomalie beta 2 n°2 (docs/LIMITATIONS-BETA2.md) : le modal « Créer un rôle » se vide quand un
 * re-render du panneau Permissions recree #fp-role-modal (chargement de /api/permissions, journal
 * d'acces, assignation…) dans la premiere seconde.
 *
 * On execute le VRAI code servi (artifacts/flowpoint-export/dashboard.js) : renderPermissions,
 * _showCreateRoleModal, _submitCreateRole et la sequence de remplacement du contenu de _doRender,
 * dans un DOM simule qui reproduit le remplacement des noeuds (page.innerHTML = …).
 *
 * Seule la copie servie est couverte : `src/frontend/dashboard.js` a diverge et n'est pas servie
 * (docs/LIMITATIONS-BETA2.md §4) ; aucun test existant ne verifie ce comportement sur les deux copies.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

const SERVED = "artifacts/flowpoint-export/dashboard.js";
const src = readFileSync(resolve(process.cwd(), "../flowpoint-export/dashboard.js"), "utf8");

function between(source: string, a: string, b: string): string {
  const i = source.indexOf(a);
  const j = source.indexOf(b, i);
  expect(i, a).toBeGreaterThan(-1);
  expect(j, b).toBeGreaterThan(i);
  return source.slice(i, j);
}

// ── DOM simule minimal : arbre reel de noeuds, innerHTML analyse, remplacement de noeuds ──────
const VOID_TAGS = new Set(["input", "br", "img", "hr", "meta", "link", "source", "col"]);

type Simple = { tag: string; id: string; classes: string[]; attrs: Array<[string, string | null]>; checked: boolean };

function parseSimple(sel: string): Simple {
  const out: Simple = { tag: "", id: "", classes: [], attrs: [], checked: false };
  const re = /^([a-zA-Z][\w-]*)|^#([\w-]+)|^\.([\w-]+)|^\[([^\]=]+)(?:=["']?([^\]"']*)["']?)?\]|^:checked/;
  let rest = sel;
  while (rest) {
    const m = re.exec(rest);
    if (!m) break;
    if (m[1]) out.tag = m[1].toLowerCase();
    else if (m[2]) out.id = m[2];
    else if (m[3]) out.classes.push(m[3]);
    else if (m[4] !== undefined) out.attrs.push([m[4].toLowerCase(), m[5] ?? null]);
    else out.checked = true;
    rest = rest.slice(m[0].length);
  }
  return out;
}

class FakeEl {
  attrs: Record<string, string>;
  children: FakeEl[] = [];
  parentNode: FakeEl | null = null;
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  value = "";
  checked = false;
  private raw = "";

  constructor(public tagName: string, attrs: Record<string, string> = {}) {
    this.attrs = attrs;
    for (const [k, v] of Object.entries(attrs)) {
      if (k === "style") for (const d of v.split(";")) { const p = d.indexOf(":"); if (p > 0) this.style[d.slice(0, p).trim()] = d.slice(p + 1).trim(); }
      if (k.startsWith("data-")) this.dataset[k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = v;
    }
    if (tagName === "input") { this.value = attrs.value ?? ""; this.checked = "checked" in attrs; }
  }

  get id() { return this.attrs.id ?? ""; }
  get className() { return this.attrs.class ?? ""; }
  get innerHTML() { return this.raw; }
  set innerHTML(html: string) { this.raw = html; this.children = parseNodes(html, this); }
  setRaw(html: string) { this.raw = html; }
  getAttribute(name: string) { return this.attrs[name] ?? null; }

  appendChild(child: FakeEl) { child.parentNode = this; this.children.push(child); return child; }
  removeChild(child: FakeEl) { this.children = this.children.filter(c => c !== child); child.parentNode = null; return child; }
  replaceChild(next: FakeEl, prev: FakeEl) {
    const i = this.children.indexOf(prev);
    if (i < 0) throw new Error("replaceChild: node not found");
    this.children[i] = next; next.parentNode = this; prev.parentNode = null;
    return prev;
  }
  remove() { this.parentNode?.removeChild(this); }

  descendants(): FakeEl[] { return this.children.flatMap(c => [c, ...c.descendants()]); }
  matches(s: Simple): boolean {
    if (s.tag && s.tag !== this.tagName) return false;
    if (s.id && s.id !== this.id) return false;
    if (s.classes.some(c => !this.className.split(/\s+/).includes(c))) return false;
    if (s.attrs.some(([n, v]) => (v === null ? !(n in this.attrs) : this.attrs[n] !== v))) return false;
    if (s.checked && !this.checked) return false;
    return true;
  }
  querySelectorAll(sel: string): FakeEl[] {
    let current: FakeEl[] = [this];
    for (const step of sel.trim().split(/\s+/)) {
      const s = parseSimple(step);
      const next: FakeEl[] = [];
      for (const base of current) for (const d of base.descendants()) if (d.matches(s) && !next.includes(d)) next.push(d);
      current = next;
    }
    return current;
  }
  querySelector(sel: string): FakeEl | null { return this.querySelectorAll(sel)[0] ?? null; }
}

function parseNodes(source: string, parent: FakeEl | null): FakeEl[] {
  const roots: FakeEl[] = [];
  const stack: Array<{ el: FakeEl; start: number }> = [];
  let i = 0;
  while (i < source.length) {
    const lt = source.indexOf("<", i);
    if (lt < 0) break;
    if (source.startsWith("<!--", lt)) { const e = source.indexOf("-->", lt); i = e < 0 ? source.length : e + 3; continue; }
    if (source.startsWith("</", lt)) {
      const gt = source.indexOf(">", lt);
      const top = stack.pop();
      if (top) top.el.setRaw(source.slice(top.start, lt));
      i = gt < 0 ? source.length : gt + 1;
      continue;
    }
    const open = /^<([a-zA-Z][\w-]*)/.exec(source.slice(lt, lt + 40));
    if (!open) { i = lt + 1; continue; }
    const tag = open[1].toLowerCase();
    let j = lt + open[0].length;
    const attrs: Record<string, string> = {};
    let selfClose = false;
    while (j < source.length) {
      while (j < source.length && /\s/.test(source[j]!)) j++;
      if (source[j] === "/") { selfClose = true; j++; continue; }
      if (source[j] === ">") { j++; break; }
      const am = /^([^\s=/>]+)(\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]*)))?/.exec(source.slice(j));
      if (!am) { j++; continue; }
      attrs[am[1]!.toLowerCase()] = am[4] ?? am[5] ?? am[6] ?? "";
      j += am[0].length;
    }
    const el = new FakeEl(tag, attrs);
    const top = stack[stack.length - 1];
    if (top) { el.parentNode = top.el; top.el.children.push(el); } else { el.parentNode = parent; roots.push(el); }
    if (!selfClose && !VOID_TAGS.has(tag)) stack.push({ el, start: j });
    i = j;
  }
  while (stack.length) { const t = stack.pop()!; t.el.setRaw(source.slice(t.start)); }
  return roots;
}

// ── Harnais : vrai code de rendu + DOM simule ────────────────────────────────────────────────
const ROLES = [
  { id: "sys-owner", name: "Propriétaire", description: "Accès complet", is_system: true, member_count: 1, color: "#f59e0b" },
  { id: "r-1", name: "SEO Junior", description: "Lecture audits", is_system: false, member_count: 2, color: "#22c55e", permissions: { audits: ["view"] } },
];
const PERM_DATA = (roles = ROLES) => ({
  roles,
  stats: { totalRoles: roles.length, customRoles: roles.filter(r => !r.is_system).length, recentChanges: 0, securityAlerts: 0 },
  resources: ["audits", "monitors", "reports"],
  actions: ["view", "create", "update", "delete", "export", "admin"],
});

function boot(permissions: ReturnType<typeof PERM_DATA> = PERM_DATA()) {
  const body = new FakeEl("body");
  const page = new FakeEl("div", { id: "fp-page" });
  body.appendChild(page);

  const byId = (id: string): FakeEl | null => body.descendants().find(el => el.id === id) ?? null;
  const document = {
    body,
    getElementById: byId,
    querySelectorAll: (sel: string) => body.querySelectorAll(sel),
    querySelector: (sel: string) => body.querySelector(sel),
    createElement: (tag: string) => new FakeEl(tag),
  };

  const createRoleCalls: unknown[] = [];
  const updateRoleCalls: unknown[] = [];
  const toasts: Array<[string, string]> = [];
  const win: Record<string, any> = { FP_DATA: { permissions } };
  const STATE: Record<string, any> = {
    me: { plan: "Pro", addons: { enterprisePermissions: true } },
    route: "permissions", subRoute: null, currentSection: "permissions", team: [],
  };

  const sandbox: Record<string, any> = {
    window: win, document, STATE, console,
    fpT: (s: string) => s,
    escHtml: (s: unknown) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"),
    getLocale: () => "fr",
    aiBlock: () => "",
    statCard: (l: string, v: string) => `<div class="fp-stat" data-label="${l}" data-value="${v}"></div>`,
    showToast: (kind: string, msg: string) => { toasts.push([kind, msg]); },
    fpUpgradeCta: () => {},
    apiFetch: async () => ({}),
    requestAnimationFrame: () => {},
    setTimeout: (fn: () => void) => { fn(); return 0; },
  };
  win.STATE = STATE;
  win.FP_PERMISSIONS_API = {
    load: async () => {},
    createRole: async (p: unknown) => { createRoleCalls.push(p); return { ok: true }; },
    updateRole: async (_id: string, p: unknown) => { updateRoleCalls.push(p); return { ok: true }; },
    deleteRole: async () => ({ ok: true }),
    assignRole: async () => ({ ok: true }),
  };

  const ctx = vm.createContext(sandbox);
  const region = between(src, "// RENDER: PERMISSIONS", "// ── Assign members to a custom role");
  const install = between(src, "  window.__fpAnimationsInitialized = false;", "  requestAnimationFrame(");
  vm.runInContext(
    `${region}\nthis.renderPermissions = renderPermissions;\nthis.installPanelHtml = function(page, html) {\n${install}\n};\n`,
    ctx,
  );

  /** Rendu du panneau Permissions, exactement comme _doRender : calcul du HTML puis remplacement du contenu. */
  const renderPanel = () => { sandbox.installPanelHtml(page, sandbox.renderPermissions()); };
  sandbox.render = renderPanel;

  renderPanel();
  return {
    page, body, document, STATE, win, createRoleCalls, updateRoleCalls, toasts, renderPanel,
    modals: () => body.descendants().filter(el => el.id === "fp-role-modal"),
    openModal: (roleId?: string) => win._showCreateRoleModal(roleId),
    submit: () => win._submitCreateRole() as Promise<void>,
    field: (id: string) => document.getElementById(id),
  };
}

function fillForm(h: ReturnType<typeof boot>, checks: Array<[string, string]>) {
  h.field("role-name")!.value = "SEO Junior 2";
  h.field("role-desc")!.value = "Lecture seule des audits";
  h.field("role-color")!.value = "#22c55e";
  for (const [res, act] of checks) {
    const cb = h.document.querySelector(`#role-perm-matrix input[data-res=${res}][data-act=${act}]`);
    expect(cb, `${res}/${act}`).not.toBeNull();
    cb!.checked = true;
  }
}

const CHECKS: Array<[string, string]> = [["audits", "view"], ["audits", "export"], ["reports", "view"]];

describe(`Permissions — le modal « Créer un rôle » survit aux re-renders du panneau (${SERVED})`, () => {
  it("le panneau rend bien le conteneur du modal et le bouton de creation (droit enterprisePermissions)", () => {
    const h = boot();
    expect(h.modals()).toHaveLength(1);
    expect(h.page.innerHTML).toContain("window._showCreateRoleModal()");
    expect(h.modals()[0]!.style.display).toBe("none");
  });

  it("deux re-renders successifs preservent le modal ouvert, les valeurs saisies et les cases cochees", () => {
    const h = boot();
    h.openModal();
    fillForm(h, CHECKS);
    expect(h.modals()[0]!.style.display).toBe("flex");

    // Re-render n°1 : /api/permissions repond (role supplementaire) — cas du defaut signale.
    h.win.FP_DATA.permissions = PERM_DATA([...ROLES, { id: "r-2", name: "Analyste Junior", description: "Lecture", is_system: false, member_count: 0, color: "#8b5cf6" }]);
    h.renderPanel();
    // Re-render n°2 : un second chargement d'add-on declenche render() a nouveau.
    h.renderPanel();

    const modals = h.modals();
    expect(modals).toHaveLength(1);
    const modal = modals[0]!;
    expect(modal.style.display).toBe("flex");
    expect(modal.parentNode).not.toBeNull();

    expect(h.field("role-name")!.value).toBe("SEO Junior 2");
    expect(h.field("role-desc")!.value).toBe("Lecture seule des audits");
    expect(h.field("role-color")!.value).toBe("#22c55e");
    const checked = h.document.querySelectorAll("#role-perm-matrix input[type=checkbox][data-res]:checked")
      .map(cb => [cb.dataset.res, cb.dataset.act]);
    expect(checked).toEqual(CHECKS);

    // Le reste du panneau s'est bien rafraichi avec les nouvelles donnees.
    const statTotal = h.page.querySelectorAll(".fp-stat").find(s => s.getAttribute("data-label") === "Rôles total");
    expect(statTotal!.getAttribute("data-value")).toBe("3");
    expect(h.page.innerHTML).toContain("Analyste Junior");
  });

  it("le modal d'edition conserve aussi ses valeurs et l'identifiant edite", async () => {
    const h = boot();
    h.openModal("r-1");
    expect(h.field("role-name")!.value).toBe("SEO Junior");
    h.field("role-name")!.value = "SEO Junior renommé";
    h.renderPanel();

    expect(h.modals()).toHaveLength(1);
    expect(h.field("role-name")!.value).toBe("SEO Junior renommé");
    expect(h.win._fpRoleEditId).toBe("r-1");
    await h.submit();
    expect(h.updateRoleCalls).toHaveLength(1);
    expect(h.createRoleCalls).toHaveLength(0);
  });

  it("annuler masque le modal, et une reouverture en creation presente un formulaire vierge", () => {
    const h = boot();
    h.openModal();
    fillForm(h, CHECKS);

    // On execute le vrai gestionnaire « Annuler » du modal.
    const cancel = h.modals()[0]!.querySelectorAll("button").find(b => b.innerHTML.includes("Annuler"))!;
    expect(cancel.getAttribute("onclick")).toBeTruthy();
    vm.runInNewContext(cancel.getAttribute("onclick")!, { document: h.document });
    expect(h.modals()[0]!.style.display).toBe("none");

    // Un re-render apres fermeture ne ressuscite pas le formulaire.
    h.renderPanel();
    expect(h.modals()).toHaveLength(1);
    expect(h.modals()[0]!.style.display).toBe("none");
    expect(h.document.getElementById("role-name")).toBeNull();

    h.openModal();
    expect(h.field("role-name")!.value).toBe("");
    expect(h.field("role-desc")!.value).toBe("");
    expect(h.document.querySelectorAll("#role-perm-matrix input[type=checkbox][data-res]:checked")).toHaveLength(0);
    expect(h.win._fpRoleEditId).toBeNull();
  });

  it("une soumission reussie ferme le modal et appelle createRole exactement une fois", async () => {
    const h = boot();
    h.openModal();
    fillForm(h, CHECKS);
    h.renderPanel();

    await h.submit();

    expect(h.createRoleCalls).toEqual([{
      name: "SEO Junior 2",
      description: "Lecture seule des audits",
      color: "#22c55e",
      permissions: { audits: ["view", "export"], reports: ["view"] },
    }]);
    expect(h.updateRoleCalls).toHaveLength(0);
    expect(h.modals()).toHaveLength(1);
    expect(h.modals()[0]!.style.display).toBe("none");
    expect(h.document.getElementById("role-name")).toBeNull();
    expect(h.toasts.map(t => t[0])).toEqual(["success"]);
  });

  it("quitter Permissions ne laisse aucun modal visible", () => {
    const h = boot();
    h.openModal();
    fillForm(h, CHECKS);

    // Navigation vers une autre section : _doRender remplace le contenu sans appeler renderPermissions.
    h.STATE.route = "overview";
    h.STATE.currentSection = "overview";
    (h as any).page.innerHTML = '<div class="fp-page-animated"><div id="fp-overview">Vue d’ensemble</div></div>';
    expect(h.modals()).toHaveLength(0);

    // Retour sur Permissions : formulaire vierge, un seul conteneur, referme.
    h.STATE.route = "permissions";
    h.STATE.currentSection = "permissions";
    h.renderPanel();
    expect(h.modals()).toHaveLength(1);
    expect(h.modals()[0]!.style.display).toBe("none");
    expect(h.document.getElementById("role-name")).toBeNull();
  });

  it("aucun doublon de conteneur ni de gestionnaire apres cinq re-renders avec modal ouvert", () => {
    const h = boot();
    h.openModal();
    fillForm(h, CHECKS);
    for (let i = 0; i < 5; i++) h.renderPanel();

    expect(h.modals()).toHaveLength(1);
    expect(h.document.querySelectorAll("#role-name")).toHaveLength(1);
    expect(h.document.querySelectorAll("#role-perm-matrix")).toHaveLength(1);
    expect(h.modals()[0]!.querySelectorAll("button[onclick]").filter(b => b.getAttribute("onclick")!.includes("_submitCreateRole"))).toHaveLength(1);
    expect(h.page.querySelectorAll(".fp-stat")).toHaveLength(4);
  });
});
