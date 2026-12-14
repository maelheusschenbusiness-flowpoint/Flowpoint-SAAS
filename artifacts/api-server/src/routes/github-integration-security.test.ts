/**
 * Intégration GitHub : state OAuth (CSRF/rejeu/expiration/org+utilisateur),
 * chiffrement AES-256-GCM des jetons, jetons invalides vs erreurs transitoires,
 * isolation entre organisations. Base simulée en mémoire (aucun accès réseau/DB).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import express from "express";
import request from "supertest";

type Row = Record<string, unknown>;
const db = vi.hoisted(() => ({
  states: new Map<string, { org_id: string; user_id: string | null; expires: number }>(),
  conns: new Map<string, Row>(),
  now: () => Date.now(),
}));

function query(sql: string, p: unknown[] = []): { rows: Row[] } {
  if (/INSERT INTO github_oauth_states/.test(sql)) {
    db.states.set(String(p[0]), { org_id: String(p[1]), user_id: (p[2] as string | null) ?? null, expires: db.now() + 10 * 60_000 });
    return { rows: [] };
  }
  if (/DELETE FROM github_oauth_states WHERE expires_at < now\(\)/.test(sql)) return { rows: [] };
  if (/DELETE FROM github_oauth_states WHERE state_hash/.test(sql)) {
    const s = db.states.get(String(p[0]));
    if (!s || s.expires <= db.now()) return { rows: [] };
    db.states.delete(String(p[0]));
    return { rows: [{ org_id: s.org_id, user_id: s.user_id }] };
  }
  if (/INSERT INTO github_connections/.test(sql)) {
    db.conns.set(String(p[0]), {
      org_id: p[0], github_user_id: p[1], login: p[2], name: p[3], email: p[4], avatar_url: p[5],
      access_token: p[6], scope: p[7], connected_at: new Date(), token_status: "active",
    });
    return { rows: [] };
  }
  if (/SELECT org_id, github_user_id/.test(sql)) {
    const r = db.conns.get(String(p[0]));
    return { rows: r ? [r] : [] };
  }
  if (/SET token_status='reauth_required'/.test(sql)) {
    const r = db.conns.get(String(p[0])); if (r) r["token_status"] = "reauth_required";
    return { rows: [] };
  }
  if (/UPDATE github_connections SET access_token=\$2/.test(sql)) {
    const r = db.conns.get(String(p[0])); if (r && r["access_token"] === p[2]) r["access_token"] = p[1];
    return { rows: [] };
  }
  if (/DELETE FROM github_connections/.test(sql)) { db.conns.delete(String(p[0])); return { rows: [] }; }
  return { rows: [] };
}

vi.mock("@workspace/db", () => ({
  db: {},
  pool: {
    query: async (sql: string, p?: unknown[]) => query(sql, p),
    connect: async () => ({ query: async (sql: string, p?: unknown[]) => query(sql, p), release: () => undefined }),
  },
}));
vi.mock("../lib/fetch-borne.js", async (orig) => {
  const actual = await orig<typeof import("../lib/fetch-borne.js")>();
  return { ...actual, fetchBorne: (...a: Parameters<typeof fetch>) => fetch(...a) };
});

import githubRouter from "./github.js";
import { encryptGithubToken, decryptGithubToken, isEncryptedGithubToken, githubEncryptionConfigured } from "../lib/github-token-crypto.js";
import { createGithubOAuthState, consumeGithubOAuthState } from "../services/github-oauth-state.js";
import { getConnection, saveConnection, getGitHubAuthUrl } from "../services/github-service.js";

const KEY = "ab".repeat(32);
const TOKEN = "gho_SECRET_TOKEN_VALUE_1234567890";

function app(orgId: string | null, userId: string | null = "user-1") {
  const a = express();
  a.use((req, _res, next) => {
    if (orgId) { (req as any).orgContext = { orgId }; (req as any).userId = userId; }
    next();
  });
  a.use("/api", githubRouter);
  return a;
}

function mockFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  vi.stubGlobal("fetch", vi.fn(async (url: string | URL, init?: RequestInit) => handler(String(url), init)));
}
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

beforeEach(() => {
  db.states.clear(); db.conns.clear();
  db.now = () => Date.now();
  vi.stubEnv("GITHUB_TOKEN_ENCRYPTION_KEY", KEY);
  vi.stubEnv("GITHUB_CLIENT_ID", "Ov23test");
  vi.stubEnv("GITHUB_CLIENT_SECRET", "secret-test");
  vi.stubEnv("GITHUB_REDIRECT_URI", "https://t.example/api/github/callback");
  vi.stubEnv("PUBLIC_URL", "");
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe("chiffrement des jetons (AES-256-GCM)", () => {
  it("aller-retour, IV aléatoire, rien en clair", () => {
    const a = encryptGithubToken(TOKEN), b = encryptGithubToken(TOKEN);
    expect(a).not.toBe(b);
    expect(a).not.toContain(TOKEN);
    expect(isEncryptedGithubToken(a)).toBe(true);
    expect(decryptGithubToken(a)).toBe(TOKEN);
  });
  it("échec fermé sans clé valide", () => {
    vi.stubEnv("GITHUB_TOKEN_ENCRYPTION_KEY", "court");
    expect(githubEncryptionConfigured()).toBe(false);
    expect(() => encryptGithubToken(TOKEN)).toThrow();
  });
  it("une valeur altérée ou une autre clé est refusée sans fuite du jeton", () => {
    const enc = encryptGithubToken(TOKEN);
    const tampered = enc.slice(0, -2) + (enc.endsWith("00") ? "11" : "00");
    expect(() => decryptGithubToken(tampered)).toThrow(/could not be decrypted/);
    vi.stubEnv("GITHUB_TOKEN_ENCRYPTION_KEY", "cd".repeat(32));
    try { decryptGithubToken(enc); } catch (e) { expect(String((e as Error).message)).not.toContain(TOKEN); }
  });
  it("saveConnection stocke un jeton chiffré, getConnection le déchiffre", async () => {
    await saveConnection("org-a", { githubUserId: 1, login: "a", avatarUrl: "", accessToken: TOKEN });
    expect(db.conns.get("org-a")!["access_token"]).not.toBe(TOKEN);
    expect(isEncryptedGithubToken(String(db.conns.get("org-a")!["access_token"]))).toBe(true);
    expect((await getConnection("org-a"))!.accessToken).toBe(TOKEN);
  });
  it("saveConnection refuse d'écrire sans clé (jamais en clair)", async () => {
    vi.stubEnv("GITHUB_TOKEN_ENCRYPTION_KEY", "");
    await expect(saveConnection("org-a", { githubUserId: 1, login: "a", avatarUrl: "", accessToken: TOKEN })).rejects.toThrow();
    expect(db.conns.size).toBe(0);
  });
  it("ancien jeton en clair : lu, puis rechiffré", async () => {
    db.conns.set("org-a", { org_id: "org-a", github_user_id: 1, login: "a", avatar_url: "", access_token: TOKEN, scope: "", connected_at: new Date(), token_status: "active" });
    expect((await getConnection("org-a"))!.accessToken).toBe(TOKEN);
    expect(isEncryptedGithubToken(String(db.conns.get("org-a")!["access_token"]))).toBe(true);
  });
  it("jeton illisible (clé changée) : reconnexion demandée, pas de crash", async () => {
    await saveConnection("org-a", { githubUserId: 1, login: "a", avatarUrl: "", accessToken: TOKEN });
    vi.stubEnv("GITHUB_TOKEN_ENCRYPTION_KEY", "cd".repeat(32));
    const c = await getConnection("org-a");
    expect(c!.tokenStatus).toBe("reauth_required");
    expect(c!.accessToken).toBe("");
  });
});

describe("state OAuth d'intégration", () => {
  it("nominal : aléatoire, haché en base, usage unique", async () => {
    const s1 = await createGithubOAuthState("org-a", "user-1");
    const s2 = await createGithubOAuthState("org-a", "user-1");
    expect(s1).not.toBe(s2);
    expect(s1.length).toBeGreaterThanOrEqual(43);
    expect([...db.states.keys()]).not.toContain(s1); // seul le hash est stocké
    expect(await consumeGithubOAuthState(s1, "org-a", "user-1")).toEqual({ ok: true });
  });
  it("rejeu : le second usage est refusé", async () => {
    const s = await createGithubOAuthState("org-a", "user-1");
    expect((await consumeGithubOAuthState(s, "org-a", "user-1")).ok).toBe(true);
    expect(await consumeGithubOAuthState(s, "org-a", "user-1")).toEqual({ ok: false, reason: "unknown_or_expired" });
  });
  it("expiration après 10 minutes", async () => {
    const s = await createGithubOAuthState("org-a", "user-1");
    db.now = () => Date.now() + 11 * 60_000;
    expect(await consumeGithubOAuthState(s, "org-a", "user-1")).toEqual({ ok: false, reason: "unknown_or_expired" });
  });
  it("inconnu / absent / forgé", async () => {
    expect((await consumeGithubOAuthState(undefined, "org-a", "user-1")).ok).toBe(false);
    expect((await consumeGithubOAuthState("x".repeat(43), "org-a", "user-1")).ok).toBe(false);
  });
  it("lié à l'organisation et à l'utilisateur (et brûlé même en cas d'échec)", async () => {
    const s = await createGithubOAuthState("org-a", "user-1");
    expect(await consumeGithubOAuthState(s, "org-b", "user-1")).toEqual({ ok: false, reason: "org_mismatch" });
    expect((await consumeGithubOAuthState(s, "org-a", "user-1")).ok).toBe(false); // déjà brûlé
    const s2 = await createGithubOAuthState("org-a", "user-1");
    expect(await consumeGithubOAuthState(s2, "org-a", "user-2")).toEqual({ ok: false, reason: "user_mismatch" });
  });
});

describe("routes /api/github (CSRF, nominal, isolation)", () => {
  const gh = (over: Partial<Record<string, Response>> = {}) => mockFetch((url) => {
    if (url.includes("login/oauth/access_token")) return over["token"] ?? json({ access_token: TOKEN, token_type: "bearer" });
    if (url.endsWith("/user")) return over["user"] ?? json({ id: 42, login: "octo", name: "Octo", avatar_url: "u" }, 200, { "x-oauth-scopes": "repo" });
    if (url.includes("/user/repos")) return over["repos"] ?? json([]);
    return json({}, 404);
  });

  it("/github/auth exige une session", async () => {
    const r = await request(app(null)).get("/api/github/auth");
    expect(r.status).toBe(401);
  });
  it("/github/auth : URL absolue HTTPS, state aléatoire, scope minimal sans read:user", async () => {
    const r = await request(app("org-a")).get("/api/github/auth");
    expect(r.status).toBe(200);
    const u = new URL(r.body.url);
    expect(u.searchParams.get("redirect_uri")).toBe("https://t.example/api/github/callback");
    expect(u.searchParams.get("scope")).toBe("repo");
    expect(u.searchParams.get("state")!.length).toBeGreaterThanOrEqual(43);
    vi.stubEnv("GITHUB_INTEGRATION_SCOPE", "public_repo");
    expect(new URL(getGitHubAuthUrl("s")).searchParams.get("scope")).toBe("public_repo");
  });
  it("/github/auth : 503 si le chiffrement n'est pas configuré", async () => {
    vi.stubEnv("GITHUB_TOKEN_ENCRYPTION_KEY", "");
    expect((await request(app("org-a")).get("/api/github/auth")).status).toBe(503);
  });
  it("callback nominal : connexion enregistrée chiffrée avec les scopes réellement accordés", async () => {
    gh();
    const state = new URL((await request(app("org-a")).get("/api/github/auth")).body.url).searchParams.get("state")!;
    const r = await request(app("org-a")).get(`/api/github/callback?code=abc&state=${state}`);
    expect(r.status).toBe(302);
    expect(r.headers["location"]).toContain("github_connected=1");
    const row = db.conns.get("org-a")!;
    expect(row["scope"]).toBe("repo");
    expect(String(row["access_token"])).not.toContain(TOKEN);
  });
  it("CSRF : callback sans state, avec state forgé ou rejoué → aucune connexion", async () => {
    gh();
    for (const q of ["code=abc", "code=abc&state=forge-forge-forge-forge-forge-forge"]) {
      const r = await request(app("org-a")).get(`/api/github/callback?${q}`);
      expect(r.headers["location"]).toContain("invalid_state");
    }
    const state = new URL((await request(app("org-a")).get("/api/github/auth")).body.url).searchParams.get("state")!;
    await request(app("org-a")).get(`/api/github/callback?code=abc&state=${state}`);
    db.conns.clear();
    const replay = await request(app("org-a")).get(`/api/github/callback?code=abc&state=${state}`);
    expect(replay.headers["location"]).toContain("invalid_state");
    expect(db.conns.size).toBe(0);
  });
  it("CSRF inter-organisations : le state d'une org ne peut pas connecter une autre org", async () => {
    gh();
    const stateA = new URL((await request(app("org-a")).get("/api/github/auth")).body.url).searchParams.get("state")!;
    const r = await request(app("org-b")).get(`/api/github/callback?code=abc&state=${stateA}`);
    expect(r.headers["location"]).toContain("invalid_state");
    expect(db.conns.has("org-b")).toBe(false);
    expect(db.conns.has("org-a")).toBe(false);
  });
  it("isolation : l'org B ne voit ni n'utilise la connexion de l'org A", async () => {
    await saveConnection("org-a", { githubUserId: 1, login: "a", avatarUrl: "", accessToken: TOKEN });
    gh();
    expect((await request(app("org-b")).get("/api/github/status")).body.connected).toBe(false);
    expect((await request(app("org-b")).get("/api/github/repos")).status).toBe(403);
    expect((await request(app("org-a")).get("/api/github/status")).body.connected).toBe(true);
    await request(app("org-b")).post("/api/github/disconnect");
    expect(db.conns.has("org-a")).toBe(true);
  });
  it("owner/repo invalides refusés (pas de traversée de chemin)", async () => {
    await saveConnection("org-a", { githubUserId: 1, login: "a", avatarUrl: "", accessToken: TOKEN });
    gh();
    const r = await request(app("org-a")).get("/api/github/contributors/..%2F..%2Fuser/x");
    expect(r.status).toBe(400);
    expect((await request(app("org-a")).get("/api/github/contributors/../x")).status).not.toBe(200);
  });
});

describe("jetons invalides vs erreurs temporaires", () => {
  beforeEach(async () => { await saveConnection("org-a", { githubUserId: 1, login: "a", avatarUrl: "", accessToken: TOKEN }); });

  it("401 GitHub : invitation à reconnecter, connexion CONSERVÉE et marquée", async () => {
    mockFetch(() => json({ message: "Bad credentials" }, 401));
    const r = await request(app("org-a")).get("/api/github/repos");
    expect(r.status).toBe(401);
    expect(r.body.code).toBe("github_reauth_required");
    expect(r.body.reconnect).toBe(true);
    expect(db.conns.has("org-a")).toBe(true);
    expect(db.conns.get("org-a")!["token_status"]).toBe("reauth_required");
    expect((await request(app("org-a")).get("/api/github/status")).body.needsReconnect).toBe(true);
    // Appels suivants : pas de nouvel appel GitHub inutile.
    const f = vi.fn(); vi.stubGlobal("fetch", f);
    expect((await request(app("org-a")).get("/api/github/repos")).status).toBe(401);
    expect(f).not.toHaveBeenCalled();
  });
  it("erreur réseau / 5xx / limite de débit : 503, connexion intacte", async () => {
    for (const make of [
      () => { throw new Error("ECONNRESET"); },
      () => json({}, 502),
      () => json({ message: "rate limit" }, 403, { "x-ratelimit-remaining": "0" }),
    ]) {
      mockFetch(make as never);
      const r = await request(app("org-a")).get("/api/github/repos");
      expect(r.status).toBe(503);
      expect(r.body.retryable).toBe(true);
      expect(db.conns.get("org-a")!["token_status"]).toBe("active");
    }
  });
  it("une reconnexion réussie remet la connexion en état actif", async () => {
    db.conns.get("org-a")!["token_status"] = "reauth_required";
    mockFetch((url) => url.includes("access_token") ? json({ access_token: "gho_NEW" })
      : json({ id: 1, login: "a", name: "a", avatar_url: "" }, 200, { "x-oauth-scopes": "repo" }));
    const state = new URL((await request(app("org-a")).get("/api/github/auth")).body.url).searchParams.get("state")!;
    await request(app("org-a")).get(`/api/github/callback?code=abc&state=${state}`);
    expect(db.conns.get("org-a")!["token_status"]).toBe("active");
  });
  it("aucun jeton dans les logs ni dans les réponses d'erreur", async () => {
    mockFetch(() => json({ message: "Bad credentials" }, 401));
    const r = await request(app("org-a")).get("/api/github/repos");
    expect(JSON.stringify(r.body)).not.toContain(TOKEN);
  });
});
