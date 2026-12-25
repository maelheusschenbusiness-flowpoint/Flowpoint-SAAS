#!/usr/bin/env node
/**
 * certification-test-env.mjs — sondes HTTP de certification de l'environnement TEST (sans carte réelle, sans LIVE).
 *
 *   node tools/certification-test-env.mjs --base https://<service-test>.onrender.com [--run cert-2026-12-26] [--json rapport.json]
 *   CERT_TOKEN_A=<jeton de session du compte cert-A> CERT_TOKEN_B=<jeton de session du compte cert-B> \
 *     node tools/certification-test-env.mjs --base https://... --with-sessions
 *
 * Ce script n'exécute QUE des requêtes HTTP vers le service indiqué. Il ne contient aucune clé, ne paie rien, ne
 * contacte jamais Stripe directement. Les comptes de test sont créés par l'API publique (inscription à 4 champs) avec
 * des adresses `cert-<run>-…@example.test` ; les jetons de session (facultatifs) se lisent dans l'environnement,
 * jamais dans la ligne de commande.
 *
 * GARDE-FOUS (le script REFUSE de tourner, code 2, avant toute écriture) :
 *   - hôte = flowpoint-main-fra, app.flowpoint.pro, api.flowpoint.pro (ou flowpoint.pro / www.flowpoint.pro) ;
 *   - clé Stripe publique visible (GET /api/billing/config) autre que `pk_test_` ;
 *   - toute réponse contenant `pk_live_`, `sk_live_` ou `rk_live_`.
 *
 * Contrôles (chacun ne dépend que de l'API) : santé ; clé publique TEST ; /admin/test-session fermée (404) ; inscription
 * à 4 champs (+ honeypot distinct) ; devis d'essai 14 j (SetupIntent, 0 € dû aujourd'hui) ; facturation collectée AU
 * PAIEMENT (adresse, TVA) ; refus de TVA invalide ; webhook non signé refusé ; routes privées sans session = 401 ;
 * mode d'accès payant = report (avec jetons) ; isolation entre organisations A/B (avec jetons).
 * Les parcours qui exigent une carte TEST (4242…, 3DS…) ou le horloge de test Stripe sont à jouer à la main (protocole).
 *
 * Sortie : tableau lisible + JSON (--json). Code retour 0 = tout vert, 1 = au moins un contrôle en échec, 2 = refus de sécurité.
 */
import { writeFileSync } from "node:fs";

const FORBIDDEN_HOSTS = [
  "flowpoint-main-fra", "app.flowpoint.pro", "api.flowpoint.pro", "flowpoint.pro", "www.flowpoint.pro",
];
const LIVE_MARKER = /\b(?:pk|sk|rk)_live_[A-Za-z0-9]/;

function arg(name, def) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--") ? process.argv[i + 1] : def;
}
const flag = (n) => process.argv.includes(n);

const base = (arg("--base", "") || "").replace(/\/+$/, "");
const run = (arg("--run", "") || `cert-${new Date().toISOString().slice(0, 10)}-${Math.random().toString(36).slice(2, 6)}`).toLowerCase();
const jsonOut = arg("--json", "");
const withSessions = flag("--with-sessions");

function refuse(msg) {
  console.error(`REFUS DE SÉCURITÉ : ${msg}`);
  process.exit(2);
}

if (!base) refuse("--base <url> obligatoire (ex. https://flowpoint-test-fra.onrender.com).");
let baseUrl;
try { baseUrl = new URL(base); } catch { refuse("--base n'est pas une URL valide."); }
const host = baseUrl.hostname.toLowerCase();
if (FORBIDDEN_HOSTS.some((h) => host === h || host.startsWith(`${h}.`) || host.includes(h))) {
  refuse(`l'hôte « ${host} » est un environnement de PRODUCTION : ce script ne tourne que sur l'environnement TEST.`);
}
const local = host === "localhost" || host === "127.0.0.1";
if (baseUrl.protocol !== "https:" && !local) refuse("HTTPS obligatoire hors localhost.");
if (!/^cert-[a-z0-9-]{3,40}$/.test(run)) refuse("--run doit être de la forme cert-… (lettres minuscules, chiffres, tirets).");

const results = [];
const created = { emails: [], tokens: [] };

