/**
 * Conversion B — la page d'inscription mesuree par `funnel-tracking.js`.
 *
 * `signin.html` charge deja ce script : c'est lui qui doit signaler le
 * formulaire affiche (`signup_started`), la premiere saisie
 * (`signup_form_engaged`) et joindre le `fp_lid` opaque que la page a range dans
 * sessionStorage. Le script reel est execute dans un bac a sable.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Script } from "node:vm";

const SCRIPT = readFileSync(join(process.cwd(), "../flowpoint-export/funnel-tracking.js"), "utf8");
const FP_LID = "TestLeadFp_0000000004D";

interface Options { clock?: { t: number }; path?: string; consent?: boolean; fpLid?: string | null; signupHidden?: boolean; withForm?: boolean; search?: string; stored?: Record<string, string> }

function executer(o: Options = {}) {
  const envois: Record<string, unknown>[] = [];
  const ecouteurs: Record<string, Array<() => void>> = {};
  const form = { addEventListener: (type: string, fn: () => void) => { (ecouteurs[type] ??= []).push(fn); } };
  const cookies = new Map<string, string>();
  if (o.consent !== false) cookies.set("fp_analytics_consent", "accepted");
  const local = new Map<string, string>(Object.entries(o.stored ?? {}));
  const session = new Map<string, string>();
  if (o.fpLid) session.set("fp_lid", o.fpLid);
  const fetch = (_url: string, init: { body: string }) => {
    envois.push(JSON.parse(init.body) as Record<string, unknown>);
    return { catch: () => undefined };
  };
  const surFenetre: Record<string, Array<() => void>> = {};
  const minuteries: Array<() => void> = [];
  const horloge = o.clock ?? { t: 1_000_000 };
  const contexte: Record<string, unknown> = {
    Date: { now: () => horloge.t },
    setTimeout: (fn: () => void) => { minuteries.push(fn); return 0; },
    URL, URLSearchParams, JSON, Set, Element: class {}, HTMLAnchorElement: class {},
    crypto: { randomUUID: () => "11111111-1111-4111-8111-111111111111" },
    location: { pathname: o.path ?? "/signin.html", search: o.search ?? "", hostname: "app.flowpoint.pro", href: "https://app.flowpoint.pro/signin.html" },
    document: {
      // Comme un navigateur : ecrire `document.cookie` AJOUTE un cookie, sans
      // effacer les autres.
      get cookie() { return [...cookies].map(([k, v]) => `${k}=${v}`).join("; "); },
      set cookie(value: string) {
        const [pair] = value.split(";");
        const i = pair!.indexOf("=");
        cookies.set(pair!.slice(0, i).trim(), pair!.slice(i + 1));
      },
      addEventListener: () => undefined,
      getElementById: (id: string) => {
        if (id === "signup-screen") return { style: { display: o.signupHidden ? "none" : "" } };
        if (id === "signup-form") return o.withForm === false ? null : form;
        return null;
      },
    },
    localStorage: { getItem: (k: string) => local.get(k) ?? null, setItem: (k: string, v: string) => local.set(k, v) },
    sessionStorage: { getItem: (k: string) => session.get(k) ?? null, setItem: (k: string, v: string) => session.set(k, v) },
    window: {
      fetch,
      addEventListener: (t: string, fn: () => void) => { (surFenetre[t] ??= []).push(fn); },
      removeEventListener: (t: string, fn: () => void) => {
        surFenetre[t] = (surFenetre[t] ?? []).filter((f) => f !== fn);
      },
    },
  };
  new Script(SCRIPT).runInNewContext(contexte);
  const saisir = () => (ecouteurs["input"] ?? []).forEach((fn) => fn());
  const fenetre = contexte["window"] as { fetch: (u: string, i: { body: string }) => unknown };
  const interagir = (t = "scroll") => (surFenetre[t] ?? []).slice().forEach((fn) => fn());
  const avancer = () => minuteries.splice(0).forEach((fn) => fn());
  return { envois, saisir, local, fenetre, interagir, avancer, horloge };
}

describe("page d'inscription : formulaire affiche, puis premiere saisie", () => {
  it("le formulaire affiche emet signup_started avec le fp_lid", () => {
    const { envois } = executer({ fpLid: FP_LID });
    expect(envois).toHaveLength(1);
    expect(envois[0]).toMatchObject({ etape: "signup_started", fp_lid: FP_LID });
    expect(envois[0]!["visiteurId"]).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("la premiere saisie emet signup_form_engaged, une seule fois", () => {
    const { envois, saisir } = executer({ fpLid: FP_LID });
    saisir(); saisir(); saisir();
    expect(envois.map((e) => e["etape"])).toEqual(["signup_started", "signup_form_engaged"]);
    expect(envois[1]).toMatchObject({ fp_lid: FP_LID });
  });

  it("sans consentement, rien ne part — ni affichage, ni saisie", () => {
    const { envois, saisir } = executer({ consent: false, fpLid: FP_LID });
    saisir();
    expect(envois).toHaveLength(0);
  });

  it("un fp_lid absent ou mal forme n'est jamais transmis", () => {
    for (const fpLid of [null, "trop-court", "email@example.com"]) {
      const { envois } = executer({ fpLid });
      expect(envois[0]).not.toHaveProperty("fp_lid");
    }
  });

  it("le retour Google masque le formulaire : aucun affichage compte", () => {
    const { envois } = executer({ signupHidden: true });
    expect(envois).toHaveLength(0);
  });

  it("les autres pages gardent leur comportement", () => {
    // La page tarifs n'emet qu'apres un signal humain (voir plus bas).
    const tarifs = executer({ path: "/pricing.html" });
    expect(tarifs.envois).toHaveLength(0);
    tarifs.horloge.t += 2500; tarifs.interagir();
    expect(tarifs.envois.map((e) => e["etape"])).toEqual(["tarifs_vus"]);
    // checkout.html redirige vers signin.html, qui compte deja l'affichage : plus de double compte.
    expect(executer({ path: "/checkout.html" }).envois).toHaveLength(0);
    expect(executer({ path: "/dashboard.html" }).envois).toHaveLength(0);
  });
});

describe("campagne UTM (Instagram) : lue de l'URL, gardee en premiere touche, envoyee", () => {
  const SEARCH = "?fp_vid=fp-abc-123&fp_source=social&utm_source=Instagram&utm_medium=social&utm_campaign=reel_oct";

  it("les utm de l'URL partent normalises avec l'etape, et sont ranges", () => {
    const { envois, local } = executer({ search: SEARCH });
    expect(envois[0]).toMatchObject({
      etape: "signup_started", source: "social",
      utm_source: "instagram", utm_medium: "social", utm_campaign: "reel_oct",
    });
    expect(JSON.parse(local.get("fp_funnel_campaign")!)).toEqual({
      utm_source: "instagram", utm_medium: "social", utm_campaign: "reel_oct",
    });
  });

  it("premiere touche : la campagne deja rangee l'emporte sur l'URL", () => {
    const { envois } = executer({
      search: "?utm_source=google&utm_campaign=autre",
      stored: { fp_funnel_campaign: JSON.stringify({ utm_source: "instagram", utm_campaign: "reel_oct" }) },
    });
    expect(envois[0]).toMatchObject({ utm_source: "instagram", utm_campaign: "reel_oct" });
    expect(envois[0]).not.toHaveProperty("utm_medium");
  });

  it("une valeur invalide est ignoree, jamais transmise", () => {
    const { envois } = executer({ search: "?utm_source=instagram&utm_campaign=jean%40example.com" });
    expect(envois[0]).toMatchObject({ utm_source: "instagram" });
    expect(envois[0]).not.toHaveProperty("utm_campaign");
  });

  it("sans consentement : ni envoi, ni stockage", () => {
    const { envois, local } = executer({ consent: false, search: SEARCH });
    expect(envois).toHaveLength(0);
    expect(local.has("fp_funnel_campaign")).toBe(false);
  });

  it("compatibilite : sans utm, le corps envoye n'a aucune cle utm", () => {
    const { envois } = executer({});
    for (const cle of ["utm_source", "utm_medium", "utm_campaign"]) expect(envois[0]).not.toHaveProperty(cle);
  });

  it("l'inscription (pre-register) et le checkout recoivent la campagne avec visiteurId", () => {
    for (const chemin of ["/api/auth/pre-register", "/api/public/checkout-session", "/api/public/payment-intent"]) {
      const { envois, fenetre } = executer({ path: "/dashboard.html", search: SEARCH });
      fenetre.fetch(chemin, { body: JSON.stringify({ email: "x" }) });
      expect(envois.at(-1), chemin).toMatchObject({
        email: "x", source: "social", utm_source: "instagram", utm_medium: "social", utm_campaign: "reel_oct",
      });
      expect(envois.at(-1)!["visiteurId"]).toBeTruthy();
    }
  });
});

describe("envoi et echec du formulaire (production)", () => {
  const SIGNIN = readFileSync(join(process.cwd(), "../flowpoint-export/signin.html"), "utf8");
  it("l'envoi suit toutes les validations et precede le POST", () => {
    const envoi = SIGNIN.indexOf("fpF('signup_submitted')");
    expect(envoi).toBeGreaterThan(SIGNIN.indexOf("fpF('signup_failed','missing_postal_code')"));
    expect(envoi).toBeLessThan(SIGNIN.indexOf("fetch('/api/auth/pre-register'"));
  });
  it("chaque famille emise est dans la liste fermee", async () => {
    const { CATEGORIES_ECHEC } = await import("../services/funnel-events.js");
    const cats = [...SIGNIN.matchAll(/fpF\('signup_failed',\s*'([a-z_]+)'\)/g)].map((m) => m[1]!);
    expect(cats.length).toBe(10);
    for (const c of [...cats, "account_exists", "conflict", "rate_limited", "server_error", "client_error"]) {
      expect(CATEGORIES_ECHEC.has(c)).toBe(true);
    }
  });
});

describe("le crochet de la page d'inscription", () => {
  it("n'expose que l'envoi et l'echec, toujours soumis au consentement", () => {
    const suivi = readFileSync(join(process.cwd(), "../flowpoint-export/funnel-tracking.js"), "utf8");
    const hook = suivi.slice(suivi.indexOf("window.fpFunnelSend"), suivi.indexOf("window.fpFunnelSend") + 220);
    expect(hook).toContain('step === "signup_submitted"');
    expect(hook).toContain('step === "signup_failed"');
    expect(hook).not.toContain("= send;");
  });
});

describe("vue de page : signal humain exige (filtre robots sans defi JS)", () => {
  it("le simple chargement de la page d'accueil n'emet rien", () => {
    const { envois } = executer({ path: "/", fpLid: FP_LID });
    expect(envois).toHaveLength(0);
  });

  it("une interaction apres 2 s emet landing_vue une fois, avec interaction et duree", () => {
    const r = executer({ path: "/", fpLid: FP_LID });
    r.horloge.t += 3500;
    r.interagir("scroll"); r.interagir("pointermove");
    expect(r.envois).toHaveLength(1);
    expect(r.envois[0]).toMatchObject({ etape: "landing_vue", interaction: true, dwellMs: 3500, fp_lid: FP_LID });
  });

  it("une interaction trop tot attend les 2 s avant d'emettre", () => {
    const r = executer({ path: "/pricing.html", fpLid: FP_LID });
    r.horloge.t += 300;
    r.interagir("pointerdown");
    expect(r.envois).toHaveLength(0);
    r.horloge.t += 2000;
    r.avancer();
    expect(r.envois.map((e) => e["etape"])).toEqual(["tarifs_vus"]);
    expect(r.envois[0]).toMatchObject({ interaction: true });
  });

  it("sans consentement, aucune vue meme apres interaction", () => {
    const r = executer({ path: "/", consent: false, fpLid: FP_LID });
    r.horloge.t += 5000; r.interagir();
    expect(r.envois).toHaveLength(0);
  });
});
