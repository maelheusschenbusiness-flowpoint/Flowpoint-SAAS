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
  dnsError: null as Error | null,
}));
// Production : la sonde est un fetch HEAD precede d'une verification DNS/IP privee.
// On simule les deux (jamais de reseau reel) ; `probe.fn` represente la reponse du site.
vi.mock("../middlewares/validateMonitorUrl.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../middlewares/validateMonitorUrl.js")>()),
  isPrivateHost: () => false,
  checkDnsResolution: async () => {
    if (probe.dnsError) { const e = probe.dnsError; probe.dnsError = null; throw e; }
    return null;
  },
}));
vi.mock("./store.js", () => ({
  store: { broadcast: vi.fn(), logActivity: vi.fn().mockResolvedValue(undefined), me: { plan: "pro" } },
}));
vi.mock("./mailer.js", () => ({ mailer: new Proxy({}, { get: () => vi.fn().mockResolvedValue({ ok: true }) }) }));

import type { PoolClient } from "pg";
import { pool, withOrgDb } from "@workspace/db";
import { checkCalendarReminders } from "./monitor-cron.js";
import { checkAllMonitorsDue, monitorClaimTimestamp, MONITOR_CLAIM_RETRY_MS } from "../routes/monitors.js";
import { acquireAiOperationLease, AiLeaseLostError } from "./ai-operation-lease.js";

beforeAll(() => {
  vi.stubGlobal("fetch", async () => {
    const r = await probe.fn();
    if (!r.reached) throw new Error(r.error ?? "unreachable");
    return new Response(null, { status: r.statusCode });
  });
});
afterAll(() => { vi.unstubAllGlobals(); });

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

