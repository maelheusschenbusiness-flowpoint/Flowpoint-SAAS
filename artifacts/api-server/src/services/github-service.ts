import { pool } from "@workspace/db";
import { logger } from "../lib/logger.js";

import { fetchBorne, DELAIS } from "../lib/fetch-borne.js";
import { getGithubIntegrationRedirectUri } from "../lib/github-oauth-redirect.js";
import {
  decryptGithubToken, encryptGithubToken, githubEncryptionConfigured,
  isEncryptedGithubToken, GithubTokenCryptoError,
} from "../lib/github-token-crypto.js";
const GH_BASE = "https://api.github.com";

export interface GitHubConnection {
  orgId:        string;
  githubUserId: number;
  login:        string;
  name:         string | null;
  email:        string | null;
  avatarUrl:    string;
  accessToken:  string;
  scope:        string;
  connectedAt:  string;
  /** 'active' | 'reauth_required' (jeton invalide, révoqué ou illisible). */
  tokenStatus:  "active" | "reauth_required";
  /** Valeur stockée (chiffrée) — sert à ne marquer « reconnexion » que CE jeton-là (anti-course). */
  storedToken:  string;
}
export interface RepoInfo { id: number; name: string; fullName: string; private: boolean; description: string | null; url: string; language: string | null; stars: number; forks: number; openIssues: number; pushedAt: string; }

export function isGitHubConfigured(): boolean {
  return !!(process.env["GITHUB_CLIENT_ID"] && process.env["GITHUB_CLIENT_SECRET"]) && githubEncryptionConfigured();
}

/**
 * Scopes demandés (moindre privilège). Le code ne fait que de la LECTURE.
 * GitHub n'offre pas de scope « lecture seule des dépôts privés » pour une OAuth App :
 *  - `public_repo` : dépôts publics uniquement ;
 *  - `repo` (défaut) : nécessaire pour analyser des dépôts privés (lecture ET écriture
 *    côté GitHub — FlowPoint n'écrit jamais).
 * `GITHUB_INTEGRATION_SCOPE=public_repo` restreint l'accès aux dépôts publics.
 * `read:user` n'est pas demandé : /user renvoie le profil public sans scope.
 */
export function getIntegrationScope(env: NodeJS.ProcessEnv = process.env): string {
  return env["GITHUB_INTEGRATION_SCOPE"]?.trim() === "public_repo" ? "public_repo" : "repo";
}

export function getGitHubAuthUrl(state: string): string {
  const clientId = process.env["GITHUB_CLIENT_ID"] ?? "";
  const redirect = getGithubIntegrationRedirectUri();
  return `https://github.com/login/oauth/authorize?client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(redirect)}&scope=${encodeURIComponent(getIntegrationScope())}&state=${encodeURIComponent(state)}`;
}

export async function exchangeCodeForToken(code: string): Promise<string> {
  const res = await fetchBorne("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({
      client_id: process.env["GITHUB_CLIENT_ID"],
      client_secret: process.env["GITHUB_CLIENT_SECRET"],
      code,
    }),
  }, DELAIS.identite);
  const data = await res.json() as Record<string, unknown>;
  if (data["error"]) throw new Error(String(data["error_description"] ?? data["error"]));
  if (data["refresh_token"] || data["expires_in"]) {
    // Une OAuth App émet des jetons sans expiration. Un refresh_token indique une
    // GitHub App (« expiring user tokens ») : non pris en charge par ce code.
    logger.warn("[GitHub] La réponse OAuth contient expires_in/refresh_token : l'application GitHub émet des jetons expirants, non gérés. Utiliser une OAuth App.");
  }
  const token = String(data["access_token"] ?? "");
  if (!token) throw new Error("No access token received");
  return token;
}

/** Erreur API GitHub — le message ne contient jamais le jeton ni la réponse brute. */
export class GitHubApiError extends Error {
  constructor(readonly status: number, readonly path: string) {
    super(`GitHub API ${status}`);
    this.name = "GitHubApiError";
  }
  /** Jeton invalide, expiré ou révoqué : seule une reconnexion règle le problème. */
  get isAuthFailure(): boolean { return this.status === 401; }
  /** Erreur temporaire (réseau/5xx/limite de débit) : ne jamais toucher à la connexion. */
  get isTransient(): boolean { return this.status === 429 || this.status >= 500 || this.status === 0; }
}

