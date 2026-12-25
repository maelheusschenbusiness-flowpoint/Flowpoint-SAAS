/**
 * Aucune fuite de role / GUC entre deux requetes qui reutilisent la MEME
 * connexion physique (cas du pool applicatif et du pooler en mode transaction).
 * Base REELLE ; ignores si `app_user` n'est pas utilisable.
 */
import { vi, describe, it, expect, beforeAll, afterAll } from "vitest";

vi.mock("@workspace/db", async (importOriginal) => importOriginal<typeof import("@workspace/db")>());
vi.mock("../lib/logger.js", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn(), fatal: vi.fn() },
}));

import type { PoolClient } from "pg";
import {
  pool, withOrgDb, withOrgDbClient, __resetAppUserRoleStateForTests, isAppUserRoleUnavailable,
} from "@workspace/db";

const ORG_A = "reuse-org-a";
const ORG_B = "reuse-org-b";
let roleUsable = false;

const state = (c: Pick<PoolClient, "query">) =>
  c.query(`SELECT current_user AS usr, session_user AS sess, current_setting('app.current_org_id', true) AS guc,
                  pg_backend_pid() AS pid, (SELECT count(*)::int FROM notifications) AS visible`);

beforeAll(async () => {
  const c = await pool.connect();
  try {
    const has = await c.query("SELECT 1 FROM pg_roles WHERE rolname = 'app_user'");
    if (has.rowCount === 0) await c.query("CREATE ROLE app_user NOLOGIN");
    await c.query("GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO app_user");
    try { await c.query("SET ROLE app_user"); await c.query("RESET ROLE"); roleUsable = true; } catch { roleUsable = false; }
  } finally { c.release(); }
  if (!roleUsable) return;
  __resetAppUserRoleStateForTests();
  await pool.query(`DELETE FROM notifications WHERE id LIKE 'reuse-%'`);
  for (const [id, org] of [["reuse-1", ORG_A], ["reuse-2", ORG_A], ["reuse-3", ORG_B]]) {
    await pool.query(`INSERT INTO notifications (id, org_id, title, message) VALUES ($1,$2,'t','m')`, [id, org]);
  }
});

afterAll(async () => {
  await pool.query(`DELETE FROM notifications WHERE id LIKE 'reuse-%'`);
});