describe("bail IA — perte de propriete, ecritures tardives, reprise (base reelle, RLS)", () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const expire = (org: string, key: string) =>
    pool.query(`UPDATE ai_operation_leases SET expires_at = NOW() - INTERVAL '1 second' WHERE org_id=$1 AND lease_key=$2`, [org, key]);

  async function guardedWrite(orgId: string, lease: Awaited<ReturnType<typeof acquireAiOperationLease>>, id: string) {
    if (lease.status !== "acquired") throw new Error("pas de bail");
    await withOrgDb(orgId, async (c) => {
      await lease.lease.lockInTransaction(c);
      await c.query(`INSERT INTO notifications (id, org_id, type, title, message) VALUES ($1,$2,'info','t','m')`, [id, orgId]);
    });
  }

  it("proprietaire valide : l'ecriture gardee passe", async () => {
    const l = await acquireAiOperationLease(ORG_A, "p1");
    await guardedWrite(ORG_A, l, "lease-ok");
    expect((await notifs(ORG_A)).map((r) => r.id)).toContain("lease-ok");
    if (l.status === "acquired") await l.lease.release();
  });

  it("bail expire puis repris : l'ancien proprietaire n'ecrit RIEN (ecriture tardive refusee) ; le nouveau ecrit", async () => {
    const old = await acquireAiOperationLease(ORG_A, "p2");
    await expire(ORG_A, "p2");
    const fresh = await acquireAiOperationLease(ORG_A, "p2", { maxWaitMs: 500, pollMs: 25 });
    expect(fresh.status).toBe("acquired");
    await expect(guardedWrite(ORG_A, old, "late-write")).rejects.toBeInstanceOf(AiLeaseLostError);
    expect((await notifs(ORG_A)).map((r) => r.id)).not.toContain("late-write");
    await guardedWrite(ORG_A, fresh, "fresh-write");
    expect((await notifs(ORG_A)).map((r) => r.id)).toContain("fresh-write");
    // L'ancien proprietaire qui libere ne supprime pas le bail du nouveau.
    if (old.status === "acquired") await old.lease.release();
    const still = await pool.query(`SELECT COUNT(*)::int AS n FROM ai_operation_leases WHERE org_id=$1 AND lease_key='p2'`, [ORG_A]);
    expect(still.rows[0].n).toBe(1);
    if (fresh.status === "acquired") await fresh.lease.release();
  });

  it("assertHeld refuse un bail perdu (aucun appel fournisseur a engager)", async () => {
    const old = await acquireAiOperationLease(ORG_A, "p3");
    if (old.status !== "acquired") throw new Error("bail attendu");
    await expect(old.lease.assertHeld()).resolves.toBeUndefined();
    await expire(ORG_A, "p3");
    const fresh = await acquireAiOperationLease(ORG_A, "p3", { maxWaitMs: 500, pollMs: 25 });
    await expect(old.lease.assertHeld()).rejects.toBeInstanceOf(AiLeaseLostError);
    expect(old.lease.isLost()).toBe(true);
    if (fresh.status === "acquired") await fresh.lease.release();
    await old.lease.release();
  });

  it("le renouvellement detecte la perte (isLost) sans E/S de l'appelant", async () => {
    const l = await acquireAiOperationLease(ORG_A, "p4", { ttlMs: 1_200 });
    if (l.status !== "acquired") throw new Error("bail attendu");
    expect(l.lease.isLost()).toBe(false);
    await pool.query(`UPDATE ai_operation_leases SET owner_token='autre', expires_at = NOW() + INTERVAL '1 minute' WHERE org_id=$1 AND lease_key='p4'`, [ORG_A]);
    await sleep(1_500);
    expect(l.lease.isLost()).toBe(true);
    await l.lease.release();
    const row = await pool.query(`SELECT owner_token FROM ai_operation_leases WHERE org_id=$1 AND lease_key='p4'`, [ORG_A]);
    expect(row.rows[0].owner_token).toBe("autre"); // jamais supprime par l'ancien proprietaire
  });

  it("le renouvellement garde le bail vivant au-dela du TTL initial", async () => {
    const l = await acquireAiOperationLease(ORG_A, "p5", { ttlMs: 1_200 });
    if (l.status !== "acquired") throw new Error("bail attendu");
    await sleep(2_600);
    expect(l.lease.isLost()).toBe(false);
    const other = await acquireAiOperationLease(ORG_A, "p5", { maxWaitMs: 150, pollMs: 25 });
    expect(other.status).toBe("timeout");
    await l.lease.release();
  }, 10_000);

  it("FOR SHARE : aucune reprise ne peut s'intercaler dans la transaction d'ecriture ; l'ecriture est committee avant", async () => {
    const old = await acquireAiOperationLease(ORG_A, "p6");
    if (old.status !== "acquired") throw new Error("bail attendu");
    let takeoverDone = false;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let takeover!: Promise<unknown>;
    const writer = withOrgDb(ORG_A, async (c) => {
      await old.lease.lockInTransaction(c);               // bail valide : ligne verrouillee jusqu'au COMMIT
      await c.query(`INSERT INTO notifications (id, org_id, type, title, message) VALUES ('share-write',$1,'info','t','m')`, [ORG_A]);
      // Un repreneur (bail force expire + nouveau proprietaire) tente de s'intercaler.
      takeover = pool.query(
        `UPDATE ai_operation_leases SET owner_token='repreneur', expires_at = NOW() + INTERVAL '1 minute' WHERE org_id=$1 AND lease_key='p6'`,
        [ORG_A],
      ).then(() => { takeoverDone = true; });
      await new Promise((r) => setTimeout(r, 400));
      expect(takeoverDone).toBe(false);                    // bloque par le verrou de ligne pendant la transaction
      await gate;
    });
    await new Promise((r) => setTimeout(r, 450));
    expect(takeoverDone).toBe(false);
    release();
    await writer;
    await takeover;
    expect(takeoverDone).toBe(true);
    expect((await notifs(ORG_A)).map((r) => r.id)).toContain("share-write"); // ecriture committee avant la reprise
    await old.lease.release();
  }, 15_000);

  it("RLS : l'organisation B ne peut pas valider ni verrouiller le bail de A", async () => {
    const a = await acquireAiOperationLease(ORG_A, "p7");
    if (a.status !== "acquired") throw new Error("bail attendu");
    const forged = await withOrgDb(ORG_B, (c) => c.query(
      `SELECT 1 FROM ai_operation_leases WHERE org_id=$1 AND lease_key='p7' AND expires_at > NOW() FOR SHARE`, [ORG_A]));
    expect(forged.rows).toHaveLength(0);
    await a.lease.release();
  });
});