async function ghFetch<T>(token: string, path: string): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${GH_BASE}${path}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new GitHubApiError(0, path); // réseau / timeout : transitoire
  }
  if (!res.ok) {
    // 403 avec quota épuisé = limite de débit (transitoire), pas un jeton invalide.
    const limited = res.status === 403 && res.headers.get("x-ratelimit-remaining") === "0";
    throw new GitHubApiError(limited ? 429 : res.status, path);
  }
  return res.json() as Promise<T>;
}

export async function getGitHubUser(token: string): Promise<{ id: number; login: string; name: string; email: string | null; avatarUrl: string }> {
  const u = await ghFetch<Record<string, unknown>>(token, "/user");
  return {
    id:       Number(u["id"]),
    login:    String(u["login"]),
    name:     String(u["name"] ?? u["login"]),
    email:    u["email"] ? String(u["email"]) : null,
    avatarUrl: String(u["avatar_url"]),
  };
}

export async function getUserRepos(token: string): Promise<RepoInfo[]> {
  const repos = await ghFetch<Record<string, unknown>[]>(token, "/user/repos?sort=pushed&per_page=50");
  return repos.map(r => ({
    id: Number(r["id"]), name: String(r["name"]), fullName: String(r["full_name"]),
    private: Boolean(r["private"]), description: r["description"] ? String(r["description"]) : null,
    url: String(r["html_url"]), language: r["language"] ? String(r["language"]) : null,
    stars: Number(r["stargazers_count"] ?? 0), forks: Number(r["forks_count"] ?? 0),
    openIssues: Number(r["open_issues_count"] ?? 0), pushedAt: String(r["pushed_at"] ?? ""),
  }));
}

export async function getRepoCommits(token: string, owner: string, repo: string, limit = 20): Promise<unknown[]> {
  return ghFetch(token, `/repos/${owner}/${repo}/commits?per_page=${limit}`);
}

export async function getRepoDeployments(token: string, owner: string, repo: string): Promise<unknown[]> {
  return ghFetch(token, `/repos/${owner}/${repo}/deployments?per_page=20`);
}

export async function getRepoReleases(token: string, owner: string, repo: string): Promise<unknown[]> {
  return ghFetch(token, `/repos/${owner}/${repo}/releases?per_page=10`);
}

export async function getRepoBranches(token: string, owner: string, repo: string): Promise<unknown[]> {
  return ghFetch(token, `/repos/${owner}/${repo}/branches?per_page=30`);
}

export async function getRepoContributors(token: string, owner: string, repo: string): Promise<unknown[]> {
  return ghFetch(token, `/repos/${owner}/${repo}/contributors?per_page=20`);
}

export async function getWorkflowRuns(token: string, owner: string, repo: string): Promise<unknown[]> {
  const data = await ghFetch<Record<string, unknown>>(token, `/repos/${owner}/${repo}/actions/runs?per_page=10`);
  return (data["workflow_runs"] as unknown[]) ?? [];
}

export async function analyzeRepo(token: string, owner: string, repo: string): Promise<Record<string, unknown>> {
  const [commits, deployments, releases, branches] = await Promise.allSettled([
    getRepoCommits(token, owner, repo, 10),
    getRepoDeployments(token, owner, repo),
    getRepoReleases(token, owner, repo),
    getRepoBranches(token, owner, repo),
  ]);
  // Jeton rejeté : ne pas renvoyer une analyse « vide » trompeuse, remonter l'erreur d'authentification.
  const rejected = [commits, deployments, releases, branches].filter((r): r is PromiseRejectedResult => r.status === "rejected");
  const authFail = rejected.find(r => r.reason instanceof GitHubApiError && r.reason.isAuthFailure);
  if (authFail) throw authFail.reason;
  if (rejected.length === 4) throw rejected[0].reason;
  return {
    commits: commits.status === "fulfilled" ? commits.value : [],
    deployments: deployments.status === "fulfilled" ? deployments.value : [],
    releases: releases.status === "fulfilled" ? releases.value : [],
    branches: branches.status === "fulfilled" ? branches.value : [],
    analyzedAt: new Date().toISOString(),
  };
}

