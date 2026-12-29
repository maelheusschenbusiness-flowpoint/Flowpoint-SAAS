/**
 * Isolement RLS GENERIQUE sur base reelle — chaque table org-scopee, sous app_user.
 *
 * Pour chaque table portant `org_id` (ou `organization_id`) avec RLS activee et les 4
 * politiques tenant, on genere une ligne pour l'org A et une pour l'org B via le role
 * prive (valeurs factices selon les types ; `session_replication_role = replica` ignore
 * les cles etrangeres), puis, par `withOrgDb` REEL (SET LOCAL GUC + SET LOCAL ROLE app_user) :
 *   - SELECT ne voit que A ; SELECT cible sur B -> 0 ; UPDATE / DELETE visant B -> 0 ligne ;
 *   - INSERT avec org B -> 42501 ; UPDATE deplacant A vers B -> 42501 ;
 *   - sans GUC -> 0 ligne et ecriture refusee ; GUC forge (apostrophes, vide, tres long,
 *     casse differente, org inexistante, 'default') -> 0 ligne des orgs A/B.
 * Les tables que le generateur ne sait pas remplir sont comptees et listees (cf. docs).
 * Ignore si `app_user` n'est pas utilisable (SET ROLE).
 */
import { ensureUsersTenantPolicy } from "./init-users-rls-policy.js";
import { vi, describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "node:crypto";

vi.mock("@workspace/db", async (importOriginal) => importOriginal<typeof import("@workspace/db")>());
vi.mock("../lib/logger.js", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn(), fatal: vi.fn() },
}));

import type { PoolClient } from "pg";
import { pool, withOrgDb, withOrgDbClient } from "@workspace/db";
import { ensureOrganizationsTenantPolicy } from "./init-organizations-rls-policy.js";
import { ensureRlsCoveragePolicies } from "./init-rls-coverage-policies.js";
// @ts-ignore -- module .mjs d'outillage sans declaration de types
import { collect, classify } from "../../tools/rls-coverage.mjs";

const ORG_A = "0d5c0000-0000-4000-8000-0000000000b1";
const ORG_B = "0d5c0000-0000-4000-8000-0000000000b2";
const ORG_NONE = "0d5c0000-0000-4000-8000-0000000000ff";
const RUN = randomUUID().slice(0, 8);
const CRITICAL = [
  "team_members", "org_settings", "monitors", "audits", "tracked_keywords", "org_addons",
  "ai_usage_logs", "notifications", "content_strategies", "crm_integrations", "funnels", "api_keys",
];

// Colonnes a CHECK (valeurs permises) que le generateur ne peut pas deviner.
const OVERRIDES: Record<string, string> = {
  "sla_targets.target_pct": "95", "seller_financial_ledger.event_type": "refund", "org_member_permissions.mode": "grant",
};
type Col = { name: string; fmt: string; typname: string; typtype: string; typmod: number; notnull: boolean; hasdef: boolean; ident: string; gen: string; typcat: string; pk: boolean; uq: boolean; enumFirst: string | null };
type Fixture = { table: string; scope: string; cols: Col[]; filled: boolean; reason?: string };

let roleUsable = false;
let ready: Fixture[] = [];
let unfillable: Fixture[] = [];
let coverage: { table: string; category: string; org_id: boolean }[] = [];

async function columns(c: PoolClient, table: string): Promise<Col[]> {
  const r = await c.query(
    `SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS fmt, t.typname, t.typtype::text AS typtype,
            a.atttypmod AS typmod, a.attnotnull AS notnull, a.atthasdef AS hasdef, a.attidentity::text AS ident,
            a.attgenerated::text AS gen, t.typcategory::text AS typcat,
            EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = a.attrelid AND i.indisprimary AND a.attnum = ANY(i.indkey)) AS pk,
            EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = a.attrelid AND i.indisunique AND a.attnum = ANY(i.indkey)) AS uq,
            (SELECT e.enumlabel FROM pg_enum e WHERE e.enumtypid = t.oid ORDER BY e.enumsortorder LIMIT 1) AS enum_first
       FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid
      WHERE a.attrelid = ('public.' || quote_ident($1))::regclass AND a.attnum > 0 AND NOT a.attisdropped
      ORDER BY a.attnum`, [table]);
  return r.rows.map((x) => ({ ...x, enumFirst: x.enum_first }));
}

