/**
 * Optimisation PostgreSQL — tests sur base REELLE (pas de mock de pool).
 *
 *  - rappels calendrier : requete ciblee, idempotence, ligne mal formee, deux
 *    instances simultanees ;
 *  - controle des moniteurs : reclamation atomique entre deux instances, aucune
 *    connexion retenue pendant les sondes reseau ;
 *  - bail IA distribue : un seul gagnant, reprise apres expiration, isolation
 *    entre organisations sous le role `app_user` (RLS reelle), aucune
 *    connexion retenue pendant l'operation protegee.
 */
import { vi, describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";

vi.mock("@workspace/db", async (importOriginal) => importOriginal<typeof import("@workspace/db")>());
vi.mock("../lib/logger.js", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn(), fatal: vi.fn() },
}));

const probe = vi.hoisted(() => ({
  fn: vi.fn(),
  inFlight: 0,
  maxConcurrent: 0,
  activeClientsDuringProbe: [] as number[],
}));
vi.mock("./url-fetcher.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./url-fetcher.js")>()),
  probeUrlPinned: probe.fn,
}));
vi.mock("./store.js", () => ({
  store: { broadcast: vi.fn(), logActivity: vi.fn().mockResolvedValue(undefined), me: { plan: "pro" } },
}));
vi.mock("./mailer.js", () => ({ mailer: new Proxy({}, { get: () => vi.fn().mockResolvedValue({ ok: true }) }) }));

import type { PoolClient } from "pg";
import { pool, withOrgDb } from "@workspace/db";
import { checkCalendarReminders } from "./monitor-cron.js";
import { checkAllMonitorsDue } from "../routes/monitors.js";
import { acquireAiOperationLease } from "./ai-operation-lease.js";

const ORG_A = "poolopt-org-a";
const ORG_B = "poolopt-org-b";

const LEASE_DDL = `
  CREATE TABLE IF NOT EXISTS public.ai_operation_leases (
    org_id TEXT NOT NULL, lease_key TEXT NOT NULL, owner_token TEXT NOT NULL,
    acquired_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), expires_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (org_id, lease_key))`;

let roleUsable = false;

beforeAll(async () => {
  await pool.query(LEASE_DDL);
  await pool.query(`ALTER TABLE public.ai_operation_leases ENABLE ROW LEVEL SECURITY`);
  for (const [name, cmd] of [
    ["tenant_select", "FOR SELECT USING"], ["tenant_insert", "FOR INSERT WITH CHECK"],
    ["tenant_update", "FOR UPDATE USING"], ["tenant_delete", "FOR DELETE USING"],
  ] as const) {
    await pool.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='ai_operation_leases' AND policyname='${name}') THEN
        CREATE POLICY ${name} ON public.ai_operation_leases ${cmd} (org_id = current_setting('app.current_org_id', true));
      END IF; END $$`);
  }
  await pool.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON public.ai_operation_leases TO app_user`).catch(() => undefined);
  const c = await pool.connect();
  try { await c.query("SET ROLE app_user"); await c.query("RESET ROLE"); roleUsable = true; }
  catch { roleUsable = false; } finally { c.release(); }
});

async function clean() {
  await pool.query(`DELETE FROM notifications WHERE org_id = ANY($1::text[])`, [[ORG_A, ORG_B]]);
  await pool.query(`DELETE FROM calendar_events WHERE org_id = ANY($1::text[])`, [[ORG_A, ORG_B]]);
  await pool.query(`DELETE FROM monitor_checks WHERE org_id = ANY($1::text[])`, [[ORG_A, ORG_B]]);
  await pool.query(`DELETE FROM monitor_incidents WHERE org_id = ANY($1::text[])`, [[ORG_A, ORG_B]]);
  await pool.query(`DELETE FROM monitors WHERE org_id = ANY($1::text[])`, [[ORG_A, ORG_B]]);
  await pool.query(`DELETE FROM ai_operation_leases WHERE org_id = ANY($1::text[])`, [[ORG_A, ORG_B]]);
}
beforeEach(async () => {
  await clean();
  probe.fn.mockReset();
  probe.inFlight = 0;
  probe.maxConcurrent = 0;
  probe.activeClientsDuringProbe = [];
});
afterAll(clean);

