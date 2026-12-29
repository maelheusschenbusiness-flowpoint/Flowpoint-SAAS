/**
 * Protection CSRF par controle Origin/Referer (audit C-01).
 *
 * S'applique aux methodes non sures authentifiees UNIQUEMENT par le cookie
 * `fp_token`. Exceptions explicites :
 *  - methodes sures (GET/HEAD/OPTIONS) ;
 *  - webhooks Stripe (signature, pas de cookie) ;
 *  - requetes sans cookie de session (endpoints publics) ;
 *  - requetes portant un jeton explicite (Authorization: Bearer, X-API-Key :
 *    cles fp_pub_/fp_sec_) : le cookie n'est alors pas utilise (voir orgContext).
 *
 * Une requete cookie sans Origin ni Referer valide est refusee (403).
 */
import type { Request, Response, NextFunction } from "express";
import { isOriginAllowed, type OriginPattern } from "../lib/cors-policy.js";
import { logger } from "../lib/logger.js";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const EXEMPT_PATHS = ["/api/webhooks/stripe", "/api/billing/webhook", "/api/crm/webhook"];

/**
 * Exception explicite, et unique, pour le callback Apple Sign In : Apple
 * renvoie l'utilisateur par un POST `response_mode=form_post` cross-site dont
 * l'Origin est Apple (non liste). Ce callback est protege non par Origin/Referer
 * mais par un `state` aleatoire lie a un cookie httpOnly (fp_oauth_apple), un
 * nonce et la verification du jeton signe Apple (services/oauth-state.ts).
 * Ne PAS elargir a /api/auth/* : les autres POST restent controles.
 */
const OAUTH_FORM_POST_EXEMPT_PATHS = ["/api/auth/apple/callback"];

function hasExplicitCredential(req: Request): boolean {
  const auth = req.headers["authorization"];
  if (typeof auth === "string" && auth.startsWith("Bearer ")) return true;
  const key = req.headers["x-api-key"];
  return typeof key === "string" && key.trim() !== "";
}

function originOf(value: string | undefined): string | null {
  if (!value || value === "null") return null;
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

/**
 * Mode de deploiement progressif (variable `CSRF_ORIGIN_MODE`) :
 *  - `report`  (defaut) : une requete cookie sans Origin/Referer autorise est
 *    JOURNALISEE ([CSRF] ... mode=report) mais laissee passer ;
 *  - `enforce` : la requete est refusee (403 CSRF_ORIGIN_REJECTED) ;
 *  - `off`     : controle desactive (retour arriere immediat sans redeploiement du code).
 * Procedure : deployer en `report`, relire les journaux 24 a 48 h (aucune ligne
 * pour un parcours legitime), puis poser `CSRF_ORIGIN_MODE=enforce`.
 */
export type CsrfMode = "report" | "enforce" | "off";
export function resolveCsrfMode(env: NodeJS.ProcessEnv = process.env): CsrfMode {
  const v = (env["CSRF_ORIGIN_MODE"] ?? "").trim().toLowerCase();
  return v === "enforce" || v === "off" ? v : "report";
}

export function csrfOrigin(allowed: OriginPattern[], modeOf: () => CsrfMode = () => resolveCsrfMode()) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const mode = modeOf();
    if (mode === "off") return next();
    if (SAFE_METHODS.has(req.method)) return next();
    if (EXEMPT_PATHS.some((p) => req.path === p || req.path.startsWith(`${p}/`))) return next();
    if (OAUTH_FORM_POST_EXEMPT_PATHS.includes(req.path)) return next();
    const cookies = (req as unknown as { cookies?: Record<string, string> }).cookies;
    const cookieToken = cookies?.["fp_token"];
    if (typeof cookieToken !== "string" || cookieToken.trim() === "") return next();
    if (hasExplicitCredential(req)) return next();

    const host = req.get("host");
    const sameOrigin = host ? `${req.protocol}://${host}` : null;
    const candidate = req.headers.origin !== undefined
      ? originOf(req.headers.origin)
      : originOf(req.headers.referer);

    if (candidate && (candidate === sameOrigin || isOriginAllowed(candidate, allowed))) {
      return next();
    }
    logger.warn(
      { origin: req.headers.origin ?? null, hasReferer: Boolean(req.headers.referer), method: req.method, path: req.path, mode },
      mode === "enforce"
        ? "[CSRF] Requete cookie refusee : Origin/Referer absent ou non autorise"
        : "[CSRF] mode=report : requete cookie sans Origin/Referer autorise (non bloquee)",
    );
    if (mode === "report") return next();
    res.status(403).json({ ok: false, error: "Origin not allowed", code: "CSRF_ORIGIN_REJECTED" });
  };
}