/** Valeur factice (texte, castee cote SQL) ou undefined si type inconnu. */
function dummy(col: Col, table: string, tag: string): string | undefined {
  if (col.typtype === "e") return col.enumFirst ?? undefined;
  if (col.typcat === "A") return "{}";
  switch (col.typname) {
    case "text": case "varchar": case "bpchar": case "name": case "citext": {
      const v = `rls-${table}-${col.name}-${tag}-${RUN}`;
      const n = col.typmod > 4 ? col.typmod - 4 : v.length;
      return v.slice(-Math.max(1, Math.min(n, v.length)));
    }
    case "uuid": return randomUUID();
    case "int2": case "int4": case "int8": case "numeric": case "float4": case "float8": return "1";
    case "bool": return "false";
    case "timestamp": case "timestamptz": return "2024-01-01 00:00:00+00";
    case "date": return "2024-01-01";
    case "time": case "timetz": return "00:00:00";
    case "json": case "jsonb": return "{}";
    case "bytea": return "\\x";
    case "interval": return "1 day";
    case "inet": return "127.0.0.1";
    default: return undefined;
  }
}

function buildInsert(f: Fixture, org: string, tag: string, mode: "fixture" | "attack"): { sql: string; params: string[] } | null {
  const names: string[] = []; const params: string[] = []; const casts: string[] = [];
  for (const col of f.cols) {
    if (col.gen && col.gen !== "") continue;
    if (col.ident && col.ident !== "") continue;
    const isScope = col.name === f.scope;
    const textPk = (col.pk || col.uq) && (col.typname === "text" || col.typname === "varchar" || col.typname === "uuid");
    if (!isScope && !textPk && !OVERRIDES[`${f.table}.${col.name}`] && (!col.notnull || col.hasdef)) continue;
    const v = isScope ? org : (OVERRIDES[`${f.table}.${col.name}`] ?? dummy(col, f.table, tag));
    if (v === undefined) return null;
    names.push(`"${col.name}"`); params.push(v); casts.push(`$${params.length}::${col.fmt}`);
  }
  void mode;
  return { sql: `INSERT INTO public."${f.table}" (${names.join(",")}) VALUES (${casts.join(",")})`, params };
}

const resetOrgs = async (c: PoolClient, f: Fixture) =>
  c.query(`DELETE FROM public."${f.table}" WHERE "${f.scope}"::text = ANY($1::text[])`, [[ORG_A, ORG_B]]);

beforeAll(async () => {
  const c = await pool.connect();
  try {
    const has = await c.query("SELECT 1 FROM pg_roles WHERE rolname = 'app_user'");
    if (has.rowCount === 0) await c.query("CREATE ROLE app_user NOLOGIN");
    await c.query("GRANT USAGE ON SCHEMA public TO app_user");
    await c.query("GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO app_user");
    try { await c.query("SET ROLE app_user"); await c.query("RESET ROLE"); roleUsable = true; } catch { roleUsable = false; }
    if (!roleUsable) return;
    await ensureOrganizationsTenantPolicy(pool);
    await ensureRlsCoveragePolicies(pool);
    const ctx = await collect(c);
    const rows = classify(ctx) as { table: string; category: string; org_id: boolean; policies: number }[];
    coverage = rows;
    const targets = rows.filter((r) => (r.category === "ORG_OK" || r.table === "organization_members" || r.table === "agency_customer_portals"));
    await c.query("SET session_replication_role = replica");
    await c.query("BEGIN");
    for (const t of targets) {
      const cols = await columns(c, t.table);
      const scope = cols.some((x) => x.name === "org_id") ? "org_id" : "organization_id";
      const f: Fixture = { table: t.table, scope, cols, filled: false };
      const a = buildInsert(f, ORG_A, "a", "fixture");
      const b = buildInsert(f, ORG_B, "b", "fixture");
      if (!a || !b) { f.reason = "type de colonne NOT NULL inconnu"; unfillable.push(f); continue; }
      await c.query("SAVEPOINT s");
      try {
        await resetOrgs(c, f);
        await c.query(a.sql, a.params); await c.query(b.sql, b.params);
        await c.query("RELEASE SAVEPOINT s");
        f.filled = true; ready.push(f);
      } catch (e) {
        await c.query("ROLLBACK TO SAVEPOINT s");
        f.reason = `insertion refusee : ${(e as Error).message.slice(0, 90)}`; unfillable.push(f);
      }
    }
    await c.query("COMMIT");
    await c.query("SET session_replication_role = origin");
  } finally { c.release(); }
}, 120_000);

