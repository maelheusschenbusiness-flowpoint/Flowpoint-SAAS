/**
 * Intégration GitHub — tests sur PostgreSQL RÉEL (rôles réels, RLS réelle).
 * Aucun mock de base : états OAuth, chiffrement en base, isolation entre organisations
 * sous le rôle `app_user`, accès concurrents.
 */
import { vi, describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";

vi.mock("@workspace/db", async (importOriginal) => importOriginal<typeof import("@workspace/db")>());
vi.mock("../lib/logger.js", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn(), fatal: vi.fn() },
}));

import type { PoolClient } from "pg";
import { pool } from "@workspace/db";
import { GITHUB_INTEGRATION_STATEMENTS } from "./github-integration-schema.js";
import { createGithubOAuthState, consumeGithubOAuthState, hashState } from "./github-oauth-state.js";
import { saveConnection, getConnection, markReauthRequired, disconnectGitHub } from "./github-service.js";
import { isEncryptedGithubToken } from "../lib/github-token-crypto.js";

const ORG_A = "gh-db-org-a";
const ORG_B = "gh-db-org-b";
const KEY = "ab".repeat(32);
let roleUsable = false;

beforeAll(async () => {
  process.env["GITHUB_TOKEN_ENCRYPTION_KEY"] = KEY;
  // Table des connexions : créée par la migration en CI ; garde-fou minimal ailleurs.
  await pool.query(`CREATE TABLE IF NOT EXISTS github_connections (
    id BIGSERIAL PRIMARY KEY, org_id TEXT NOT NULL UNIQUE DEFAULT 'default', github_user_id BIGINT NOT NULL DEFAULT 0,
    login TEXT, name TEXT, email TEXT, avatar_url TEXT, access_token TEXT, scope TEXT,
    connected_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ)`);
  for (const stmt of GITHUB_INTEGRATION_STATEMENTS) await pool.query(stmt);
  const c = await pool.connect();
  try { await c.query("SET ROLE app_user"); await c.query("RESET ROLE"); roleUsable = true; }
  catch { roleUsable = false; } finally { c.release(); }
});

async function clean() {
  await pool.query(`DELETE FROM github_oauth_states WHERE org_id = ANY($1::text[])`, [[ORG_A, ORG_B]]);
  await pool.query(`DELETE FROM github_connections WHERE org_id = ANY($1::text[])`, [[ORG_A, ORG_B]]);
}
beforeEach(clean);
afterAll(clean);

/** Une transaction comme withOrgDb : GUC + rôle app_user (RLS réellement évaluée). */
async function asOrg<T>(orgId: string, fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query(`SET LOCAL "app.current_org_id" = '${orgId}'`);
    await c.query("SET LOCAL ROLE app_user");
    return await fn(c);
  } finally { await c.query("ROLLBACK").catch(() => undefined); c.release(); }
}

describe("RLS de github_oauth_states", () => {
  it("le rôle app_user est utilisable (sinon ces tests ne prouveraient rien)", () => {
    expect(roleUsable, "SET ROLE app_user indisponible").toBe(true);
  });
  it("RLS activée avec une policy par opération isolant sur org_id", async () => {
    const r = await pool.query(
      `SELECT c.relrowsecurity AS rls,
              (SELECT COUNT(*) FROM pg_policies p WHERE p.schemaname='public' AND p.tablename='github_oauth_states') AS n,
              (SELECT BOOL_AND(COALESCE(p.qual,'')||COALESCE(p.with_check,'') ~ 'org_id')
                 FROM pg_policies p WHERE p.schemaname='public' AND p.tablename='github_oauth_states') AS isolated
         FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname='public' AND c.relname='github_oauth_states'`);
    expect(r.rows[0].rls).toBe(true);
    expect(Number(r.rows[0].n)).toBe(4);
    expect(r.rows[0].isolated).toBe(true);
  });
  it("sous app_user, une org ne voit pas et ne peut pas écrire pour une autre org", async () => {
    await createGithubOAuthState(ORG_A, "u1");
    await asOrg(ORG_B, async (c) => {
      expect((await c.query(`SELECT count(*)::int AS n FROM github_oauth_states WHERE org_id=$1`, [ORG_A])).rows[0].n).toBe(0);
      expect((await c.query(`DELETE FROM github_oauth_states WHERE org_id=$1`, [ORG_A])).rowCount).toBe(0);
      await expect(c.query(`INSERT INTO github_oauth_states (state_hash, org_id, expires_at) VALUES ('x', $1, now()+interval '1 min')`, [ORG_A]))
        .rejects.toThrow(/row-level security/i);
    });
    expect((await pool.query(`SELECT count(*)::int AS n FROM github_oauth_states WHERE org_id=$1`, [ORG_A])).rows[0].n).toBe(1);
  });
});

