/**
 * Garde-fous de configuration de securite (constat C-15, audit du 08/11/2026).
 *
 * Trois defauts permissifs existaient :
 *   1. `NODE_ENV` vaut « development » quand la variable est absente (lib/env.ts) ;
 *   2. `requireAuth` laissait passer un jeton INVALIDE quand `API_SECRET_KEY`
 *      etait absente hors production ;
 *   3. `JWT_SECRET` avait un repli code en dur (services/sessions.ts,
 *      services/google-service.ts) : un secret public signe des sessions.
 *
 * Ce module est volontairement sans dependance (ni logger, ni base) pour etre
 * importable partout et testable seul.
 *
 * Environnements reels (render.yaml) : `flowpoint-test` pose NODE_ENV=test,
 * le service de production NODE_ENV=production ; la CI pose NODE_ENV=test. Les
 * valeurs presentes dans Render ne sont pas lisibles depuis le depot : seules
 * les anomalies SANS risque de panne sont donc fatales par defaut ; les autres
 * sont journalisees, et deviennent fatales avec SECURITY_STRICT_STARTUP=true.
 */

type Env = Record<string, string | undefined>;

const REPLI_JWT_TEST = "test-only-jwt-secret-never-used-outside-vitest";

/** Vrai quand le processus tourne sur Render (variable posee par la plateforme). */
export function isRenderRuntime(e: Env = process.env): boolean {
  return Boolean(e["RENDER"]) || Boolean(e["RENDER_SERVICE_NAME"]);
}

/**
 * Le contournement « API privee ouverte » demande une intention declaree, et
 * n'est jamais honore en production ni sur Render.
 */
export function devAuthBypassAllowed(e: Env = process.env): boolean {
  return e["ALLOW_UNAUTHENTICATED_DEV"] === "true" && e["NODE_ENV"] !== "production" && !isRenderRuntime(e);
}

/** Marqueurs de plateformes d'hebergement (en plus de Render) : aucune ne doit jamais exposer /admin/test-session. */
const HOSTED_MARKERS = [
  "RENDER", "RENDER_SERVICE_NAME", "RENDER_EXTERNAL_URL", "RENDER_EXTERNAL_HOSTNAME", "RENDER_INSTANCE_ID",
  "FLY_APP_NAME", "VERCEL", "K_SERVICE", "DYNO", "RAILWAY_ENVIRONMENT", "REPLIT_DEPLOYMENT",
] as const;

/** Vrai quand le processus tourne en production OU sur une plateforme d'hebergement (Render compris). */
export function isHostedRuntime(e: Env = process.env): boolean {
  return e["NODE_ENV"] === "production" || HOSTED_MARKERS.some((k) => Boolean(e[k]));
}

/** Vrai quand Stripe est (ou peut etre) en mode LIVE : cle live presente, ou absence de mode TEST explicite avec une cle. */
export function isStripeLiveMode(e: Env = process.env): boolean {
  const liveKey = /^(sk|rk|pk)_live_/;
  const keys = [e["STRIPE_SECRET_KEY"], e["STRIPE_LIVE_API_KEY"], e["STRIPE_API_KEY"], e["STRIPE_PUBLISHABLE_KEY"], e["PUBLIC_STRIPE_API_KEY"]];
  if (keys.some((k) => typeof k === "string" && liveKey.test(k.trim()))) return true;
  // Mode TEST non declare alors qu'une cle de production existe : on considere LIVE (echec ferme).
  const testMode = e["STRIPE_TEST_MODE"] === "true";
  return !testMode && Boolean((e["STRIPE_SECRET_KEY"] || e["STRIPE_LIVE_API_KEY"] || "").trim());
}

/**
 * POST /api/admin/test-session — DESACTIVEE DEFINITIVEMENT en production (decision du proprietaire).
 *
 * Inconditionnellement INATTEIGNABLE (404) quand NODE_ENV=production, sur Render / toute plateforme d'hebergement, ou si
 * Stripe est en mode LIVE : AUCUNE variable ne la reactive dans ces cas (l'ancienne ADMIN_TEST_SESSION_ENABLED=true n'y
 * a plus aucun effet). Conservee pour les environnements ISOLES (CI, machine locale, base jetable) : il faut alors
 * ADMIN_TEST_SESSION_ENABLED=true (variable explicite) ET une ADMIN_KEY valide ; chaque emission est journalisee
 * (sans le jeton). Outils tools/record-*.mjs : usage reserve a ces environnements isoles.
 */