export async function getAnalysis(orgId: string, repoFullName: string): Promise<Record<string, unknown> | null> {
  const client = await pool.connect();
  try {
    const res = await client.query(
      `SELECT * FROM github_analyses WHERE org_id=$1 AND repo_full_name=$2 ORDER BY created_at DESC LIMIT 1`,
      [orgId, repoFullName]
    );
    return res.rows[0] ?? null;
  } catch { return null; } finally { client.release(); }
}

/**
 * Verrou de transaction PAR ORGANISATION (advisory lock). `SELECT … FOR UPDATE` ne verrouille
 * rien quand la ligne n'existe pas encore : sans ce verrou, deux premières connexions
 * simultanées ne seraient pas sérialisées. Pris par saveConnection ET disconnectGitHub,
 * il garantit un ordre total des opérations d'une même organisation.
 */
async function lockOrgConnection(client: { query: (sql: string, p?: unknown[]) => Promise<unknown> }, orgId: string): Promise<void> {
  await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`github_connection:${orgId}`]);
}

/**
 * Enregistre (ou remplace) la connexion d'une organisation, de façon atomique et sérialisée par
 * organisation (verrou advisory, y compris sans connexion préexistante). Chaque appel reçoit le
 * jeton qu'il remplace (à révoquer côté GitHub) — jamais le jeton qui vient d'être écrit.
 */
export async function saveConnection(
  orgId: string,
  data: Pick<GitHubConnection, "githubUserId" | "login" | "avatarUrl" | "accessToken"> & Partial<Pick<GitHubConnection, "name" | "email" | "scope">>
): Promise<{ previousToken: string | null }> {
  // Échec fermé : jamais de jeton en clair en base.
  const encrypted = encryptGithubToken(data.accessToken);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await lockOrgConnection(client, orgId);
    const prev = await client.query(`SELECT access_token FROM github_connections WHERE org_id=$1 FOR UPDATE`, [orgId]);
    await client.query(
      `INSERT INTO github_connections
         (org_id, github_user_id, login, name, email, avatar_url, access_token, scope, connected_at, token_status, token_checked_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW(),'active',NOW())
       ON CONFLICT (org_id) DO UPDATE SET
         github_user_id = $2, login = $3, name = $4, email = $5,
         avatar_url = $6, access_token = $7, scope = $8, connected_at = NOW(),
         token_status = 'active', token_checked_at = NOW()`,
      [orgId, data.githubUserId, data.login, data.name ?? null, data.email ?? null,
       data.avatarUrl, encrypted, data.scope ?? ""]
    );
    await client.query("COMMIT");
    let previousToken: string | null = null;
    const old = prev.rows[0]?.access_token as string | undefined;
    if (old && isEncryptedGithubToken(old)) {
      try {
        const t = decryptGithubToken(old);
        if (t !== data.accessToken) previousToken = t;
      } catch { /* ancien jeton illisible : rien à révoquer */ }
    }
    return { previousToken };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally { client.release(); }
}

export async function getConnection(orgId: string): Promise<GitHubConnection | null> {
  const client = await pool.connect();
  try {
    const res = await client.query(
      `SELECT org_id, github_user_id, login, name, email, avatar_url, access_token, scope, connected_at, token_status
       FROM github_connections WHERE org_id=$1 LIMIT 1`,
      [orgId]
    );
    if (!res.rows[0]) return null;
    const r = res.rows[0];
    const stored = String(r.access_token ?? "");
    let accessToken = "";
    let tokenStatus: GitHubConnection["tokenStatus"] = r.token_status === "reauth_required" ? "reauth_required" : "active";
    if (!stored) {
      tokenStatus = "reauth_required";
    } else if (isEncryptedGithubToken(stored)) {
      try { accessToken = decryptGithubToken(stored); }
      catch (e) {
        // Clé absente/changée ou donnée altérée : on ne devine rien, on demande une reconnexion.
        logger.error({ code: e instanceof GithubTokenCryptoError ? e.code : "unknown", orgId }, "[GitHub] Jeton illisible");
        tokenStatus = "reauth_required";
      }
    } else {
      // Valeur non chiffrée en base : JAMAIS utilisée (aucun repli en clair). Reconnexion requise.
      logger.error({ orgId }, "[GitHub] Jeton non chiffré en base ignoré : reconnexion requise");
      tokenStatus = "reauth_required";
    }
    return {
      orgId:        r.org_id,
      githubUserId: Number(r.github_user_id),
      login:        r.login,
      name:         r.name ?? null,
      email:        r.email ?? null,
      avatarUrl:    r.avatar_url,
      accessToken,
      scope:        r.scope ?? "",
      connectedAt:  r.connected_at,
      tokenStatus,
      storedToken:  stored,
    };
  } finally { client.release(); }
}