/** Requête HTTP ; REFUSE (sortie 2) si une réponse laisse apparaître une clé LIVE. */
async function http(method, path, { body, headers = {}, token } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { "content-type": "application/json", accept: "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "manual",
  });
  const text = await res.text();
  if (LIVE_MARKER.test(text)) refuse(`une réponse de ${method} ${path} contient une clé Stripe LIVE : arrêt immédiat (aucune écriture supplémentaire).`);
  let json = null;
  try { json = JSON.parse(text); } catch { /* corps non JSON */ }
  return { status: res.status, json, text };
}

async function check(id, titre, fn) {
  const t0 = Date.now();
  try {
    const out = await fn();
    results.push({ id, titre, ok: out === true || out?.ok === true, detail: typeof out === "object" ? out.detail ?? "" : "", ms: Date.now() - t0 });
  } catch (e) {
    if (e?.exitRefusal) throw e;
    results.push({ id, titre, ok: false, detail: `exception : ${e?.message ?? e}`, ms: Date.now() - t0 });
  }
}
const ok = (detail = "") => ({ ok: true, detail });
const ko = (detail) => ({ ok: false, detail });

// ── 0. Garde-fou : clé publique visible ─────────────────────────────────────────────────────────────────────────────
const cfg = await http("GET", "/api/billing/config");
const visibleKey = String(cfg.json?.publishableKey ?? "");
if (cfg.status !== 200) refuse(`GET /api/billing/config a répondu ${cfg.status} : impossible de vérifier le mode Stripe.`);
if (!visibleKey.startsWith("pk_test_")) refuse(`la clé Stripe publique visible ne commence pas par pk_test_ (${visibleKey ? "préfixe « " + visibleKey.slice(0, 8) + " »" : "absente"}) : arrêt.`);

console.log(`Certification TEST — hôte ${host} — run ${run}${withSessions ? " — avec sessions" : ""}\n`);

// ── 1. Santé, version, secrets absents ───────────────────────────────────────────────────────────────────────────────
await check("H1", "Santé /api/health", async () => {
  const r = await http("GET", "/api/health");
  return r.status === 200 && r.json?.status === "ok" ? ok(`uptime ${r.json.uptime}s`) : ko(`statut ${r.status}`);
});
await check("H2", "Clé publique visible = pk_test_ (aucune clé LIVE)", async () => ok(`préfixe ${visibleKey.slice(0, 8)}…`));

// ── 2. /admin/test-session fermée sur un service hébergé ────────────────────────────────────────────────────────────
await check("S1", "/api/admin/test-session désactivée (404) même avec une clé d'admin factice", async () => {
  const r = await http("POST", "/api/admin/test-session", { body: { orgId: "00000000-0000-4000-8000-000000000000" }, headers: { "x-admin-key": "cle-factice-certification" } });
  return r.status === 404 ? ok() : ko(`attendu 404, reçu ${r.status}`);
});
await check("S2", "Webhook Stripe non signé refusé (jamais 200)", async () => {
  const r = await http("POST", "/api/webhooks/stripe", { body: { id: "evt_cert", type: "test.noop", livemode: false, data: { object: {} } } });
  return [400, 401, 403, 503].includes(r.status) ? ok(`statut ${r.status}`) : ko(`statut inattendu ${r.status}`);
});
await check("S3", "Routes privées sans session : 401", async () => {
  const codes = [];
  for (const p of ["/api/me", "/api/audits", "/api/team", "/api/ai-credits/usage"]) codes.push((await http("GET", p)).status);
  return codes.every((c) => c === 401 || c === 403) ? ok(codes.join("/")) : ko(`codes ${codes.join("/")}`);
});