export function adminTestSessionAllowed(e: Env = process.env): boolean {
  if (isHostedRuntime(e)) return false;
  if (isStripeLiveMode(e)) return false;
  return e["ADMIN_TEST_SESSION_ENABLED"] === "true";
}

/**
 * Secret de signature des sessions / de chiffrement des jetons Google.
 * Aucun repli code en dur : hors tests, un secret absent leve une erreur.
 */
export function resolveJwtSecret(e: Env = process.env): string {
  const valeur = e["JWT_SECRET"];
  if (valeur && valeur.trim()) return valeur;
  if (e["NODE_ENV"] === "test") return REPLI_JWT_TEST;
  throw new Error("JWT_SECRET est absent : refus de demarrer avec un secret par defaut.");
}

/**
 * Secret de signature des jetons Behavioral (ingestion publique) : JWT_SECRET, a defaut
 * SESSION_SECRET. Echec FERME : hors NODE_ENV=test, l'absence des deux leve une erreur
 * (plus de secret de repli public en dur). Une valeur vide ou blanche est consideree absente.
 */
export function resolveSessionSigningSecret(e: Env = process.env): string {
  for (const nom of ["JWT_SECRET", "SESSION_SECRET"] as const) {
    const v = e[nom];
    if (v && v.trim()) return v;
  }
  if (e["NODE_ENV"] === "test") return REPLI_JWT_TEST;
  throw new Error("JWT_SECRET et SESSION_SECRET sont absents : refus de signer avec un secret par defaut.");
}

export interface SecurityConfigReport {
  fatal: string[];
  warnings: string[];
}

export function evaluateSecurityConfig(e: Env = process.env): SecurityConfigReport {
  const fatal: string[] = [];
  const warnings: string[] = [];
  const rawNodeEnv = e["NODE_ENV"];
  const deployed = isRenderRuntime(e);
  const prod = rawNodeEnv === "production";

  if (!e["JWT_SECRET"]?.trim() && rawNodeEnv !== "test") {
    fatal.push("JWT_SECRET absent : les sessions ne peuvent pas etre signees de facon sure.");
  }
  if (deployed && !rawNodeEnv?.trim()) {
    warnings.push("NODE_ENV absent sur Render : le defaut « development » s'applique et desactive des garde-fous.");
  }
  if (e["ALLOW_UNAUTHENTICATED_DEV"] === "true" && (deployed || prod)) {
    warnings.push("ALLOW_UNAUTHENTICATED_DEV=true sur un environnement deploye : le drapeau est IGNORE, retirez-le.");
  }
  if (e["ENABLE_DEV_AUTH"] === "true" && (deployed || prod)) {
    warnings.push("ENABLE_DEV_AUTH=true sur un environnement deploye : les routes dev-session restent fermees, retirez-le.");
  }
  if (!e["API_SECRET_KEY"]?.trim() && rawNodeEnv !== "test") {
    warnings.push("API_SECRET_KEY absente : le credential de service est desactive (les sessions utilisateur restent valables).");
  }
  if (e["SECURITY_STRICT_STARTUP"] === "true") {
    fatal.push(...warnings.splice(0, warnings.length));
  }
  return { fatal, warnings };
}

/** Appelee au demarrage : journalise, et arrete le processus si une anomalie fatale subsiste. */
export function enforceSecurityConfig(
  log: { warn: (m: string) => void; fatal: (m: string) => void },
  exit: (code: number) => never | void = (c) => process.exit(c),
  e: Env = process.env,
): SecurityConfigReport {
  const rapport = evaluateSecurityConfig(e);
  for (const w of rapport.warnings) log.warn(`[Securite] ${w}`);
  if (rapport.fatal.length > 0) {
    for (const f of rapport.fatal) log.fatal(`[Securite] FATAL : ${f}`);
    exit(1);
  }
  return rapport;
}