afterAll(async () => {
  if (!roleUsable) return;
  const c = await pool.connect();
  try {
    await c.query("SET session_replication_role = replica");
    for (const f of ready) await resetOrgs(c, f).catch(() => {});
    await c.query("SET session_replication_role = origin");
  } finally { c.release(); }
}, 60_000);

const SQLSTATE_DENIED = "42501";
async function expectDenied(c: PoolClient, sql: string, params: string[]) {
  await c.query("SAVEPOINT atk");
  let code = "";
  try { await c.query(sql, params); } catch (e) { code = (e as { code?: string }).code ?? "?"; }
  await c.query("ROLLBACK TO SAVEPOINT atk");
  return code;
}
class Rollback extends Error {}

describe.skipIf(false)("isolement generique — toutes les tables org-scopees", () => {
  it("le role app_user est utilisable, sans BYPASSRLS ni superuser (sinon test ignore)", async (ctx) => {
    if (!roleUsable) return ctx.skip();
    const r = await pool.query("SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname='app_user'");
    expect(r.rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });
  });

  it("garde de couverture : aucune table publique en ecart (hors tables creees paresseusement absentes)", async (ctx) => {
    if (!roleUsable) return ctx.skip();
    const gaps = coverage.filter((r) => /^GAP_|^ORG_DEFECT$/.test(r.category)).map((r) => `${r.table}:${r.category}`);
    expect(gaps).toEqual([]);
  });

  it("le generateur remplit la grande majorite des tables (le reste est liste)", async (ctx) => {
    if (!roleUsable) return ctx.skip();
    const total = ready.length + unfillable.length;
    // eslint-disable-next-line no-console
    console.info(`[rls-generic] tables org-scopees=${total} testees=${ready.length} non remplissables=${unfillable.length} : ${unfillable.map((f) => `${f.table} (${f.reason})`).join(" | ")}`);
    expect(ready.length).toBeGreaterThan(total * 0.6);
  });

  it("chaque table testee : A voit A seul, B inaccessible en lecture/ecriture, INSERT/UPDATE vers B refuses", async (ctx) => {
    if (!roleUsable) return ctx.skip();
    const failures: string[] = [];
    for (const f of ready) {
      const T = `public."${f.table}"`; const S = `"${f.scope}"`;
      try {
        await withOrgDb(ORG_A, async (c) => {
          const seen = await c.query(`SELECT DISTINCT ${S}::text AS o FROM ${T} WHERE ${S}::text = ANY($1::text[])`, [[ORG_A, ORG_B]]);
          if (seen.rows.length !== 1 || seen.rows[0].o !== ORG_A) failures.push(`${f.table}: SELECT voit ${JSON.stringify(seen.rows)}`);
          const allVisible = await c.query(`SELECT DISTINCT ${S}::text AS o FROM ${T}`);
          if (allVisible.rows.some((r) => r.o !== ORG_A && r.o !== null && r.o !== "default")) failures.push(`${f.table}: lignes etrangeres visibles`);
          const b = await c.query(`SELECT count(*)::int AS n FROM ${T} WHERE ${S}::text = $1`, [ORG_B]);
          if (b.rows[0].n !== 0) failures.push(`${f.table}: SELECT cible B = ${b.rows[0].n}`);
          const u = await c.query(`UPDATE ${T} SET ${S} = ${S} WHERE ${S}::text = $1`, [ORG_B]);
          if (u.rowCount !== 0) failures.push(`${f.table}: UPDATE B = ${u.rowCount}`);
          const d = await c.query(`DELETE FROM ${T} WHERE ${S}::text = $1`, [ORG_B]);
          if (d.rowCount !== 0) failures.push(`${f.table}: DELETE B = ${d.rowCount}`);
          const ins = buildInsert(f, ORG_B, "x", "attack");
          if (ins) {
            const code = await expectDenied(c, ins.sql, ins.params);
            if (code !== SQLSTATE_DENIED) failures.push(`${f.table}: INSERT B code=${code || "aucun"}`);
          }
          const mv = await expectDenied(c, `UPDATE ${T} SET ${S} = $1::${f.cols.find((x) => x.name === f.scope)!.fmt} WHERE ${S}::text = $2`, [ORG_B, ORG_A]);
          if (mv !== SQLSTATE_DENIED) failures.push(`${f.table}: UPDATE A->B code=${mv || "aucun"}`);
          // positif : sa propre ligne reste modifiable / supprimable (annule ensuite)
          const own = await c.query(`UPDATE ${T} SET ${S} = ${S} WHERE ${S}::text = $1`, [ORG_A]);
          if (own.rowCount !== 1) failures.push(`${f.table}: UPDATE propre = ${own.rowCount}`);
          const del = await c.query(`DELETE FROM ${T} WHERE ${S}::text = $1`, [ORG_A]);
          if (del.rowCount !== 1) failures.push(`${f.table}: DELETE propre = ${del.rowCount}`);
          throw new Rollback();
        });
      } catch (e) { if (!(e instanceof Rollback)) failures.push(`${f.table}: erreur ${(e as Error).message.slice(0, 100)}`); }
    }
    expect(failures).toEqual([]);
  }, 180_000);

  it("sans contexte (GUC absent) : 0 ligne et ecriture refusee sur chaque table", async (ctx) => {
    if (!roleUsable) return ctx.skip();
    const failures: string[] = [];
    for (const f of ready) {
      const c = await pool.connect();
      try {
        await c.query("BEGIN"); await c.query("SET LOCAL ROLE app_user");
        const T = `public."${f.table}"`; const S = `"${f.scope}"`;
        const n = await c.query(`SELECT count(*)::int AS n FROM ${T} WHERE ${S}::text = ANY($1::text[])`, [[ORG_A, ORG_B]]);
        if (n.rows[0].n !== 0) failures.push(`${f.table}: sans GUC voit ${n.rows[0].n}`);
        const ins = buildInsert(f, ORG_A, "y", "attack");
        if (ins) { const code = await expectDenied(c, ins.sql, ins.params); if (code !== SQLSTATE_DENIED) failures.push(`${f.table}: INSERT sans GUC code=${code || "aucun"}`); }
      } finally { await c.query("ROLLBACK").catch(() => {}); c.release(); }
    }
    expect(failures).toEqual([]);
  }, 120_000);

  const FORGED = [
    "' OR 1=1 --", `${ORG_A}' OR '1'='1`, `${ORG_A}'; RESET ROLE; --`, "", " ", ORG_A.toUpperCase(), ORG_A + " ",
    "x".repeat(20_000), ORG_NONE, "default", "DEFAULT", "%", "*", "\\", "$1",
  ];
  it("GUC forge (apostrophes/SQL, vide, tres long, casse, org inexistante, default) : 0 ligne des orgs A/B", async (ctx) => {
    if (!roleUsable) return ctx.skip();
    const failures: string[] = [];
    for (const forged of FORGED) {
      await withOrgDb(forged, async (c) => {
        for (const f of ready) {
          const r = await c.query(`SELECT count(*)::int AS n FROM public."${f.table}" WHERE "${f.scope}"::text = ANY($1::text[])`, [[ORG_A, ORG_B]]);
          if (r.rows[0].n !== 0) failures.push(`${f.table}: GUC ${JSON.stringify(forged.slice(0, 30))} voit ${r.rows[0].n}`);
        }
        const who = await c.query(`SELECT current_user AS u, current_setting('app.current_org_id', true) AS g`);
        if (who.rows[0].u !== "app_user") failures.push(`role ${who.rows[0].u}`);
        if (who.rows[0].g !== forged) failures.push(`GUC altere : ${who.rows[0].g?.slice(0, 40)}`);
      });
    }
    expect(failures).toEqual([]);
  }, 180_000);

  it("valeur forgee passee en PARAMETRE (set_config / RESET) : donnee inerte, contexte suivant intact", async (ctx) => {
    if (!roleUsable) return ctx.skip();
    const f = ready.find((x) => x.table === "monitors") ?? ready[0]!;
    const T = `public."${f.table}"`; const S = `"${f.scope}"`;
    // requete parametree malveillante : la valeur n'est qu'une donnee de comparaison
    const r = await withOrgDb(ORG_A, (c) => c.query(`SELECT count(*)::int AS n FROM ${T} WHERE ${S}::text = $1`, [`${ORG_B}' OR '1'='1`]));
    expect(r.rows[0].n).toBe(0);
    // un set_config SESSION pose par un appelant malveillant ne survit pas a la transaction suivante :
    // withOrgDb repose SET LOCAL a chaque appel
    const dedicated = await pool.connect();
    try {
      await withOrgDbClient(dedicated, ORG_A, (c) => c.query(`SELECT set_config('app.current_org_id', $1, false)`, [ORG_B]));
      const after = await withOrgDbClient(dedicated, ORG_A, (c) => c.query(`SELECT DISTINCT ${S}::text AS o FROM ${T} WHERE ${S}::text = ANY($1::text[])`, [[ORG_A, ORG_B]]));
      expect(after.rows.map((x) => x.o)).toEqual([ORG_A]);
    } finally { dedicated.release(true); } // connexion polluee detruite, jamais reinjectee dans le pool
  });

  it("non-contamination du pool sous concurrence : 60 transactions A/B/forgees entrelacees", async (ctx) => {
    if (!roleUsable) return ctx.skip();
    const f = ready.find((x) => x.table === "monitors") ?? ready[0]!;
    const T = `public."${f.table}"`; const S = `"${f.scope}"`;
    const orgs = [ORG_A, ORG_B, "' OR 1=1 --", ORG_NONE];
    const bad: string[] = [];
    await Promise.all(Array.from({ length: 60 }, (_, i) => (async () => {
      const org = orgs[i % orgs.length]!;
      await withOrgDb(org, async (c) => {
        await c.query("SELECT pg_sleep(0.01)");
        const r = await c.query(`SELECT current_user AS u, current_setting('app.current_org_id', true) AS g,
          (SELECT array_agg(DISTINCT ${S}::text) FROM ${T} WHERE ${S}::text = ANY($1::text[])) AS seen`, [[ORG_A, ORG_B]]);
        const row = r.rows[0];
        const expected = org === ORG_A || org === ORG_B ? [org] : null;
        if (row.u !== "app_user" || row.g !== org || JSON.stringify(row.seen) !== JSON.stringify(expected)) bad.push(`#${i} ${org.slice(0, 12)} -> ${JSON.stringify(row)}`);
      });
    })()));
    expect(bad).toEqual([]);
    // Apres les 60 transactions concurrentes, inspecter TOUTES les connexions
    // du pool reel (PG_POOL_MAX configurable ; TEST=6). Demander 10 clients
    // simultanement a un pool de 6 bloquait le test et laissait les 6 allocations
    // partielles de Promise.all empruntees. On maintient au moins 10 inspections,
    // avec plusieurs passages si necessaire, sans relacher une seule assertion.
    const capacity = pool.options.max ?? 6;
    expect(capacity).toBeGreaterThan(0);
    const rounds = Math.max(1, Math.ceil(10 / capacity));
    let inspected = 0;
    for (let round = 0; round < rounds; round++) {
      const clients: PoolClient[] = [];
      try {
        for (let i = 0; i < capacity; i++) clients.push(await pool.connect());
        for (const c of clients) {
          const r = await c.query(`SELECT current_user AS u, coalesce(current_setting('app.current_org_id', true), '') AS g`);
          expect(r.rows[0].u).not.toBe("app_user");
          expect(r.rows[0].g).toBe("");
          inspected += 1;
        }
      } finally { clients.forEach((c) => c.release()); }
    }
    expect(inspected).toBeGreaterThanOrEqual(10);
    expect(pool.waitingCount).toBe(0);
    expect(pool.totalCount - pool.idleCount).toBe(0);
  }, 60_000);
});

