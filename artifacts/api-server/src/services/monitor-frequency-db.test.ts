/**
 * Frequence reelle des moniteurs : un moniteur a 1 min doit etre controle a
 * CHAQUE tick de 60 s, pas un tick sur deux. Base reelle.
 */
import { vi, describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";

vi.mock("@workspace/db", async (importOriginal) => importOriginal<typeof import("@workspace/db")>());
vi.mock("../lib/logger.js", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn(), fatal: vi.fn() },
}));
const probe = vi.hoisted(() => ({ fn: vi.fn(), dnsError: null as Error | null }));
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

import { pool } from "@workspace/db";
import { checkAllMonitorsDue } from "../routes/monitors.js";

beforeAll(() => {
  vi.stubGlobal("fetch", async () => {
    const r = await probe.fn();
    if (!r.reached) throw new Error(r.error ?? "unreachable");
    return new Response(null, { status: r.statusCode });
  });
});
afterAll(() => { vi.unstubAllGlobals(); });

const ORG = "freq-org";
async function clean() {
  await pool.query(`DELETE FROM monitor_checks WHERE org_id=$1`, [ORG]);
  await pool.query(`DELETE FROM monitor_incidents WHERE org_id=$1`, [ORG]);
  await pool.query(`DELETE FROM monitors WHERE org_id=$1`, [ORG]);
}
beforeAll(clean);
afterAll(clean);
beforeEach(async () => {
  await clean();
  probe.fn.mockReset();
  // une sonde reelle dure : le bug venait de last_check = fin de sonde
  probe.fn.mockImplementation(async () => {
    await new Promise((r) => setTimeout(r, 400));
    return { blocked: false, reached: true, statusCode: 200, error: null };
  });
});

async function addMonitor(id: string, freq: string, ageMs: number) {
  await pool.query(
    `INSERT INTO monitors (id, org_id, name, url, status, frequency, last_check, enabled)
     VALUES ($1,$2,$1,'https://example.test/','up',$3,$4,TRUE)`,
    [id, ORG, freq, new Date(Date.now() - ageMs).toISOString()],
  );
}
/**
 * Simule le tick SUIVANT du cron : il demarre 60 s apres le DEBUT du tick courant
 * (setInterval), pas 60 s apres la fin des sondes. On decale donc last_check de
 * 60 s moins le temps deja ecoule depuis le debut du tick.
 */
const advance = (id: string, tickStart: number, intervalMs = 60_000) =>
  pool.query(
    `UPDATE monitors SET last_check = (last_check::timestamptz - ($2::int * INTERVAL '1 millisecond'))::text WHERE id=$1`,
    [id, Math.max(0, intervalMs - (Date.now() - tickStart))],
  );
const checks = async (id: string) =>
  (await pool.query(`SELECT COUNT(*)::int n FROM monitor_checks WHERE monitor_id=$1`, [id])).rows[0].n as number;

describe("frequence des moniteurs", () => {
  it("1 min : controle a chaque tick de 60 s (pas un tick sur deux)", async () => {
    await addMonitor("fq-1", "1min", 3_600_000);
    let done = 0;
    for (let tick = 0; tick < 4; tick++) {
      const t = Date.now();
      const r = await checkAllMonitorsDue();
      done += r.checked;
      await advance("fq-1", t);
    }
    expect(done).toBe(4);
    expect(await checks("fq-1")).toBe(4);
  });

  it("5 min : controle toutes les ~5 min (5 ticks), jamais avant", async () => {
    await addMonitor("fq-5", "5min", 3_600_000);
    const per: number[] = [];
    for (let tick = 0; tick < 11; tick++) {
      const t = Date.now();
      per.push((await checkAllMonitorsDue()).checked);
      await advance("fq-5", t);
    }
    // tick 0 (echu), puis un controle tous les 5 ticks : ticks 5 et 10
    expect(per.map((c, i) => (c ? i : -1)).filter((i) => i >= 0)).toEqual([0, 5, 10]);
  });

  it("pas de controle anticipe : 1 min, dernier controle il y a 30 s", async () => {
    await addMonitor("fq-early", "1min", 30_000);
    expect((await checkAllMonitorsDue()).checked).toBe(0);
  });
});
