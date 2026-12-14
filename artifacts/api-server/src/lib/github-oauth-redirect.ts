/**
 * URI de redirection OAuth GitHub — TOUJOURS absolue.
 *
 * Avant : `${PUBLIC_URL || ""}/api/auth/github/callback` → sans PUBLIC_URL
 * (cas du service Main), GitHub recevait `redirect_uri=/api/auth/github/callback`
 * (relative), invalide.
 *
 * Ordre : variable explicite > base publique configurée > domaine de production.
 */
export const GITHUB_AUTH_CALLBACK_PATH = "/api/auth/github/callback";
export const DEFAULT_PUBLIC_BASE_URL = "https://app.flowpoint.pro";

function isAbsoluteHttpUrl(v: string): boolean {
  return /^https?:\/\/[^/\s]+/i.test(v);
}

function cleanBase(v: string | undefined): string {
  return (v || "").trim().replace(/\/+$/, "");
}

function resolve(
  explicit: string | undefined,
  path: string,
  env: NodeJS.ProcessEnv,
): string {
  const exp = (explicit || "").trim();
  if (exp && isAbsoluteHttpUrl(exp)) return exp;
  for (const base of [cleanBase(env["PUBLIC_URL"]), cleanBase(env["PUBLIC_BASE_URL"])]) {
    if (base && isAbsoluteHttpUrl(base)) return `${base}${path}`;
  }
  return `${DEFAULT_PUBLIC_BASE_URL}${path}`;
}

/** Connexion « Se connecter avec GitHub ». */
export function getGithubAuthRedirectUri(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(env["GITHUB_AUTH_REDIRECT_URI"], GITHUB_AUTH_CALLBACK_PATH, env);
}

export const GITHUB_INTEGRATION_CALLBACK_PATH = "/api/github/callback";

/** Intégration dépôts (utilisateur déjà connecté) : toujours absolue. */
export function getGithubIntegrationRedirectUri(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(env["GITHUB_REDIRECT_URI"], GITHUB_INTEGRATION_CALLBACK_PATH, env);
}
