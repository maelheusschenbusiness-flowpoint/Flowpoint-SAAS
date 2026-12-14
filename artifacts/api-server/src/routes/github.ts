import { Router, type Request, type Response } from "express";
import crypto from "crypto";
import { logger } from "../lib/logger.js";
import { requireOrgId } from "../lib/require-org-id.js";
import { fetchBorne, DELAIS } from "../lib/fetch-borne.js";
import {
  isGitHubConfigured, getGitHubAuthUrl, exchangeCodeForToken, getGitHubUser,
  getUserRepos, getRepoCommits, getRepoDeployments, getRepoReleases,
  getRepoBranches, getRepoContributors, getWorkflowRuns,
  analyzeRepo, getAnalysis, saveConnection, getConnection, disconnectGitHub,
  GitHubApiError, markReauthRequired, type RevokeResult, getGrantedScopes, revokeGitHubToken, getIntegrationScope,
  type GitHubConnection,
} from "../services/github-service.js";
import { createGithubOAuthState, consumeGithubOAuthState } from "../services/github-oauth-state.js";
import { githubEncryptionConfigured } from "../lib/github-token-crypto.js";

const router = Router();

// owner / repo : jamais concaténés tels quels dans une URL GitHub (traversée de chemin).
const GH_NAME = /^[A-Za-z0-9_.-]{1,100}$/;
function validRepoParams(req: Request, res: Response): boolean {
  const { owner, repo } = req.params as { owner: string; repo: string };
  if (!GH_NAME.test(owner) || !GH_NAME.test(repo) || owner === ".." || repo === ".." || owner === "." || repo === ".") {
    res.status(400).json({ error: "Invalid repository", code: "invalid_repo" });
    return false;
  }
  return true;
}

/** Connecter / remplacer / révoquer la connexion GitHub de l'organisation : owner ou admin uniquement. */
const GITHUB_MANAGE_ROLES = new Set(["owner", "admin", "service"]);
function canManageGithub(req: Request): boolean {
  const role = req.orgContext?.role;
  return !!role && GITHUB_MANAGE_ROLES.has(role);
}

const RECONNECT_BODY = {
  error: "GitHub connection expired or revoked",
  code: "github_reauth_required",
  reconnect: true,
  message: "Votre connexion GitHub a expiré ou a été révoquée. Reconnectez GitHub depuis Intégrations.",
};

/** Connexion utilisable, ou réponse HTTP appropriée (403 non connecté / 401 à reconnecter). */
async function loadUsableConnection(orgId: string, res: Response): Promise<GitHubConnection | null> {
  const conn = await getConnection(orgId).catch(() => null);
  if (!conn) { res.status(403).json({ error: "GitHub not connected", code: "github_not_connected" }); return null; }
  if (conn.tokenStatus === "reauth_required" || !conn.accessToken) { res.status(401).json(RECONNECT_BODY); return null; }
  return conn;
}

/**
 * Traduit une erreur GitHub : 401 → reconnexion (connexion conservée, marquée) ;
 * erreur temporaire → 503 sans toucher à la connexion ; 404 → dépôt introuvable/inaccessible.
 */
async function sendGithubError(res: Response, orgId: string, err: unknown, fallback: string, storedToken?: string): Promise<void> {
  if (err instanceof GitHubApiError) {
    if (err.isAuthFailure) {
      if (storedToken) await markReauthRequired(orgId, storedToken);
      logger.warn({ orgId }, "[GitHub] Jeton rejeté par GitHub : reconnexion requise");
      res.status(401).json(RECONNECT_BODY);
      return;
    }
    if (err.status === 404) { res.status(404).json({ error: "Repository not found or not accessible", code: "github_repo_not_found" }); return; }
    if (err.isTransient) {
      res.status(503).json({ error: "GitHub temporarily unavailable, retry shortly", code: "github_unavailable", retryable: true });
      return;
    }
    if (err.status === 403) { res.status(403).json({ error: "GitHub denied access to this resource", code: "github_forbidden" }); return; }
  }
  logger.error({ errName: err instanceof Error ? err.name : "unknown" }, `[GitHub] ${fallback}`);
  res.status(500).json({ error: fallback });
}

// GET /github/status — connection status
router.get("/github/status", async (req: Request, res: Response) => {
  const orgId = requireOrgId(req, res);
  if (!orgId) return;
  const conn = await getConnection(orgId).catch(() => null);
  res.json({
    connected: !!conn,
    needsReconnect: !!conn && (conn.tokenStatus === "reauth_required" || !conn.accessToken),
    configured: isGitHubConfigured(),
    encryptionConfigured: githubEncryptionConfigured(),
    login: conn?.login || null,
    name: conn?.name || null,
    connectedAt: conn?.connectedAt || null,
  });
});