describe("state OAuth sur base réelle", () => {
  it("nominal : seul le hash est stocké, usage unique", async () => {
    const s = await createGithubOAuthState(ORG_A, "u1");
    const rows = (await pool.query(`SELECT state_hash FROM github_oauth_states WHERE org_id=$1`, [ORG_A])).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0].state_hash).toBe(hashState(s));
    expect(rows[0].state_hash).not.toBe(s);
    expect(await consumeGithubOAuthState(s, ORG_A, "u1")).toEqual({ ok: true });
    expect((await consumeGithubOAuthState(s, ORG_A, "u1")).ok).toBe(false); // rejeu
  });
  it("expiration", async () => {
    const s = await createGithubOAuthState(ORG_A, "u1");
    await pool.query(`UPDATE github_oauth_states SET expires_at = now() - interval '1 second' WHERE org_id=$1`, [ORG_A]);
    expect((await consumeGithubOAuthState(s, ORG_A, "u1")).ok).toBe(false);
  });
  it("une autre org ne peut ni consommer ni brûler le state (isolation RLS)", async () => {
    const s = await createGithubOAuthState(ORG_A, "u1");
    expect((await consumeGithubOAuthState(s, ORG_B, "u1")).ok).toBe(false);
    expect(await consumeGithubOAuthState(s, ORG_A, "u1")).toEqual({ ok: true }); // toujours valable pour A
  });
  it("un autre utilisateur de la même org est refusé et le state est brûlé", async () => {
    const s = await createGithubOAuthState(ORG_A, "u1");
    expect(await consumeGithubOAuthState(s, ORG_A, "u2")).toEqual({ ok: false, reason: "user_mismatch" });
    expect((await consumeGithubOAuthState(s, ORG_A, "u1")).ok).toBe(false);
  });
  it("consommation concurrente : exactement un succès", async () => {
    const s = await createGithubOAuthState(ORG_A, "u1");
    const res = await Promise.all(Array.from({ length: 12 }, () => consumeGithubOAuthState(s, ORG_A, "u1")));
    expect(res.filter((r) => r.ok)).toHaveLength(1);
  });
});

describe("connexions GitHub sur base réelle", () => {
  it("jeton chiffré en base, déchiffré en lecture", async () => {
    await saveConnection(ORG_A, { githubUserId: 7, login: "octo", avatarUrl: "", accessToken: "gho_REALTOKEN" });
    const raw = (await pool.query(`SELECT access_token, token_status FROM github_connections WHERE org_id=$1`, [ORG_A])).rows[0];
    expect(raw.access_token).not.toContain("gho_REALTOKEN");
    expect(isEncryptedGithubToken(raw.access_token)).toBe(true);
    expect(raw.token_status).toBe("active");
    expect((await getConnection(ORG_A))!.accessToken).toBe("gho_REALTOKEN");
  });
  it("sous app_user, l'org B ne voit pas la connexion de l'org A", async () => {
    await saveConnection(ORG_A, { githubUserId: 7, login: "octo", avatarUrl: "", accessToken: "gho_A" });
    await asOrg(ORG_B, async (c) => {
      expect((await c.query(`SELECT count(*)::int AS n FROM github_connections WHERE org_id=$1`, [ORG_A])).rows[0].n).toBe(0);
      expect((await c.query(`UPDATE github_connections SET login='pirate' WHERE org_id=$1`, [ORG_A])).rowCount).toBe(0);
    });
    expect((await pool.query(`SELECT login FROM github_connections WHERE org_id=$1`, [ORG_A])).rows[0].login).toBe("octo");
  });
  it("valeur en clair en base : jamais utilisée", async () => {
    await pool.query(`INSERT INTO github_connections (org_id, github_user_id, login, access_token) VALUES ($1, 1, 'x', 'gho_PLAINTEXT')`, [ORG_A]);
    const c = await getConnection(ORG_A);
    expect(c!.accessToken).toBe("");
    expect(c!.tokenStatus).toBe("reauth_required");
    expect((await pool.query(`SELECT access_token FROM github_connections WHERE org_id=$1`, [ORG_A])).rows[0].access_token).toBe("gho_PLAINTEXT");
  });
  it("reconnexions concurrentes : une seule ligne, chaînage cohérent des jetons remplacés", async () => {
    await saveConnection(ORG_A, { githubUserId: 7, login: "octo", avatarUrl: "", accessToken: "gho_T0" });
    const tokens = Array.from({ length: 8 }, (_, i) => `gho_T${i + 1}`);
    const results = await Promise.all(tokens.map((t) => saveConnection(ORG_A, { githubUserId: 7, login: "octo", avatarUrl: "", accessToken: t })));
    expect((await pool.query(`SELECT count(*)::int AS n FROM github_connections WHERE org_id=$1`, [ORG_A])).rows[0].n).toBe(1);
    const final = (await getConnection(ORG_A))!.accessToken;
    expect(tokens).toContain(final);
    // Chaque jeton, sauf le gagnant, est remplacé exactement une fois : jamais de jeton actif révoqué par erreur.
    const replaced = results.map((r) => r.previousToken).filter(Boolean).sort();
    expect(replaced).toEqual(["gho_T0", ...tokens.filter((t) => t !== final)].sort());
    expect(replaced).not.toContain(final);
  });
  it("un 401 tardif d'un ancien jeton ne marque pas la nouvelle connexion", async () => {
    await saveConnection(ORG_A, { githubUserId: 7, login: "octo", avatarUrl: "", accessToken: "gho_OLD" });
    const old = (await getConnection(ORG_A))!;
    await saveConnection(ORG_A, { githubUserId: 7, login: "octo", avatarUrl: "", accessToken: "gho_NEW" });
    expect(await markReauthRequired(ORG_A, old.storedToken)).toBe(false);
    expect((await getConnection(ORG_A))!.tokenStatus).toBe("active");
    const cur = (await getConnection(ORG_A))!;
    expect(await markReauthRequired(ORG_A, cur.storedToken)).toBe(true);
    expect((await getConnection(ORG_A))!.tokenStatus).toBe("reauth_required");
  });

  it("PREMIÈRE connexion simultanée (aucune ligne) : sérialisée par organisation, aucun jeton perdu", async () => {
    for (let round = 0; round < 5; round++) {
      await clean();
      const tokens = Array.from({ length: 10 }, (_, i) => `gho_FIRST_${round}_${i}`);
      const results = await Promise.all(tokens.map((t) => saveConnection(ORG_A, { githubUserId: 7, login: "octo", avatarUrl: "", accessToken: t })));
      expect((await pool.query(`SELECT count(*)::int AS n FROM github_connections WHERE org_id=$1`, [ORG_A])).rows[0].n).toBe(1);
      const final = (await getConnection(ORG_A))!.accessToken;
      const replaced = results.map((r) => r.previousToken).filter(Boolean).sort();
      // Chaque jeton sauf le gagnant est remplacé exactement une fois : aucun jeton « orphelin » non révoqué.
      expect(replaced).toEqual(tokens.filter((t) => t !== final).sort());
      expect(results.filter((r) => r.previousToken === null)).toHaveLength(1); // un seul « premier »
    }
  });
  it("organisations différentes : pas de blocage mutuel (verrou par organisation)", async () => {
    const [a, b] = await Promise.all([
      saveConnection(ORG_A, { githubUserId: 1, login: "a", avatarUrl: "", accessToken: "gho_A1" }),
      saveConnection(ORG_B, { githubUserId: 2, login: "b", avatarUrl: "", accessToken: "gho_B1" }),
    ]);
    expect(a.previousToken).toBeNull();
    expect(b.previousToken).toBeNull();
  });
});