/**
 * Marque la connexion « à reconnecter » SANS la supprimer. Conditionnel au jeton qui a
 * échoué : si l'organisation s'est reconnectée entre-temps, le nouveau jeton n'est pas touché.
 */
export async function markReauthRequired(orgId: string, failedStoredToken: string): Promise<boolean> {
  const client = await pool.connect();
  try {
    const r = await client.query(
      `UPDATE github_connections SET token_status='reauth_required', token_checked_at=NOW()
       WHERE org_id=$1 AND access_token=$2`,
      [orgId, failedStoredToken]
    );
    return (r.rowCount ?? 0) > 0;
  } catch { return false; } finally { client.release(); }
}

/** Lit les scopes réellement accordés (en-tête X-OAuth-Scopes) pour les enregistrer. */
export async function getGrantedScopes(token: string): Promise<string> {
  try {
    const res = await fetch(`${GH_BASE}/user`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" },
      signal: AbortSignal.timeout(10_000),
    });
    return res.headers.get("x-oauth-scopes") ?? "";
  } catch { return ""; }
}

export type RevokeResult = { revoked: boolean; reason: "revoked" | "already_invalid" | "not_configured" | "github_error" | "network_error" };

/**
 * Révoque UNIQUEMENT ce jeton (`DELETE /applications/{client_id}/token`), pas l'autorisation
 * globale de l'OAuth App (`/grant`) qui déconnecterait aussi les autres organisations/
 * utilisateurs partageant l'application. Ne lève jamais : le résultat décrit l'issue.
 */
export async function revokeGitHubToken(token: string): Promise<RevokeResult> {
  const id = process.env["GITHUB_CLIENT_ID"]; const secret = process.env["GITHUB_CLIENT_SECRET"];
  if (!id || !secret || !token) return { revoked: false, reason: "not_configured" };
  try {
    const res = await fetch(`${GH_BASE}/applications/${encodeURIComponent(id)}/token`, {
      method: "DELETE",
      headers: {
        Authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString("base64")}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      body: JSON.stringify({ access_token: token }),
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 204) return { revoked: true, reason: "revoked" };
    // 404/422 : jeton déjà invalide ou inconnu de GitHub — l'objectif (jeton inutilisable) est atteint.
    if (res.status === 404 || res.status === 422) return { revoked: true, reason: "already_invalid" };
    logger.warn({ status: res.status }, "[GitHub] Révocation du jeton refusée par GitHub");
    return { revoked: false, reason: "github_error" };
  } catch {
    logger.warn("[GitHub] Révocation du jeton impossible (réseau)");
    return { revoked: false, reason: "network_error" };
  }
}

export type DisconnectResult = "deleted" | "absent" | "changed";

/**
 * Suppression CONDITIONNELLE : ne supprime que la connexion portant exactement le jeton vu par
 * l'appelant (`expectedStoredToken`). Si une reconnexion a enregistré un nouveau jeton entre-temps,
 * rien n'est supprimé (« changed »). Sérialisée avec saveConnection par le même verrou par organisation.
 * Toute erreur de base est propagée (jamais masquée).
 */
export async function disconnectGitHub(orgId: string, expectedStoredToken: string): Promise<DisconnectResult> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await lockOrgConnection(client, orgId);
    const del = await client.query(
      `DELETE FROM github_connections WHERE org_id=$1 AND access_token IS NOT DISTINCT FROM $2`,
      [orgId, expectedStoredToken]
    );
    let result: DisconnectResult = "deleted";
    if ((del.rowCount ?? 0) === 0) {
      const still = await client.query(`SELECT 1 FROM github_connections WHERE org_id=$1`, [orgId]);
      result = still.rows.length > 0 ? "changed" : "absent";
    }
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally { client.release(); }
}
