/**
 * Securite de l'isolation par organisation — base REELLE, role `app_user` utilisable.
 *  1. Falsification du contexte (GUC injecte avec apostrophes, `;`, `\`, tentative de SET ROLE).
 *  2. Sans contexte d'organisation : aucun acces « tout ».
 *  3. Concurrence : N requetes paralleles de M organisations sur un pool RESTREINT, aucune ligne croisee.
 *  4. Statique : l'identifiant d'organisation de withOrgDb ne provient jamais de req.body/query/params/headers.
 */
import { vi, describe, it, expect, beforeAll, afterAll } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";

vi.mock("@workspace/db", async (importOriginal) => importOriginal<typeof import("@workspace/db")>());
vi.mock("../lib/logger.js", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn(), fatal: vi.fn() },
}));
import { pool, withOrgDb, withOrgDbClient, __resetAppUserRoleStateForTests } from "@workspace/db";

const ORGS = Array.from({ length: 12 }, (_, i) => `sec-org-${i}`);
let roleUsable = false;

beforeAll(async () => {
  const c = await pool.connect();
  try {
    const has = await c.query("SELECT 1 FROM pg_roles WHERE rolname='app_user'");
    if (has.rowCount === 0) await c.query("CREATE ROLE app_user NOLOGIN");
    await c.query("GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO app_user");
    try { await c.query("SET ROLE app_user"); await c.query("RESET ROLE"); roleUsable = true; } catch { /* skip */ }
  } finally { c.release(); }
  if (!roleUsable) return;
  __resetAppUserRoleStateForTests();
  await pool.query(`DELETE FROM notifications WHERE id LIKE 'sec-%'`);
  for (const [i, org] of [...ORGS, "default"].entries())
    for (let j = 0; j < 3; j++)
      await pool.query(`INSERT INTO notifications (id, org_id, title, message) VALUES ($1,$2,'t','m')`, [`sec-${i}-${j}`, org]);
});
afterAll(async () => { await pool.query(`DELETE FROM notifications WHERE id LIKE 'sec-%'`); });

describe("falsification du contexte d'organisation", () => {
  const evil = [
    "x' OR '1'='1", "x'; SET LOCAL ROLE postgres; --", "sec-org-0'' --", "\\", "x\\'; SELECT 1; --",
    "sec-org-0\u0000", "'", "\"; DROP TABLE notifications; --",
  ];
  for (const org of evil) {
    it(`orgId hostile ${JSON.stringify(org).slice(0, 40)} : litteral inerte, role inchange, 0 ligne`, async (ctx) => {
      if (!roleUsable) return ctx.skip();
      let seen: any;
      try {
        seen = await withOrgDb(org, async (c) => (await c.query(
          `SELECT current_user u, current_setting('app.current_org_id', true) g, (SELECT count(*)::int FROM notifications) n`)).rows[0]);
      } catch (e: any) {
        // rejet (ex. octet nul) acceptable : jamais un acces elargi
        expect(String(e.message)).toMatch(/null|invalid|byte/i);
        return;
      }
      expect(seen.u).toBe("app_user");
      expect(seen.g).toBe(org);
      expect(seen.n).toBe(0);
    });
  }
  it("LIMITE documentee : du SQL libre pourrait changer le GUC dans la transaction (aucune route n'accepte de SQL fourni par le client)", async (ctx) => {
    if (!roleUsable) return ctx.skip();
    // Documente la limite : un appelant qui controlerait le SQL pourrait faire SET LOCAL.
    // Garantie reelle = le SQL est TOUJOURS ecrit par le serveur (voir test statique ci-dessous).
    const n = await withOrgDb(ORGS[0]!, async (c) => {
      await c.query(`SET LOCAL "app.current_org_id" = '${ORGS[1]}'`);
      return (await c.query(`SELECT count(*)::int n FROM notifications WHERE id LIKE 'sec-%'`)).rows[0].n;
    });
    expect(n).toBe(3);
  });
  it("RESET ROLE dans la transaction est possible pour du SQL libre : prouve que la garantie repose sur l'absence de SQL libre", async (ctx) => {
    if (!roleUsable) return ctx.skip();
    const u = await withOrgDb(ORGS[0]!, async (c) => { await c.query("RESET ROLE"); return (await c.query("SELECT current_user u")).rows[0].u; });
    expect(u).not.toBe("app_user");
  });
});