describe("déconnexion conditionnelle", () => {
  it("supprime la connexion vue ; absente = « absent »", async () => {
    await saveConnection(ORG_A, { githubUserId: 7, login: "octo", avatarUrl: "", accessToken: "gho_D1" });
    const c = (await getConnection(ORG_A))!;
    expect(await disconnectGitHub(ORG_A, c.storedToken)).toBe("deleted");
    expect(await disconnectGitHub(ORG_A, c.storedToken)).toBe("absent");
  });
  it("une reconnexion intermédiaire n'est PAS supprimée (« changed »)", async () => {
    await saveConnection(ORG_A, { githubUserId: 7, login: "octo", avatarUrl: "", accessToken: "gho_OLD" });
    const seen = (await getConnection(ORG_A))!;
    await saveConnection(ORG_A, { githubUserId: 7, login: "octo", avatarUrl: "", accessToken: "gho_NEW" });
    expect(await disconnectGitHub(ORG_A, seen.storedToken)).toBe("changed");
    expect((await getConnection(ORG_A))!.accessToken).toBe("gho_NEW");
  });
  it("déconnexion concurrente avec reconnexion : le nouveau jeton survit toujours", async () => {
    for (let i = 0; i < 25; i++) {
      await clean();
      await saveConnection(ORG_A, { githubUserId: 7, login: "octo", avatarUrl: "", accessToken: `gho_OLD_${i}` });
      const seen = (await getConnection(ORG_A))!;
      const [d] = await Promise.all([
        disconnectGitHub(ORG_A, seen.storedToken),
        saveConnection(ORG_A, { githubUserId: 7, login: "octo", avatarUrl: "", accessToken: `gho_NEW_${i}` }),
      ]);
      expect(["deleted", "changed"]).toContain(d); // selon l'ordre ; jamais d'erreur
      const row = await getConnection(ORG_A);
      expect(row?.accessToken).toBe(`gho_NEW_${i}`); // le jeton enregistré par la reconnexion n'est jamais perdu
    }
  });
  it("une erreur de base n'est pas masquée", async () => {
    await expect(disconnectGitHub(ORG_A, "x".repeat(10) + "\u0000")).rejects.toThrow();
  });
});