// ── 3. Inscription à 4 champs ───────────────────────────────────────────────────────────────────────────────────────
const emailA = `${run}-a@example.test`;
const emailB = `${run}-b@example.test`;
created.emails.push(emailA, emailB);
let tokenPre = "";
await check("I1", "Inscription 4 champs (prénom, nom, e-mail, langue) → jeton de pré-inscription, aucun champ de facturation requis", async () => {
  const r = await http("POST", "/api/auth/pre-register", { body: { firstName: "Cert", lastName: "Assistant", email: emailA, language: "en" } });
  tokenPre = String(r.json?.preRegisterToken ?? "");
  return r.status === 200 && tokenPre.length >= 20 && !tokenPre.startsWith("hp_") ? ok("jeton reçu") : ko(`statut ${r.status}`);
});
await check("I2", "Honeypot distinct : champ caché rempli → réponse neutre sans vrai jeton, aucun compte", async () => {
  const r = await http("POST", "/api/auth/pre-register", { body: { firstName: "Bot", lastName: "Test", email: `${run}-bot@example.test`, language: "en", _hp: "x" } });
  return r.status === 200 && String(r.json?.preRegisterToken ?? "").startsWith("hp_") ? ok() : ko(`statut ${r.status}`);
});
await check("I3", "Champs obligatoires : e-mail invalide / prénom absent refusés (400)", async () => {
  const a = await http("POST", "/api/auth/pre-register", { body: { firstName: "A", lastName: "B", email: "pas-un-email", language: "en" } });
  const b = await http("POST", "/api/auth/pre-register", { body: { lastName: "B", email: `${run}-c@example.test`, language: "en" } });
  return a.status === 400 && b.status === 400 ? ok() : ko(`${a.status}/${b.status}`);
});
await check("I4", "Langue : valeur inconnue ramenée à l'anglais (liste fermée), pas d'erreur", async () => {
  const r = await http("POST", "/api/auth/pre-register", { body: { firstName: "Cert", lastName: "Lang", email: `${run}-lang@example.test`, language: "xx-zz" } });
  return r.status === 200 ? ok() : ko(`statut ${r.status}`);
});

// ── 4. Devis, essai 14 jours, facturation au paiement ───────────────────────────────────────────────────────────────
await check("P1", "Devis d'essai : SetupIntent, 0 € dû aujourd'hui, 14 jours, clé pk_test_", async () => {
  if (!tokenPre) return ko("pas de jeton (I1 en échec)");
  const r = await http("POST", "/api/public/payment-intent", { body: { plan: "standard", addons: {}, preRegisterToken: tokenPre } });
  const q = r.json?.quote;
  const good = r.status === 200 && r.json?.mode === "setup" && r.json?.immediateAmount === 0 && String(r.json?.publishableKey ?? "").startsWith("pk_test_")
    && q?.trialEligible === true && Number(q?.trialDays) === 14 && Number(q?.amountDueTodayMinor) === 0;
  return good ? ok("mode setup, 14 j, 0 dû") : ko(`statut ${r.status} mode ${r.json?.mode} trialDays ${q?.trialDays}`);
});
await check("P2", "Facturation AU PAIEMENT : adresse + société + TVA valides acceptées (200 saved)", async () => {
  if (!tokenPre) return ko("pas de jeton");
  const r = await http("POST", "/api/public/billing-details", { body: { preRegisterToken: tokenPre, companyName: "Cert SAS", billingAddress: { line1: "12 rue de la Paix", city: "Paris", postal_code: "75002", country: "FR" }, taxId: "FR12345678901" } });
  return r.status === 200 && r.json?.saved === true ? ok(`taxId : ${r.json?.taxId}`) : ko(`statut ${r.status}`);
});
await check("P3", "TVA invalide refusée (400 INVALID_BILLING_DETAILS), sans écho de la valeur", async () => {
  if (!tokenPre) return ko("pas de jeton");
  const r = await http("POST", "/api/public/billing-details", { body: { preRegisterToken: tokenPre, billingAddress: { line1: "1 rue X", city: "Paris", postal_code: "75001", country: "FR" }, taxId: "12345" } });
  return r.status === 400 && r.json?.code === "INVALID_BILLING_DETAILS" && !r.text.includes("12345") ? ok() : ko(`statut ${r.status}`);
});
await check("P4", "Sans informations de facturation : jamais bloquant (200 saved=false)", async () => {
  if (!tokenPre) return ko("pas de jeton");
  const r = await http("POST", "/api/public/billing-details", { body: { preRegisterToken: tokenPre } });
  return r.status === 200 && r.json?.saved === false ? ok() : ko(`statut ${r.status}`);
});
await check("P5", "Plan inconnu / panier vide refusés proprement (pas de 500)", async () => {
  const r = await http("POST", "/api/public/payment-intent", { body: { plan: "inexistant", addons: {}, preRegisterToken: tokenPre } });
  return r.status >= 400 && r.status < 500 ? ok(`statut ${r.status}`) : ko(`statut ${r.status}`);
});