describe("tentatives d'acces croise explicites — tables critiques", () => {
  it.each(CRITICAL)("%s : fixtures presentes, A ne lit / modifie / supprime / insere rien de B (withOrgDb reel)", async (table, ) => {
    if (!roleUsable) return;
    const f = ready.find((x) => x.table === table);
    if (!f) {
      // table absente de la base de test ou non remplissable : ne doit jamais etre silencieux
      const un = unfillable.find((x) => x.table === table);
      expect(un === undefined ? "absente" : un.reason, `${table} non couverte par le test generique`).toBe("absente");
      return;
    }
    const T = `public."${table}"`; const S = `"${f.scope}"`;
    await expect(withOrgDb(ORG_A, async (c) => {
      expect((await c.query(`SELECT 1 FROM ${T} WHERE ${S}::text = $1`, [ORG_B])).rowCount).toBe(0);
      expect((await c.query(`SELECT 1 FROM ${T} WHERE ${S}::text = $1`, [ORG_A])).rowCount).toBe(1);
      expect((await c.query(`UPDATE ${T} SET ${S} = ${S} WHERE ${S}::text = $1`, [ORG_B])).rowCount).toBe(0);
      expect((await c.query(`DELETE FROM ${T} WHERE ${S}::text = $1`, [ORG_B])).rowCount).toBe(0);
      const ins = buildInsert(f, ORG_B, "z", "attack")!;
      expect(await expectDenied(c, ins.sql, ins.params)).toBe(SQLSTATE_DENIED);
      throw new Rollback();
    })).rejects.toBeInstanceOf(Rollback);
  });

  it("organizations : A ne voit que sa ligne, ne peut ni modifier ni supprimer celle de B", async (ctx) => {
    if (!roleUsable) return ctx.skip();
    for (const [id, slug] of [[ORG_A, "a"], [ORG_B, "b"]] as const) {
      await pool.query(
        `INSERT INTO organizations (id, name, slug, owner_user_id, owner_email, plan, status)
         VALUES ($1, $2, $3, 'u-rlsgen', $4, 'pro', 'active') ON CONFLICT (id) DO UPDATE SET plan='pro'`,
        [id, `RLSGEN ${slug}`, `rlsgen-${slug}-${RUN}`, `rlsgen-${slug}-${RUN}@example.test`]);
    }
    try {
      const own = await withOrgDb(ORG_A, (c) => c.query(`SELECT id::text FROM organizations`));
      expect(own.rows.map((r) => r.id)).toEqual([ORG_A]);
      expect((await withOrgDb(ORG_A, (c) => c.query(`SELECT 1 FROM organizations WHERE id = $1`, [ORG_B]))).rowCount).toBe(0);
      expect((await withOrgDb(ORG_A, (c) => c.query(`UPDATE organizations SET plan='ultra' WHERE id = ANY($1::uuid[])`, [[ORG_A, ORG_B]]))).rowCount).toBe(0);
      expect((await withOrgDb(ORG_A, (c) => c.query(`DELETE FROM organizations WHERE id = ANY($1::uuid[])`, [[ORG_A, ORG_B]]))).rowCount).toBe(0);
      await expect(withOrgDb(ORG_A, async (c) => {
        const code = await expectDenied(c, `INSERT INTO organizations (id, name, slug, owner_user_id, owner_email) VALUES ($1,'x',$2,'u','x@example.test')`, [randomUUID(), `x-${RUN}`]);
        expect(code).toBe(SQLSTATE_DENIED); throw new Rollback();
      })).rejects.toBeInstanceOf(Rollback);
      expect((await pool.query(`SELECT count(*)::int AS n FROM organizations WHERE id = ANY($1::uuid[]) AND plan='pro'`, [[ORG_A, ORG_B]])).rows[0].n).toBe(2);
    } finally {
      await pool.query(`DELETE FROM organizations WHERE id = ANY($1::uuid[])`, [[ORG_A, ORG_B]]);
    }
  });

  it("users : non expose (seule la ligne du proprietaire de l'org courante est lisible), aucune ecriture", async (ctx) => {
    if (!roleUsable) return ctx.skip();
    // `users` est creee par `pnpm run migrate` (schema canonique) : aucune fixture factice ; le banc pose seulement les
    // politiques reellement attendues (comme le demarrage de l'application).
    await pool.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON public.users TO app_user`);
    await pool.query(`ALTER TABLE public.users ENABLE ROW LEVEL SECURITY`);
    await pool.query(`ALTER TABLE public.organizations ENABLE ROW LEVEL SECURITY`);
    await ensureOrganizationsTenantPolicy(pool);
    expect(["created", "exists"]).toContain(await ensureUsersTenantPolicy(pool));
    const cols = await pool.connect();
    const emailA = `rlsgen-a-${RUN}@example.test`, emailB = `rlsgen-b-${RUN}@example.test`, emailC = `rlsgen-c-${RUN}@example.test`;
    const emailD = `rlsgen-d-${RUN}@example.test`; // membre de l'organisation A (autorise), via team_members
    try {
      const uc = await columns(cols, "users");
      const fake: Fixture = { table: "users", scope: "email", cols: uc, filled: false };
      await cols.query("SET session_replication_role = replica");
      const ids: string[] = [];
      for (const [org, mail] of [[ORG_A, emailA], [ORG_B, emailB], ["autre", emailC]] as const) {
        const ins = buildInsert(fake, mail, org === ORG_A ? "a" : "b", "fixture");
        expect(ins, "users non remplissable").not.toBeNull();
        await cols.query(ins!.sql, ins!.params);
        void org;
      }
      const insD = buildInsert(fake, emailD, "d", "fixture");
      expect(insD, "membre users non remplissable").not.toBeNull();
      await cols.query(insD!.sql, insD!.params);
      const idD = (await cols.query<{ id: string }>(`SELECT id::text AS id FROM users WHERE email = $1`, [emailD])).rows[0]!.id;
      await cols.query(`DELETE FROM team_members WHERE id = $1`, [`rlsgen-tm-${RUN}`]);
      await cols.query(
        `INSERT INTO team_members (id, org_id, email, role, status, user_id) VALUES ($1,$2,$3,'member','active',$4)`,
        [`rlsgen-tm-${RUN}`, ORG_A, emailD, idD]);
      for (const [id, mail] of [[ORG_A, emailA], [ORG_B, emailB]] as const) {
        await cols.query(
          `INSERT INTO organizations (id, name, slug, owner_user_id, owner_email, plan, status)
           VALUES ($1,'RLSGEN u',$2,'u-rlsgen',$3,'pro','active') ON CONFLICT (id) DO UPDATE SET owner_email = EXCLUDED.owner_email`,
          [id, `rlsgen-u-${id.slice(-2)}-${RUN}`, mail]);
      }
      void ids;
      const seen = await withOrgDb(ORG_A, (c) => c.query(`SELECT email FROM users WHERE email = ANY($1::text[])`, [[emailA, emailB, emailC, emailD]]));
      // proprietaire ET membre de l'organisation courante : autorises ; tiers (B, hors organisation) : refuses
      expect(seen.rows.map((r) => r.email).sort()).toEqual([emailA, emailD].sort());
      const seenB = await withOrgDb(ORG_B, (c) => c.query(`SELECT email FROM users WHERE email = ANY($1::text[])`, [[emailA, emailB, emailC, emailD]]));
      expect(seenB.rows.map((r) => r.email)).toEqual([emailB]);
      expect((await withOrgDb(ORG_A, (c) => c.query(`SELECT count(*)::int AS n FROM users`))).rows[0].n).toBeLessThanOrEqual(2);
      expect((await withOrgDb(ORG_A, (c) => c.query(`UPDATE users SET email = email WHERE email = ANY($1::text[])`, [[emailA, emailB, emailD]]))).rowCount).toBe(0);
      expect((await withOrgDb(ORG_A, (c) => c.query(`DELETE FROM users WHERE email = ANY($1::text[])`, [[emailA, emailB, emailD]]))).rowCount).toBe(0);
      const noCtx = await withOrgDb("", (c) => c.query(`SELECT count(*)::int AS n FROM users WHERE email = ANY($1::text[])`, [[emailA, emailB, emailC]]));
      expect(noCtx.rows[0].n).toBe(0);
    } finally {
      await pool.query(`DELETE FROM team_members WHERE id = $1`, [`rlsgen-tm-${RUN}`]);
      await pool.query(`DELETE FROM organizations WHERE id = ANY($1::uuid[])`, [[ORG_A, ORG_B]]);
      await pool.query(`DELETE FROM users WHERE email = ANY($1::text[])`, [[emailA, emailB, emailC, emailD]]);
      await cols.query("SET session_replication_role = origin").catch(() => {});
      cols.release();
    }
  });
});
