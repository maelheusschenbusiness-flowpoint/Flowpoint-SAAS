/**
 * Politique de sécurité du déploiement Render TEST. Aucun secret n'est journalisé.
 * La résolution de l'URL se fait avant tout import qui construit un pool.
 * Le contrôle de configuration précède la connexion ; une attestation du
 * client réel du pool est ensuite obligatoire avant toute écriture.
 */
import { lireCible, verifierCibleBase } from "../services/garde-cible-base.js";
import { evaluateDbAttestation, RENDER_TEST_PROJECT_REF_SHA256 } from "../services/db-startup-attestation.js";

type Env = NodeJS.ProcessEnv;
const TEST_NAMES = new Set(["flowpoint-test", "flowpoint-test-fra"]);
const TEST_HOSTS = new Set(["flowpoint-test.onrender.com", "flowpoint-test-fra.onrender.com"]);
const METADATA = ["RENDER", "RENDER_SERVICE_NAME", "RENDER_EXTERNAL_HOSTNAME", "RENDER_EXTERNAL_URL", "RENDER_INSTANCE_ID", "RENDER_GIT_BRANCH"];

function hostname(e: Env): string {
  if (e.RENDER_EXTERNAL_HOSTNAME) return e.RENDER_EXTERNAL_HOSTNAME.trim().toLowerCase();
  try { return new URL(e.RENDER_EXTERNAL_URL ?? "").hostname.toLowerCase(); } catch { return ""; }
}

export function isRenderTestRuntime(e: Env = process.env): boolean {
  const name = e.RENDER_SERVICE_NAME?.trim().toLowerCase() ?? "";
  // Une déclaration explicite de service prime sur la branche : la branche
  // Test-Replit ne doit jamais pouvoir transformer la production en TEST.
  if (name) return TEST_NAMES.has(name) && (!hostname(e) || TEST_HOSTS.has(hostname(e)));
  if (hostname(e)) return TEST_HOSTS.has(hostname(e));
  return false;
}
function isHostedRender(e: Env): boolean {
  return METADATA.some((key) => !!e[key]);
}

export class RenderTestConfigError extends Error {
  constructor(message: string) { super(message); this.name = "RenderTestConfigError"; }
}
function requireConfig(ok: boolean, message: string): void {
  if (!ok) throw new RenderTestConfigError(message);
}

/** Appel AVANT le premier pool et sans connexion réseau. */
export function assertRenderTestConfig(
  e: Env = process.env,
  expectedProjectFingerprint = RENDER_TEST_PROJECT_REF_SHA256,
): void {
  const candidate = e.RENDER_GIT_BRANCH?.startsWith("claude/candidate-beta2-consolidated") ||
    e.RENDER_GIT_BRANCH?.startsWith("chatgpt/fix-beta2-render-test");
  const test = isRenderTestRuntime(e);
  const testSignal = TEST_NAMES.has(e.RENDER_SERVICE_NAME?.trim().toLowerCase() ?? "") || TEST_HOSTS.has(hostname(e));
  if ((candidate || e.RENDER_GIT_BRANCH === "Test-Replit" || testSignal) && isHostedRender(e) && !test) {
    throw new RenderTestConfigError("Branche candidate réservée au service Render TEST identifié.");
  }
  if (!test) {
    // Comportement historique de la garde de cible lorsqu'elle est armée.
    try { verifierCibleBase(e); } catch {
      throw new RenderTestConfigError("La base ne correspond pas à DB_HOTE_ATTENDU / DB_UTILISATEUR_ATTENDU.");
    }
    return;
  }

  requireConfig(e.NODE_ENV === "test", "Render TEST : NODE_ENV=test obligatoire.");
  requireConfig(e.STRIPE_TEST_MODE === "true", "Render TEST : STRIPE_TEST_MODE=true obligatoire.");
  const secret = e.STRIPE_TEST_KEY || e.STRIPE_TEST_SECRET_KEY || "";
  const pub = e.STRIPE_TEST_PUBLISHABLE_KEY || "";
  requireConfig(secret.startsWith("sk_test_") && pub.startsWith("pk_test_"),
    "Render TEST : clés Stripe TEST explicites obligatoires.");
  const stripeSlots = [
    "STRIPE_TEST_KEY", "STRIPE_TEST_SECRET_KEY", "STRIPE_TEST_PUBLISHABLE_KEY",
    "STRIPE_SECRET_KEY", "STRIPE_LIVE_API_KEY", "STRIPE_PUBLISHABLE_KEY", "PUBLIC_STRIPE_API_KEY",
  ];
  requireConfig(!stripeSlots.some((key) => /^(?:sk|pk|rk)_live_/.test(e[key]?.trim() ?? "")),
    "Render TEST : présence d'une clé Stripe LIVE ; démarrage refusé.");
  requireConfig(!e.PAID_ACCESS_MODE || e.PAID_ACCESS_MODE === "report",
    "Render TEST : PAID_ACCESS_MODE=report obligatoire pendant la certification.");
  requireConfig(e.FP_RECONCILE_OWNER_EMAIL_UNIQUE !== "apply",
    "Render TEST : la migration 034 doit rester dormante.");

  let url: URL;
  try { url = new URL(e.DATABASE_URL ?? ""); } catch {
    throw new RenderTestConfigError("Render TEST : DATABASE_URL / variables PostgreSQL séparées incomplètes.");
  }
  requireConfig(url.protocol === "postgresql:" || url.protocol === "postgres:",
    "Render TEST : URL PostgreSQL requise.");
  const cible = lireCible(e.DATABASE_URL);
  const identity = cible ? { host: cible.hote, database: cible.base, user: cible.utilisateur } : null;
  const host = identity?.host ?? "";
  requireConfig(/^db\.[a-z0-9]{20}\.supabase\.co$/i.test(host) ||
    /^[a-z0-9.-]+\.pooler\.supabase\.com$/i.test(host),
    "Render TEST : hôte Supabase non attestable.");
  requireConfig(evaluateDbAttestation(identity, e, expectedProjectFingerprint).status === "PASS",
    "Render TEST : projet PostgreSQL non attesté (DB_HOTE_ATTENDU / DB_UTILISATEUR_ATTENDU / empreinte).");
  requireConfig(e.NODE_TLS_REJECT_UNAUTHORIZED !== "0" &&
    (!e.PGSSLMODE || ["require", "verify-ca", "verify-full"].includes(e.PGSSLMODE)),
    "Render TEST : la vérification TLS ne peut pas être contournée.");
  // pg peut remplacer l'objet ssl fourni au pool par les options de l'URL.
  // Le pool porte l'unique configuration TLS, y compris la CA Supabase.
  requireConfig(url.search === "" && url.hash === "",
    "Render TEST : DATABASE_URL ne doit pas contenir de paramètres ou fragments ; TLS et cible sont définis séparément.");
}

/** Sélectionne TLS vérifié même si TEST utilise une URL complète, sans options SSL. */
export function enforceRenderTestSsl(e: Env = process.env): void {
  if (isRenderTestRuntime(e) && !e.PGSSLMODE) e.PGSSLMODE = "verify-full";
}