describe("sans contexte d'organisation", () => {
  it("GUC absent : 0 ligne sur toute table tenant-scoped", async (ctx) => {
    if (!roleUsable) return ctx.skip();
    const c = await pool.connect();
    try {
      await c.query("BEGIN"); await c.query("SET LOCAL ROLE app_user");
      for (const t of ["notifications", "monitors", "audits", "tracked_keywords", "org_settings", "team_members"])
        expect((await c.query(`SELECT count(*)::int n FROM ${t}`)).rows[0].n, t).toBe(0);
      await expect(c.query(`INSERT INTO notifications (id, org_id, title, message) VALUES ('sec-x','sec-org-0','t','m')`)).rejects.toThrow(/row-level security/);
      await c.query("ROLLBACK");
    } finally { c.release(); }
  });
  it("orgId 'default' : ne voit QUE les lignes org_id='default', jamais celles des vraies organisations", async (ctx) => {
    if (!roleUsable) return ctx.skip();
    const ids = await withOrgDb("default", async (c) => (await c.query(`SELECT DISTINCT org_id FROM notifications WHERE id LIKE 'sec-%'`)).rows.map((r) => r.org_id));
    expect(ids).toEqual(["default"]);
  });
  it("chaine vide : 0 ligne", async (ctx) => {
    if (!roleUsable) return ctx.skip();
    expect(await withOrgDb("", async (c) => (await c.query(`SELECT count(*)::int n FROM notifications WHERE id LIKE 'sec-%'`)).rows[0].n)).toBe(0);
  });
});

describe("concurrence sur pool restreint", () => {
  it("200 transactions paralleles de 12 organisations sur un pool de 4 connexions : zero ligne croisee, zero fuite", async (ctx) => {
    if (!roleUsable) return ctx.skip();
    const small = new pg.Pool({ connectionString: process.env["DATABASE_URL"], max: 4 });
    try {
      const jobs = Array.from({ length: 200 }, (_, k) => {
        const org = ORGS[(k * 5) % ORGS.length]!;
        return (async () => {
          const c = await small.connect();
          try {
            return await withOrgDbClient(c, org, async (cl) => {
              if (k % 7 === 0) await cl.query("SELECT pg_sleep(0.002)");
              if (k % 11 === 0) throw new Error("echec volontaire");
              const r = await cl.query(`SELECT DISTINCT org_id, current_user u FROM notifications WHERE id LIKE 'sec-%'`);
              return { org, rows: r.rows };
            });
          } catch (e: any) { return { org, failed: e.message }; } finally { c.release(); }
        })();
      });
      const res = await Promise.all(jobs);
      let ok = 0;
      for (const r of res as any[]) {
        if (r.failed) { expect(r.failed).toBe("echec volontaire"); continue; }
        ok++;
        expect(r.rows).toEqual([{ org_id: r.org, u: "app_user" }]);
      }
      expect(ok).toBeGreaterThan(150);
      // les connexions rendues au pool sont propres
      const clean = await Promise.all(Array.from({ length: 8 }, async () => {
        const c = await small.connect();
        try { return (await c.query(`SELECT current_setting('app.current_org_id', true) g, current_user u`)).rows[0]; } finally { c.release(); }
      }));
      for (const s of clean) { expect(s.u).not.toBe("app_user"); expect(s.g === "" || s.g === null).toBe(true); }
    } finally { await small.end(); }
  });
});

describe("statique : origine de l'identifiant d'organisation", () => {
  const SRC = join(__dirname, "..");
  const files = (d = SRC, o: string[] = []): string[] => {
    for (const n of readdirSync(d)) { const p = join(d, n);
      if (statSync(p).isDirectory()) { if (n !== "node_modules") files(p, o); }
      else if (p.endsWith(".ts") && !p.endsWith(".test.ts") && !p.includes("/tests/")) o.push(p); }
    return o;
  };
  it("req.orgId n'est affecte que par orgContext.ts (+ public-billing.ts : identifiant issu de la SESSION verifiee, routeur monte avant orgContext)", () => {
    const bad = files().filter((f) => !f.endsWith("middlewares/orgContext.ts") && !f.endsWith("routes/public-billing.ts") && /\breq\.orgId\s*=[^=]/.test(readFileSync(f, "utf8")));
    expect(bad).toEqual([]);
  });
  it("aucun withOrgDb(...) n'est appele avec un identifiant tire de req.body / req.query / req.params / req.headers", () => {
    const bad: string[] = [];
    for (const f of files()) {
      const s = readFileSync(f, "utf8");
      for (const m of s.matchAll(/withOrgDb(?:Client)?\(\s*(?:\w+\s*,\s*)?([^,)]+)/g)) {
        if (/req\.(body|query|params|headers)|\bheaders\[|x-org-id/i.test(m[1]!)) bad.push(`${f}: ${m[0]}`);
      }
    }
    expect(bad).toEqual([]);
  });
  it("l'en-tete X-Org-Id n'est lu nulle part (autorise en CORS seulement)", () => {
    const bad = files().filter((f) => !f.endsWith("/app.ts") && /x-org-id/i.test(readFileSync(f, "utf8")));
    expect(bad).toEqual([]);
  });
});