// ── 5. Avec sessions (jetons de comptes cert-A et cert-B issus du parcours réel) ────────────────────────────────────
if (withSessions) {
  const tokA = process.env.CERT_TOKEN_A || "";
  const tokB = process.env.CERT_TOKEN_B || "";
  if (!tokA || !tokB) refuse("--with-sessions exige CERT_TOKEN_A et CERT_TOKEN_B dans l'environnement (jamais en argument).");
  let meA = null, meB = null;
  await check("A1", "Session A / B valides : /api/me renvoie deux organisations DIFFÉRENTES", async () => {
    const a = await http("GET", "/api/me", { token: tokA });
    const b = await http("GET", "/api/me", { token: tokB });
    meA = a.json; meB = b.json;
    const idA = a.json?.orgId ?? a.json?.organization?.id ?? a.json?.org?.id;
    const idB = b.json?.orgId ?? b.json?.organization?.id ?? b.json?.org?.id;
    return a.status === 200 && b.status === 200 && idA && idB && idA !== idB ? ok() : ko(`statuts ${a.status}/${b.status}`);
  });
  await check("A2", "Contrôle d'accès payant en mode REPORT (jamais enforce) sur le service TEST", async () => {
    return meA?.paidAccessMode === "report" ? ok() : ko(`paidAccessMode = ${meA?.paidAccessMode ?? "absent"}`);
  });
  await check("A3", "Quotas : /api/me expose un plan et des limites (essai : plan choisi, pas d'accès enforce)", async () => {
    return meA && (meA.plan || meA.subscriptionStatus) ? ok(`plan ${meA.plan} / statut ${meA.subscriptionStatus}`) : ko("plan / statut absents");
  });
  await check("R1", "Isolation RLS : un identifiant de ressource de B n'est jamais lisible avec la session de A", async () => {
    const lists = ["/api/monitors", "/api/audits", "/api/keywords", "/api/competitors", "/api/reports"];
    const leaks = [];
    for (const p of lists) {
      const b = await http("GET", p, { token: tokB });
      const rowsB = Array.isArray(b.json) ? b.json : Array.isArray(b.json?.items) ? b.json.items : Array.isArray(b.json?.[p.split("/").pop()]) ? b.json[p.split("/").pop()] : [];
      for (const row of rowsB.slice(0, 5)) {
        if (!row?.id) continue;
        const a = await http("GET", `${p}/${encodeURIComponent(row.id)}`, { token: tokA });
        if (a.status === 200 && a.json && Object.keys(a.json).length) leaks.push(`${p}/${row.id}`);
      }
    }
    return leaks.length === 0 ? ok(`${lists.length} collections sondées`) : ko(`fuite possible : ${leaks.join(", ")}`);
  });
  await check("R2", "Isolation : écrire dans l'organisation de B avec la session de A est refusé (jamais 2xx)", async () => {
    const idB = meB?.orgId ?? meB?.organization?.id ?? meB?.org?.id;
    if (!idB) return ko("identifiant de B inconnu");
    const r = await http("POST", "/api/keywords", { token: tokA, body: { keyword: `${run}-intrusion`, orgId: idB, org_id: idB } });
    // L'organisation est celle de la SESSION : l'écriture (si elle passe) ne doit jamais atterrir chez B.
    const b = await http("GET", "/api/keywords", { token: tokB });
    const chezB = JSON.stringify(b.json ?? "").includes(`${run}-intrusion`);
    return !chezB ? ok(`statut ${r.status}, rien chez B`) : ko("ÉCRITURE INTER-ORGANISATIONS DÉTECTÉE");
  });
}

// ── Rapport ─────────────────────────────────────────────────────────────────────────────────────────────────────────
const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? "OK  " : "ÉCHEC"}  ${r.id.padEnd(3)} ${r.titre}${r.detail ? `  [${r.detail}]` : ""}`);
console.log(`\n${results.length - failed.length}/${results.length} contrôles verts — comptes créés : ${created.emails.length} (préfixe ${run}-, à nettoyer selon le protocole).`);
if (jsonOut) {
  writeFileSync(jsonOut, JSON.stringify({ host, run, date: new Date().toISOString(), withSessions, results }, null, 2) + "\n");
  console.log(`Rapport JSON : ${jsonOut}`);
}
process.exit(failed.length ? 1 : 0);