// GET /github/auth — initiate OAuth (session requise ; state lié à l'org et à l'utilisateur)
router.get("/github/auth", async (req: Request, res: Response) => {
  const orgId = requireOrgId(req, res);
  if (!orgId) return;
  if (!canManageGithub(req)) {
    res.status(403).json({ ok: false, error: "Forbidden: requires owner or admin role", code: "WRITE_ROLE_REQUIRED" });
    return;
  }
  if (!isGitHubConfigured()) {
    res.status(503).json({ ok: false, error: "GitHub integration is not configured" });
    return;
  }
  try {
    const state = await createGithubOAuthState(orgId, req.userId ?? null);
    res.json({ ok: true, url: getGitHubAuthUrl(state), scope: getIntegrationScope() });
  } catch (err) {
    logger.error({ errName: err instanceof Error ? err.name : "unknown" }, "[GitHub] state creation failed");
    res.status(500).json({ ok: false, error: "Could not start GitHub authorization" });
  }
});

// GET /github/callback — retour OAuth (navigateur, utilisateur déjà authentifié par cookie)
router.get("/github/callback", async (req: Request, res: Response) => {
  const orgId = requireOrgId(req, res);
  if (!orgId) return;

  const { code, state, error: oauthError } = req.query as { code?: string; state?: string; error?: string };
  const publicUrl = process.env["PUBLIC_URL"] || "";
  const back = (q: string) => res.redirect(`${publicUrl}/dashboard.html#integrations?${q}`);

  // Un membre sans droit de gestion ne peut ni connecter ni remplacer la connexion de l'organisation.
  if (!canManageGithub(req)) {
    logger.warn({ orgId, role: req.orgContext?.role }, "[GitHub] Callback refusé : rôle insuffisant");
    back("github_error=forbidden");
    return;
  }

  // 1) state d'abord : obligatoire, aléatoire, à usage unique, lié à l'org + à l'utilisateur.
  const st = await consumeGithubOAuthState(state, orgId, req.userId ?? null).catch(() => ({ ok: false as const, reason: "unknown_or_expired" as const }));
  if (!st.ok) {
    logger.warn({ orgId, reason: st.reason }, "[GitHub] Callback refusé : state invalide");
    back("github_error=invalid_state");
    return;
  }
  if (oauthError) { back(`github_error=${encodeURIComponent(String(oauthError).slice(0, 60))}`); return; }
  if (!code || typeof code !== "string") { back("github_error=missing_code"); return; }

  try {
    const accessToken = await exchangeCodeForToken(code);
    const user = await getGitHubUser(accessToken);
    const scope = await getGrantedScopes(accessToken);
    const { previousToken } = await saveConnection(orgId, {
      githubUserId: user.id,
      login:        user.login,
      name:         user.name,
      email:        user.email,
      avatarUrl:    user.avatarUrl,
      accessToken,
      scope,
    });
    // Le jeton remplacé est révoqué (lui seul) ; un échec de révocation n'annule pas la reconnexion.
    if (previousToken) {
      const rv = await revokeGitHubToken(previousToken);
      if (!rv.revoked) logger.warn({ orgId, reason: rv.reason }, "[GitHub] Ancien jeton non révoqué après reconnexion");
    }
    logger.info({ login: user.login, orgId, scope }, "[GitHub] OAuth connection saved");
    back(`github_connected=1&login=${encodeURIComponent(user.login)}`);
  } catch (err) {
    logger.error({ errName: err instanceof Error ? err.name : "unknown" }, "[GitHub] OAuth callback failed");
    back("github_error=oauth_failed");
  }
});

// GET /github/repos — list repos
router.get("/github/repos", async (req: Request, res: Response) => {
  const orgId = requireOrgId(req, res);
  if (!orgId) return;
  const conn = await loadUsableConnection(orgId, res);
  if (!conn) return;

  try {
    const repos = await getUserRepos(conn.accessToken);
    res.json({ repos: repos.slice(0, 50) });
  } catch (err) {
    await sendGithubError(res, orgId, err, "Failed to fetch repositories", conn.storedToken);
  }
});