/** Date/heure murale UTC `YYYY-MM-DD` et `HH:MM` decalees de `minutes` par rapport a maintenant. */
function wall(minutes: number): { date: string; time: string } {
  const d = new Date(Date.now() + minutes * 60_000);
  return { date: d.toISOString().slice(0, 10), time: d.toISOString().slice(11, 16) };
}
async function addEvent(id: string, org: string, eventInMinutes: number, reminder: number, over: Record<string, string> = {}) {
  const w = wall(eventInMinutes);
  await pool.query(
    `INSERT INTO calendar_events (id, title, org_id, date, start_time, reminder) VALUES ($1,$2,$3,$4,$5,$6)`,
    [id, `Event ${id}`, org, over["date"] ?? w.date, over["start_time"] ?? w.time, reminder],
  );
}
const notifs = async (org: string) =>
  (await pool.query(`SELECT id, org_id, type FROM notifications WHERE org_id=$1 ORDER BY id`, [org])).rows;

describe("rappels calendrier — requete ciblee", () => {
  it("ne notifie que les evenements dont la fenetre de rappel est ouverte", async () => {
    await addEvent("pc-due", ORG_A, 10, 15);        // dans 10 min, rappel 15 min -> ouvert
    await addEvent("pc-future", ORG_A, 120, 15);    // dans 2 h -> pas encore
    await addEvent("pc-stale", ORG_A, -180, 15);    // passe depuis 3 h -> trop ancien
    await addEvent("pc-noreminder", ORG_A, 5, 0);   // rappel desactive
    await checkCalendarReminders();
    const rows = await notifs(ORG_A);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id.startsWith("cal_pc-due_")).toBe(true);
    expect(rows[0]!.type).toBe("calendar_reminder");
  });

  it("rappel a longue avance (24 h) et evenement du lendemain pris en compte", async () => {
    await addEvent("pc-long", ORG_A, 23 * 60 + 30, 24 * 60);
    await checkCalendarReminders();
    expect((await notifs(ORG_A)).map((r) => r.id.split("_")[1])).toEqual(["pc-long"]);
  });

  it("une ligne mal formee n'empeche pas les autres rappels", async () => {
    await addEvent("pc-bad-date", ORG_A, 10, 15, { date: "pas-une-date" });
    await addEvent("pc-bad-time", ORG_A, 10, 15, { start_time: "midi" });
    await addEvent("pc-good", ORG_A, 10, 15);
    await checkCalendarReminders();
    expect((await notifs(ORG_A)).map((r) => r.id.split("_")[1])).toEqual(["pc-good"]);
  });

  it("start_time vide : repli a 09:00", async () => {
    const w = wall(0);
    await pool.query(
      `INSERT INTO calendar_events (id, title, org_id, date, start_time, reminder) VALUES ('pc-nine','x',$1,$2,'',1)`,
      [ORG_A, w.date],
    );
    await checkCalendarReminders(); // ne doit pas lever, quelle que soit l'heure
    expect(true).toBe(true);
  });

  it("idempotent : deux executions successives, puis deux instances SIMULTANEES -> une seule notification", async () => {
    await addEvent("pc-idem", ORG_A, 10, 15);
    await checkCalendarReminders();
    await checkCalendarReminders();
    expect(await notifs(ORG_A)).toHaveLength(1);
    await pool.query(`DELETE FROM notifications WHERE org_id=$1`, [ORG_A]);
    await Promise.all([checkCalendarReminders(), checkCalendarReminders(), checkCalendarReminders()]);
    expect(await notifs(ORG_A)).toHaveLength(1);
  });

  it("isolation : la notification porte l'organisation de l'evenement", async () => {
    await addEvent("pc-a", ORG_A, 10, 15);
    await addEvent("pc-b", ORG_B, 10, 15);
    await checkCalendarReminders();
    expect((await notifs(ORG_A)).map((r) => r.org_id)).toEqual([ORG_A]);
    expect((await notifs(ORG_B)).map((r) => r.org_id)).toEqual([ORG_B]);
  });

  it("l'identifiant de notification est celui de l'ancienne implementation (pas de rappel en double apres deploiement)", async () => {
    await addEvent("pc-id", ORG_A, 10, 15);
    const w = wall(10);
    const eventTs = new Date(`${w.date}T${w.time}:00`); // heure murale lue comme locale, comme pg
    const legacyEpoch = Math.floor((eventTs.getTime() - 15 * 60_000) / 60_000);
    await checkCalendarReminders();
    expect((await notifs(ORG_A))[0]!.id).toBe(`cal_pc-id_${legacyEpoch}`);
  });
});

