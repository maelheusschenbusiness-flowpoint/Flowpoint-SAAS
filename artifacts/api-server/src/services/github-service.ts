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

export async function saveConnection(
  orgId: string,
  data: Pick<GitHubConnection, "githubUserId" | "login" | "avatarUrl" | "accessToken"> & Partial<Pick<GitHubConnection, "name" | "email" | "scope">>
): Promise<void> {
  // Échec fermé : jamais de jeton en clair en base.
  const encrypted = encryptGithubToken(data.accessToken);
  const client = await pool.connect();
  try {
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
      // Ancien jeton en clair : accepté en lecture puis chiffré immédiatement si une clé existe.
      accessToken = stored;
      if (githubEncryptionConfigured()) {
        try {
          await client.query(`UPDATE github_connections SET access_token=$2 WHERE org_id=$1 AND access_token=$3`,
            [orgId, encryptGithubToken(stored), stored]);
        } catch { /* best effort */ }
      }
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
    };
  } catch { return null; } finally { client.release(); }
}

/** Marque la connexion « à reconnecter » SANS la supprimer (aucune perte de données). */
export async function markReauthRequired(orgId: string): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query(`UPDATE github_connections SET token_status='reauth_required', token_checked_at=NOW() WHERE org_id=$1`, [orgId]);
  } catch { /* best effort */ } finally { client.release(); }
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

/** Révoque le jeton côté GitHub (best effort) lors d'une déconnexion. */
export async function revokeGitHubToken(token: string): Promise<void> {
  const id = process.env["GITHUB_CLIENT_ID"]; const secret = process.env["GITHUB_CLIENT_SECRET"];
  if (!id || !secret || !token) return;
  try {
    await fetch(`${GH_BASE}/applications/${encodeURIComponent(id)}/grant`, {
      method: "DELETE",
      headers: {
        Authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString("base64")}`,
        Accept: "application/vnd.github+json",
      },
      body: JSON.stringify({ access_token: token }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch { /* best effort */ }
}

export async function disconnectGitHub(orgId: string): Promise<void> {
  const client = await pool.connect();
  try { await client.query(`DELETE FROM github_connections WHERE org_id=$1`, [orgId]); }
  finally { client.release(); }
}