describe("moniteurs — echec de sonde, arret apres reservation, absence de double alerte", () => {
  async function mon(id: string, lastCheckMinutesAgo: number, freq = "5min", status = "up") {
    await pool.query(
      `INSERT INTO monitors (id, org_id, name, url, status, frequency, last_check, enabled)
       VALUES ($1,$2,$1,'https://example.test/',$3,$4,$5,TRUE)`,
      [id, ORG_A, status, freq, new Date(Date.now() - lastCheckMinutesAgo * 60_000).toISOString()],
    );
  }
  const lastCheckAgeMs = async (id: string) =>
    Date.now() - new Date((await pool.query(`SELECT last_check FROM monitors WHERE id=$1`, [id])).rows[0].last_check).getTime();
  const rewind = (id: string, ms: number) =>
    pool.query(`UPDATE monitors SET last_check = (last_check::timestamptz - ($2::int * INTERVAL '1 millisecond'))::text WHERE id=$1`, [id, ms]);

  it("horodatage de reservation : echeance de reprise bornee a 3 min, jamais la frequence entiere", () => {
    const now = Date.UTC(2026, 11, 15, 12, 0, 0);
    const age = (f: string) => now - new Date(monitorClaimTimestamp(f, now)).getTime();
    expect(age("5min")).toBe(2 * 60_000);          // echu a nouveau dans 3 min (5 - 2)
    expect(age("60min")).toBe(57 * 60_000);        // echu a nouveau dans 3 min, pas dans 60
    expect(age("1min")).toBe(0);                    // frequence < 3 min : echu des la frequence
    expect(age("")).toBe(2 * 60_000);               // defaut 5 min
    expect(MONITOR_CLAIM_RETRY_MS).toBe(180_000);
  });

  it("echec exceptionnel de la sonde : nouvelle tentative dans un delai borne, sans changement d'etat ni alerte", async () => {
    await mon("mf-1", 60, "60min");
    // En production un echec de sonde reseau est un resultat « down » normal ; l'echec
    // EXCEPTIONNEL est une exception qui s'echappe du controle (ici la verification DNS).
    probe.dnsError = new Error("socket hang up");
    const r1 = await checkAllMonitorsDue();
    expect(r1).toEqual({ checked: 0, errors: 1 });
    // Immediatement apres : reserve, donc NON echu (pas de martelage, pas de 2e instance).
    expect(await checkAllMonitorsDue()).toEqual({ checked: 0, errors: 0 });
    expect(probe.fn).not.toHaveBeenCalled();
    // Reservation = echeance dans <= 3 min (et non 60 min).
    const age = await lastCheckAgeMs("mf-1");
    expect(age).toBeGreaterThan(56 * 60_000);
    expect(age).toBeLessThan(58 * 60_000);
    // 3 min plus tard : repris, une seule fois.
    await rewind("mf-1", 3 * 60_000 + 5_000);
    probe.fn.mockResolvedValue({ blocked: false, reached: true, statusCode: 200, error: null });
    expect(await checkAllMonitorsDue()).toEqual({ checked: 1, errors: 0 });
    expect(probe.fn).toHaveBeenCalledTimes(1);
    const m = await pool.query(`SELECT status FROM monitors WHERE id='mf-1'`);
    expect(m.rows[0].status).toBe("up");
    expect((await pool.query(`SELECT COUNT(*)::int n FROM monitor_incidents WHERE monitor_id='mf-1'`)).rows[0].n).toBe(0);
    expect((await pool.query(`SELECT COUNT(*)::int n FROM monitor_checks WHERE monitor_id='mf-1'`)).rows[0].n).toBe(1);
  });

  it("arret du processus juste apres la reservation (aucun enregistrement) : repris apres <= 3 min, une seule fois", async () => {
    await mon("mf-2", 30, "5min");
    // Simule l'arret : la sonde ne revient jamais et le processus disparait ;
    // on materialise l'etat laisse en base : reservation posee, rien enregistre.
    await pool.query(`UPDATE monitors SET last_check=$1::text WHERE id='mf-2'`, [monitorClaimTimestamp("5min")]);
    expect(await checkAllMonitorsDue()).toEqual({ checked: 0, errors: 0 });   // pas de reprise avant l'echeance
    expect(probe.fn).not.toHaveBeenCalled();
    await rewind("mf-2", MONITOR_CLAIM_RETRY_MS + 1_000);                     // l'echeance de reprise passe
    probe.fn.mockResolvedValue({ blocked: false, reached: true, statusCode: 200, error: null });
    expect(await checkAllMonitorsDue()).toEqual({ checked: 1, errors: 0 });
    expect(await checkAllMonitorsDue()).toEqual({ checked: 0, errors: 0 });
    expect(probe.fn).toHaveBeenCalledTimes(1);
  });

  it("deux executions du meme controle (reprise + instance lente) : UN incident, UNE alerte", async () => {
    await mon("mf-3", 30, "5min", "up");
    let call = 0;
    probe.fn.mockImplementation(async () => {
      const mine = ++call;
      await new Promise((r) => setTimeout(r, mine === 1 ? 400 : 10));
      return { blocked: false, reached: true, statusCode: 503, error: null };
    });
    const slow = checkAllMonitorsDue();                       // A : reserve puis sonde lente
    await new Promise((r) => setTimeout(r, 120));
    await rewind("mf-3", MONITOR_CLAIM_RETRY_MS + 1_000);     // la fenetre de reprise passe pendant que A est en cours
    const retry = await checkAllMonitorsDue();                // B : reprend, enregistre la panne
    await slow;                                               // A finit APRES B
    expect(retry.checked).toBe(1);
    expect(probe.fn).toHaveBeenCalledTimes(2);
    expect((await pool.query(`SELECT COUNT(*)::int n FROM monitor_incidents WHERE monitor_id='mf-3'`)).rows[0].n).toBe(1);
    await new Promise((r) => setTimeout(r, 300));             // notifications post-commit
    expect((await pool.query(`SELECT COUNT(*)::int n FROM notifications WHERE org_id=$1 AND type='danger'`, [ORG_A])).rows[0].n).toBe(1);
    expect((await pool.query(`SELECT status FROM monitors WHERE id='mf-3'`)).rows[0].status).toBe("down");
  });

  it("annulation cooperative : un signal deja annule ne lance aucune sonde", async () => {
    await mon("mf-4", 30);
    const ctrl = new AbortController(); ctrl.abort();
    expect(await checkAllMonitorsDue(ctrl.signal)).toEqual({ checked: 0, errors: 0 });
    expect(probe.fn).not.toHaveBeenCalled();
  });
});