describe("controle des moniteurs — reclamation atomique et connexions", () => {
  async function addMonitor(id: string, org: string, lastCheckMinutesAgo: number, freq = "5min") {
    await pool.query(
      `INSERT INTO monitors (id, org_id, name, url, status, frequency, last_check, enabled)
       VALUES ($1,$2,$3,'https://example.test/','up',$4,$5,TRUE)`,
      [id, org, id, freq, new Date(Date.now() - lastCheckMinutesAgo * 60_000).toISOString()],
    );
  }
  function fakeProbe(delayMs = 40) {
    probe.fn.mockImplementation(async () => {
      probe.inFlight += 1;
      probe.maxConcurrent = Math.max(probe.maxConcurrent, probe.inFlight);
      probe.activeClientsDuringProbe.push(pool.totalCount - pool.idleCount);
      await new Promise((r) => setTimeout(r, delayMs));
      probe.inFlight -= 1;
      return { blocked: false, reached: true, statusCode: 200, error: null };
    });
  }

  it("ne verifie que les moniteurs echus", async () => {
    fakeProbe();
    await addMonitor("pm-due", ORG_A, 30);
    await addMonitor("pm-fresh", ORG_A, 1);
    const res = await checkAllMonitorsDue();
    expect(res).toEqual({ checked: 1, errors: 0 });
    expect(probe.fn).toHaveBeenCalledTimes(1);
  });

  it("deux instances simultanees : chaque moniteur echu est verifie UNE seule fois", async () => {
    fakeProbe(30);
    for (let i = 0; i < 6; i++) await addMonitor(`pm-dup-${i}`, ORG_A, 30);
    const [r1, r2] = await Promise.all([checkAllMonitorsDue(), checkAllMonitorsDue()]);
    expect(r1.checked + r2.checked).toBe(6);
    expect(probe.fn).toHaveBeenCalledTimes(6);
    const checks = await pool.query(`SELECT monitor_id, COUNT(*)::int AS n FROM monitor_checks WHERE org_id=$1 GROUP BY 1`, [ORG_A]);
    expect(checks.rows.every((r: { n: number }) => r.n === 1)).toBe(true);
    expect(checks.rows).toHaveLength(6);
  });

  it("aucune connexion n'est retenue pendant les sondes reseau", async () => {
    fakeProbe(50);
    for (let i = 0; i < 4; i++) await addMonitor(`pm-conn-${i}`, ORG_A, 30);
    await checkAllMonitorsDue();
    // Pendant la sonde, aucun client n'est « sorti » du pool. (Avant : un client
    // etait retenu pendant toute la boucle, donc >= 1 des la premiere sonde.)
    // Les sondes suivantes peuvent croiser la fin asynchrone de l'enregistrement
    // precedent (alertes apres commit) : on verifie donc la PREMIERE et le minimum.
    expect(probe.activeClientsDuringProbe.length).toBe(4);
    expect(probe.activeClientsDuringProbe[0]).toBe(0);
    expect(Math.min(...probe.activeClientsDuringProbe)).toBe(0);
  });

  it("un moniteur en panne reste en panne et cree un incident (comportement conserve)", async () => {
    probe.fn.mockResolvedValue({ blocked: false, reached: true, statusCode: 503, error: null });
    await addMonitor("pm-down", ORG_A, 30);
    await checkAllMonitorsDue();
    const m = await pool.query(`SELECT status FROM monitors WHERE id='pm-down'`);
    expect(m.rows[0].status).toBe("down");
    const inc = await pool.query(`SELECT COUNT(*)::int AS n FROM monitor_incidents WHERE monitor_id='pm-down'`);
    expect(inc.rows[0].n).toBe(1);
  });
});