describe("reutilisation d'une meme connexion physique", () => {
  it("withOrgDb enchaine sur la meme connexion : role et GUC reviennent a l'etat initial entre deux organisations", async (ctx) => {
    if (!roleUsable) return ctx.skip();
    const c = await pool.connect();
    try {
      const initial = (await state(c)).rows[0];
      const seenA = await withOrgDbClient(c, ORG_A, async (cl) => (await state(cl)).rows[0]);
      const after1 = (await state(c)).rows[0];
      const seenB = await withOrgDbClient(c, ORG_B, async (cl) => (await state(cl)).rows[0]);
      const after2 = (await state(c)).rows[0];

      expect(seenA.pid).toBe(seenB.pid);                 // meme connexion physique
      expect(seenA.usr).toBe("app_user");                // role restreint DANS la transaction
      expect(seenA.guc).toBe(ORG_A);
      expect(seenA.visible).toBe(2);                     // A voit ses 2 lignes seulement
      expect(seenB.usr).toBe("app_user");
      expect(seenB.guc).toBe(ORG_B);
      expect(seenB.visible).toBe(1);                     // B ne voit pas celles de A
      for (const after of [after1, after2]) {            // rien ne fuit apres COMMIT
        expect(after.usr).toBe(initial.usr);
        expect(after.guc === "" || after.guc === null).toBe(true);
      }
    } finally { c.release(); }
  });

  it("apres une erreur SQL au milieu (transaction avortee) puis ROLLBACK : aucune fuite, la connexion est reutilisable", async (ctx) => {
    if (!roleUsable) return ctx.skip();
    const c = await pool.connect();
    try {
      const initial = (await state(c)).rows[0];
      await expect(withOrgDbClient(c, ORG_A, async (cl) => {
        await cl.query("SELECT 1");
        await cl.query("SELECT * FROM table_qui_nexiste_pas"); // erreur -> transaction avortee
        return "jamais";
      })).rejects.toThrow(/table_qui_nexiste_pas/);
      const afterErr = (await state(c)).rows[0];
      expect(afterErr.usr).toBe(initial.usr);
      expect(afterErr.guc === "" || afterErr.guc === null).toBe(true);
      // La requete suivante, autre organisation, sur la MEME connexion : contexte propre.
      const seenB = await withOrgDbClient(c, ORG_B, async (cl) => (await state(cl)).rows[0]);
      expect(seenB.pid).toBe(afterErr.pid);
      expect(seenB.guc).toBe(ORG_B);
      expect(seenB.visible).toBe(1);
    } finally { c.release(); }
  });

  it("exception applicative levee DANS le callback : ROLLBACK, pas de GUC/role residuel", async (ctx) => {
    if (!roleUsable) return ctx.skip();
    const c = await pool.connect();
    try {
      await expect(withOrgDbClient(c, ORG_A, async (cl) => {
        await cl.query(`INSERT INTO notifications (id, org_id, title, message) VALUES ('reuse-rollback', $1, 't', 'm')`, [ORG_A]);
        throw new Error("echec applicatif");
      })).rejects.toThrow("echec applicatif");
      const after = (await state(c)).rows[0];
      expect(after.guc === "" || after.guc === null).toBe(true);
      const leaked = await pool.query(`SELECT 1 FROM notifications WHERE id='reuse-rollback'`);
      expect(leaked.rowCount).toBe(0);                    // l'ecriture a bien ete annulee
    } finally { c.release(); }
  });

  it("une connexion obtenue par le pool juste apres withOrgDb est privilegiee et sans GUC (pool reel)", async (ctx) => {
    if (!roleUsable) return ctx.skip();
    const pidInside = await withOrgDb(ORG_A, async (cl) => (await state(cl)).rows[0]);
    const next = (await state(pool)).rows[0];
    expect(next.usr).not.toBe("app_user");
    expect(next.guc === "" || next.guc === null).toBe(true);
    expect(typeof pidInside.pid).toBe("number");
  });

  it("parallele : 30 transactions entrelacees sur des organisations alternees ne voient JAMAIS la ligne de l'autre", async (ctx) => {
    if (!roleUsable) return ctx.skip();
    const res = await Promise.all(Array.from({ length: 30 }, (_, i) => {
      const org = i % 2 ? ORG_A : ORG_B;
      return withOrgDb(org, async (cl) => {
        const r = await cl.query(`SELECT DISTINCT org_id FROM notifications WHERE id LIKE 'reuse-%'`);
        return { org, orgs: r.rows.map((x) => x.org_id) };
      });
    }));
    for (const r of res) expect(r.orgs).toEqual([r.org]);
  });
});

describe("drapeau colle _appUserRoleUnavailable", () => {
  const fakeClient = (failWith: { code?: string; message: string }) => {
    const calls: string[] = [];
    const client = {
      query: async (sql: string) => {
        calls.push(sql);
        if (/SET LOCAL ROLE/.test(sql)) throw Object.assign(new Error(failWith.message), { code: failWith.code });
        return { rows: [], rowCount: 0 };
      },
    } as unknown as PoolClient;
    return { client, calls };
  };

  it("erreur TRANSITOIRE sur SET LOCAL ROLE : l'erreur remonte, ROLLBACK, la RLS reste active (drapeau NON positionne)", async () => {
    __resetAppUserRoleStateForTests();
    const { client, calls } = fakeClient({ code: "57014", message: "canceling statement due to statement timeout" });
    await expect(withOrgDbClient(client, ORG_A, async () => "ok")).rejects.toThrow(/statement timeout/);
    expect(calls).toContain("ROLLBACK");
    expect(isAppUserRoleUnavailable()).toBe(false);
  });

  it("erreur de PRIVILEGE (42501) : bascule durable en mode GUC seul, transaction recuperee", async () => {
    __resetAppUserRoleStateForTests();
    const { client, calls } = fakeClient({ code: "42501", message: "permission denied to set role" });
    await expect(withOrgDbClient(client, ORG_A, async () => "ok")).resolves.toBe("ok");
    expect(isAppUserRoleUnavailable()).toBe(true);
    expect(calls.filter((s) => s === "BEGIN").length).toBe(2);
    __resetAppUserRoleStateForTests();
  });
});