// GET /github/commits/:owner/:repo — commit analytics
router.get("/github/commits/:owner/:repo", async (req: Request, res: Response) => {
  const orgId = requireOrgId(req, res);
  if (!orgId) return;
  if (!validRepoParams(req, res)) return;
  const { owner, repo } = req.params as { owner: string; repo: string };
  const days = Math.min(100, Math.max(1, Math.trunc(Number(req.query["days"] || 30)) || 30));
  const conn = await loadUsableConnection(orgId, res);
  if (!conn) return;

  try {
    const commits = await getRepoCommits(conn.accessToken, owner, repo, days);

    const byDay = new Map<string, number>();
    const byAuthor = new Map<string, number>();
    commits.forEach(c => {
      const commit = c as Record<string, unknown>;
      const commitData = commit["commit"] as Record<string, unknown> | undefined;
      const author = commitData?.["author"] as Record<string, unknown> | undefined;
      const day = ((author?.["date"] as string) || "").slice(0, 10);
      if (day) byDay.set(day, (byDay.get(day) || 0) + 1);
      const authorName = (author?.["name"] as string) || "Unknown";
      byAuthor.set(authorName, (byAuthor.get(authorName) || 0) + 1);
    });

    res.json({
      total: commits.length,
      days,
      byDay: Object.fromEntries(byDay),
      byAuthor: Array.from(byAuthor.entries()).sort((a, b) => b[1] - a[1]).map(([name, count]) => ({ name, count })),
      recent: commits.slice(0, 20).map(c => {
        const commit = c as Record<string, unknown>;
        const commitData = commit["commit"] as Record<string, unknown>;
        const author = commitData["author"] as Record<string, unknown>;
        return {
          sha: (commit["sha"] as string).slice(0, 7),
          message: (commitData["message"] as string).split("\n")[0].slice(0, 100),
          author: author["name"] as string,
          date: author["date"] as string,
          url: `https://github.com/${owner}/${repo}/commit/${commit["sha"]}`,
        };
      }),
    });
  } catch (err) {
    await sendGithubError(res, orgId, err, "Failed to fetch commits", conn.storedToken);
  }
});

// GET /github/deployments/:owner/:repo — deployment monitoring
router.get("/github/deployments/:owner/:repo", async (req: Request, res: Response) => {
  const orgId = requireOrgId(req, res);
  if (!orgId) return;
  if (!validRepoParams(req, res)) return;
  const { owner, repo } = req.params as { owner: string; repo: string };
  const conn = await loadUsableConnection(orgId, res);
  if (!conn) return;

  try {
    const [deployments, releases, runs] = await Promise.all([
      getRepoDeployments(conn.accessToken, owner, repo).catch(() => []),
      getRepoReleases(conn.accessToken, owner, repo).catch(() => []),
      getWorkflowRuns(conn.accessToken, owner, repo).catch(() => []),
    ]);

    res.json({
      deployments: deployments.slice(0, 20),
      releases: releases.slice(0, 10),
      workflowRuns: runs.slice(0, 15),
    });
  } catch (err) {
    await sendGithubError(res, orgId, err, "Failed to fetch deployments", conn.storedToken);
  }
});

// POST /github/analysis/:owner/:repo — trigger full analysis
router.post("/github/analysis/:owner/:repo", async (req: Request, res: Response) => {
  const orgId = requireOrgId(req, res);
  if (!orgId) return;
  if (!validRepoParams(req, res)) return;
  const { owner, repo } = req.params as { owner: string; repo: string };
  const conn = await loadUsableConnection(orgId, res);
  if (!conn) return;

  try {
    logger.info({ owner, repo }, "[GitHub] Starting repo analysis");
    const analysis = await analyzeRepo(conn.accessToken, owner, repo);
    res.json({ ok: true, analysis });
  } catch (err) {
    await sendGithubError(res, orgId, err, "Repo analysis failed", conn.storedToken);
  }
});

// GET /github/analysis/:owner/:repo — get cached analysis
router.get("/github/analysis/:owner/:repo", async (req: Request, res: Response) => {
  const orgId = requireOrgId(req, res);
  if (!orgId) return;
  if (!validRepoParams(req, res)) return;
  const { owner, repo } = req.params as { owner: string; repo: string };
  // getAnalysis(orgId, repoFullName) — repoFullName is "owner/repo"
  const analysis = await getAnalysis(orgId, `${owner}/${repo}`).catch(() => null);
  if (!analysis) { res.status(404).json({ error: "No analysis found. POST to /api/github/analysis/:owner/:repo to run one." }); return; }
  res.json({ analysis });
});

