/**
 * Sonde ancienne terminee tardivement : elle ne doit ni ecraser l'etat plus
 * recent d'un moniteur, ni creer/fermer d'incident, ni declencher d'alerte.
 * Base reelle (pas de mock de pool).
 */
import { vi, describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";

vi.mock("@workspace/db", async (importOriginal) => importOriginal<typeof import("@workspace/db")>());
vi.mock("../lib/logger.js", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn(), fatal: vi.fn() },
}));
vi.mock("./store.js", () => ({
  store: { broadcast: vi.fn(), logActivity: vi.fn().mockResolvedValue(undefined), me: { plan: "pro" } },
}));
const mailSpy = vi.hoisted(() => vi.fn().mockResolvedValue({ ok: true }));
vi.mock("./mailer.js", () => ({ mailer: new Proxy({}, { get: () => mailSpy }) }));

import { pool } from "@workspace/db";
import { saveCheckResult } from "../routes/monitors.js";

const ORG = "stale-probe-org";
const ID = "sp-1";
const up = { ok: true, statusCode: 200, latencyMs: 50, error: null };
const down = { ok: false, statusCode: 503, latencyMs: 900, error: "boom" };

async function clean() {
  await pool.query(`DELETE FROM monitor_checks WHERE org_id=$1`, [ORG]);
  await pool.query(`DELETE FROM monitor_incidents WHERE org_id=$1`, [ORG]);
  await pool.query(`DELETE FROM monitors WHERE org_id=$1`, [ORG]);
}
beforeAll(clean);
afterAll(async () => { await clean(); });
beforeEach(async () => {
  await clean();
  mailSpy.mockClear();
  await pool.query(
    `INSERT INTO monitors (id, org_id, name, url, status, frequency, last_check, enabled)
     VALUES ($1,$2,'sp','https://example.test/','up','5min',$3,TRUE)`,
    [ID, ORG, new Date().toISOString()],
  );
});

const state = async () => (await pool.query(`SELECT status, latency FROM monitors WHERE id=$1`, [ID])).rows[0];
const incidents = async () => (await pool.query(`SELECT COUNT(*)::int n, COUNT(resolved_at)::int r FROM monitor_incidents WHERE monitor_id=$1`, [ID])).rows[0];

describe("saveCheckResult — sonde perimee", () => {
  it("une sonde 'up' demarree AVANT une sonde 'down' deja enregistree n'ecrase pas l'etat", async () => {
    const t0 = Date.now() - 10_000;
    await saveCheckResult(ID, ORG, "up", down, t0 + 5_000);            // recente : down
    expect((await state()).status).toBe("down");
    const r = await saveCheckResult(ID, ORG, "up", up, t0);           // ancienne, finie en retard
    expect(r.stale).toBe(true);
    expect(r.newStatus).toBe("down");
    expect(await state()).toEqual({ status: "down", latency: 900 });
    expect(await incidents()).toEqual({ n: 1, r: 0 });                // incident non resolu a tort
    const n = (await pool.query(`SELECT COUNT(*)::int n FROM monitor_checks WHERE monitor_id=$1`, [ID])).rows[0].n;
    expect(n).toBe(2);                                                // historique conserve
  });

  it("une sonde 'down' perimee ne rouvre pas d'incident apres retablissement", async () => {
    const t0 = Date.now() - 10_000;
    await saveCheckResult(ID, ORG, "up", up, t0 + 5_000);
    const r = await saveCheckResult(ID, ORG, "up", down, t0);
    expect(r.stale).toBe(true);
    expect((await state()).status).toBe("up");
    expect(await incidents()).toEqual({ n: 0, r: 0 });
  });

  it("une sonde plus recente reste appliquee normalement (transition + un seul incident)", async () => {
    const r1 = await saveCheckResult(ID, ORG, "up", down, Date.now() - 2_000);
    const r2 = await saveCheckResult(ID, ORG, "up", down, Date.now() - 1_000);
    expect(r1.stale).toBe(false);
    expect(r2.stale).toBe(false);
    expect(await incidents()).toEqual({ n: 1, r: 0 });
  });
});