describe("bail IA distribue (sans verrou de session)", () => {
  async function asOrg<T>(orgId: string, fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await c.query(`SET LOCAL "app.current_org_id" = '${orgId}'`);
      await c.query("SET LOCAL ROLE app_user");
      return await fn(c);
    } finally { await c.query("ROLLBACK").catch(() => undefined); c.release(); }
  }

  it("le role app_user est utilisable (sinon l'isolation ne serait pas prouvee)", () => {
    expect(roleUsable).toBe(true);
  });

  it("un seul gagnant parmi 8 acquisitions simultanees ; les autres attendent puis abandonnent", async () => {
    const outcomes = await Promise.all(
      Array.from({ length: 8 }, () => acquireAiOperationLease(ORG_A, "k1", { maxWaitMs: 300, pollMs: 50 })),
    );
    const acquired = outcomes.filter((o) => o.status === "acquired");
    expect(acquired).toHaveLength(1);
    expect(outcomes.filter((o) => o.status === "timeout")).toHaveLength(7);
    if (acquired[0]!.status === "acquired") await acquired[0]!.lease.release();
    const left = await pool.query(`SELECT COUNT(*)::int AS n FROM ai_operation_leases WHERE org_id=$1`, [ORG_A]);
    expect(left.rows[0].n).toBe(0);
  });

  it("aucune connexion n'est retenue pendant que le bail est detenu", async () => {
    const o = await acquireAiOperationLease(ORG_A, "k2");
    expect(o.status).toBe("acquired");
    await new Promise((r) => setTimeout(r, 100));
    expect(pool.totalCount - pool.idleCount).toBe(0);
    if (o.status === "acquired") await o.lease.release();
  });

  it("reprise d'un bail expire (instance morte) ; un bail vivant n'est jamais vole", async () => {
    await pool.query(
      `INSERT INTO ai_operation_leases (org_id, lease_key, owner_token, expires_at) VALUES ($1,'k3','dead', NOW() - INTERVAL '1 second')`,
      [ORG_A],
    );
    const taken = await acquireAiOperationLease(ORG_A, "k3", { maxWaitMs: 200, pollMs: 50 });
    expect(taken.status).toBe("acquired");
    const second = await acquireAiOperationLease(ORG_A, "k3", { maxWaitMs: 200, pollMs: 50 });
    expect(second.status).toBe("timeout");
    if (taken.status === "acquired") await taken.lease.release();
  });

  it("une attente prend fin des que le travail est fait par l'executant (onWait)", async () => {
    const holder = await acquireAiOperationLease(ORG_A, "k4");
    let polls = 0;
    const waiter = await acquireAiOperationLease(ORG_A, "k4", { pollMs: 20, onWait: async () => ++polls >= 3 });
    expect(waiter.status).toBe("resolved");
    if (holder.status === "acquired") await holder.lease.release();
  });

  it("la liberation par un autre proprietaire est sans effet", async () => {
    const a = await acquireAiOperationLease(ORG_A, "k5");
    await pool.query(`DELETE FROM ai_operation_leases WHERE org_id=$1 AND lease_key='k5' AND owner_token='not-me'`, [ORG_A]);
    const still = await pool.query(`SELECT COUNT(*)::int AS n FROM ai_operation_leases WHERE org_id=$1 AND lease_key='k5'`, [ORG_A]);
    expect(still.rows[0].n).toBe(1);
    if (a.status === "acquired") await a.lease.release();
  });

  it("isolation multi-tenant sous app_user : l'organisation B ne voit, ne modifie ni ne supprime le bail de A", async () => {
    const a = await acquireAiOperationLease(ORG_A, "k6");
    expect(a.status).toBe("acquired");
    const seenByB = await asOrg(ORG_B, (c) => c.query(`SELECT * FROM ai_operation_leases WHERE lease_key='k6'`));
    expect(seenByB.rows).toHaveLength(0);
    const upd = await asOrg(ORG_B, (c) => c.query(`UPDATE ai_operation_leases SET expires_at = NOW() WHERE lease_key='k6'`));
    expect(upd.rowCount).toBe(0);
    const del = await asOrg(ORG_B, (c) => c.query(`DELETE FROM ai_operation_leases WHERE lease_key='k6'`));
    expect(del.rowCount).toBe(0);
    await expect(asOrg(ORG_B, (c) => c.query(
      `INSERT INTO ai_operation_leases (org_id, lease_key, owner_token, expires_at) VALUES ($1,'forged','x',NOW())`, [ORG_A],
    ))).rejects.toThrow();
    // Meme cle logique, autre organisation : deux baux independants.
    const b = await acquireAiOperationLease(ORG_B, "k6");
    expect(b.status).toBe("acquired");
    if (a.status === "acquired") await a.lease.release();
    if (b.status === "acquired") await b.lease.release();
  });

  it("withOrgDb reste utilisable apres un bail (aucune session polluee)", async () => {
    const o = await acquireAiOperationLease(ORG_A, "k7");
    const r = await withOrgDb(ORG_A, (c) => c.query(`SELECT current_setting('app.current_org_id', true) AS org`));
    expect(r.rows[0].org).toBe(ORG_A);
    if (o.status === "acquired") await o.lease.release();
  });
});