// GET /github/issues/:owner/:repo — issues and security alerts
router.get("/github/issues/:owner/:repo", async (req: Request, res: Response) => {
  const orgId = requireOrgId(req, res);
  if (!orgId) return;
  if (!validRepoParams(req, res)) return;
  const { owner, repo } = req.params as { owner: string; repo: string };
  const conn = await loadUsableConnection(orgId, res);
  if (!conn) return;

  try {
    const issues = await fetchBorne(`https://api.github.com/repos/${owner}/${repo}/issues?state=open&per_page=30&labels=bug,security`, {
      headers: { "Authorization": `Bearer ${conn.accessToken}`, "Accept": "application/vnd.github+json" },
    }, DELAIS.identite).then(r => { if (!r.ok) throw new GitHubApiError(r.status === 403 && r.headers.get("x-ratelimit-remaining") === "0" ? 429 : r.status, "issues"); return r.json(); }) as Array<{ id: number; title: string; state: string; labels: Array<{ name: string; color: string }>; created_at: string; html_url: string }>;

    res.json({
      total: Array.isArray(issues) ? issues.length : 0,
      issues: Array.isArray(issues) ? issues.slice(0, 30).map(i => ({
        id: i.id,
        title: i.title,
        labels: i.labels.map(l => l.name),
        createdAt: i.created_at,
        url: i.html_url,
      })) : [],
    });
  } catch (err) {
    await sendGithubError(res, orgId, err, "Failed to fetch issues", conn.storedToken);
  }
});

// GET /github/health/:owner/:repo — health score
router.get("/github/health/:owner/:repo", async (req: Request, res: Response) => {
  const orgId = requireOrgId(req, res);
  if (!orgId) return;
  if (!validRepoParams(req, res)) return;
  const { owner, repo } = req.params as { owner: string; repo: string };
  // getAnalysis(orgId, repoFullName) — pass org-scoped cache key
  const cached = await getAnalysis(orgId, `${owner}/${repo}`).catch(() => null);

  if (cached) {
    res.json({ health: cached.health, fromCache: true, analyzedAt: cached.analyzedAt });
    return;
  }

  const conn = await loadUsableConnection(orgId, res);
  if (!conn) return;

  try {
    const analysis = await analyzeRepo(conn.accessToken, owner, repo);
    res.json({ health: analysis.health, fromCache: false, analyzedAt: analysis.analyzedAt });
  } catch (err) {
    await sendGithubError(res, orgId, err, "Failed to compute repository health", conn.storedToken);
  }
});

// GET /github/contributors/:owner/:repo — contributors
router.get("/github/contributors/:owner/:repo", async (req: Request, res: Response) => {
  const orgId = requireOrgId(req, res);
  if (!orgId) return;
  if (!validRepoParams(req, res)) return;
  const { owner, repo } = req.params as { owner: string; repo: string };
  const conn = await loadUsableConnection(orgId, res);
  if (!conn) return;

  try {
    const contributors = await getRepoContributors(conn.accessToken, owner, repo);
    const branches = await getRepoBranches(conn.accessToken, owner, repo).catch(() => []);
    res.json({ contributors: contributors.slice(0, 30), branches: branches.slice(0, 30) });
  } catch (err) {
    await sendGithubError(res, orgId, err, "Failed to fetch contributors", conn.storedToken);
  }
});

// POST /github/disconnect — owner/admin (garde d'écriture) ; révoque uniquement ce jeton chez GitHub
router.post("/github/disconnect", async (req: Request, res: Response) => {
  const orgId = requireOrgId(req, res);
  if (!orgId) return;
  if (!canManageGithub(req)) {
    res.status(403).json({ error: "Forbidden: requires owner or admin role", code: "WRITE_ROLE_REQUIRED" });
    return;
  }
  try {
    // Une erreur de lecture n'est PAS « non connecté » : elle remonte en 500.
    const conn = await getConnection(orgId);
    if (!conn) { res.json({ ok: true, revoked: true, alreadyDisconnected: true }); return; }

    // 1) Suppression locale conditionnelle au jeton vu (verrou par organisation).
    const outcome = await disconnectGitHub(orgId, conn.storedToken);
    if (outcome === "changed") {
      // Une reconnexion a remplacé le jeton entre-temps : on ne supprime ni ne révoque le nouveau.
      res.status(409).json({ error: "GitHub connection changed meanwhile; nothing was removed", code: "github_connection_changed" });
      return;
    }
    // 2) Révocation du seul jeton qui vient d'être retiré (uniquement si nous l'avons supprimé).
    const revoke: RevokeResult | null = outcome === "deleted" && conn.accessToken ? await revokeGitHubToken(conn.accessToken) : null;
    logger.info({ orgId, outcome, revoke: revoke?.reason ?? "no_token" }, "[GitHub] Disconnected");
    res.json({
      ok: true,
      revoked: revoke ? revoke.revoked : true,
      ...(revoke && !revoke.revoked ? { warning: "Connexion supprimée, mais GitHub n'a pas confirmé la révocation du jeton. Vous pouvez le révoquer dans GitHub › Settings › Applications." } : {}),
    });
  } catch (err) {
    logger.error({ errName: err instanceof Error ? err.name : "unknown", orgId }, "[GitHub] Disconnect failed");
    res.status(500).json({ error: "Could not disconnect GitHub", code: "github_disconnect_failed" });
  }
});

export default router;
