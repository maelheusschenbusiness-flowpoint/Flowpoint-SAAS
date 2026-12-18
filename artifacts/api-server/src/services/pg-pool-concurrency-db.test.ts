/**
 * Charge concurrente sur un pool RESTREINT (max 4), base reelle :
 * les six taches de fond partent ensemble (pire cas) pendant que des requetes
 * web concurrentes s'executent. Verifie : aucune requete web en echec, aucune
 * fuite de connexion, plafond du pool respecte, deux instances simultanees
 * sans double traitement.
 */
import { vi, describe, it, expect, beforeAll, afterAll } from "vitest";

vi.hoisted(() => { process.env["PG_POOL_MAX"] = "4"; });
vi.mock("@workspace/db", async (importOriginal) => importOriginal<typeof import("@workspace/db")>());
vi.mock("../lib/logger.js", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn(), fatal: vi.fn() },
}));
vi.mock("./url-fetcher.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./url-fetcher.js")>()),
  probeUrlPinned: vi.fn(async () => {
    await new Promise((r) => setTimeout(r, 60));
    return { blocked: false, reached: true, statusCode: 200, error: null };
  }),
}));
vi.mock("./store.js", () => ({
  store: { broadcast: vi.fn(), logActivity: vi.fn().mockResolvedValue(undefined), me: { plan: "pro" } },
}));
vi.mock("./mailer.js", () => ({ mailer: new Proxy({}, { get: () => vi.fn().mockResolvedValue({ ok: true }) }) }));

import { pool, withOrgDb, getPoolStats, TAILLE_POOL_RETENUE } from "@workspace/db";
import {
  checkCalendarReminders, checkTrialEndingReminders, retryLifecycleEmails,
} from "./monitor-cron.js";
import { checkAllMonitorsDue } from "../routes/monitors.js";
import { runScheduledAuditsTick } from "./audit-schedule-cron.js";
import { runWorkflowSchedulerTick } from "./workflow-schedule-cron.js";

const ORG = "poolload-org";
const ORGS = Array.from({ length: 8 }, (_, i) => `poolload-org-${i}`);

async function clean() {
  const all = [ORG, ...ORGS];
  await pool.query(`DELETE FROM notifications WHERE org_id = ANY($1::text[])`, [all]);
  await pool.query(`DELETE FROM calendar_events WHERE org_id = ANY($1::text[])`, [all]);
  await pool.query(`DELETE FROM monitor_checks WHERE org_id = ANY($1::text[])`, [all]);
  await pool.query(`DELETE FROM monitor_incidents WHERE org_id = ANY($1::text[])`, [all]);
  await pool.query(`DELETE FROM monitors WHERE org_id = ANY($1::text[])`, [all]);
}
beforeAll(async () => {
  await clean();
  const d = new Date(Date.now() + 10 * 60_000);
  for (let i = 0; i < 40; i++) {
    await pool.query(
      `INSERT INTO calendar_events (id,title,org_id,date,start_time,reminder) VALUES ($1,'e',$2,$3,$4,15)`,
      [`pl-ev-${i}`, ORGS[i % ORGS.length], d.toISOString().slice(0, 10), d.toISOString().slice(11, 16)],
    );
  }
  for (let i = 0; i < 12; i++) {
    await pool.query(
      `INSERT INTO monitors (id,org_id,name,url,status,frequency,last_check,enabled)
       VALUES ($1,$2,$1,'https://example.test/','up','5min',$3,TRUE)`,
      [`pl-mon-${i}`, ORGS[i % ORGS.length], new Date(Date.now() - 3_600_000).toISOString()],
    );
  }
});
afterAll(clean);

describe("pool restreint + taches de fond simultanees + requetes web", () => {
  it("le pool de test est bien plafonne a 4", () => {
    expect(TAILLE_POOL_RETENUE).toBe(4);
  });

  it("aucune requete web en echec, aucune fuite, plafond respecte", async () => {
    let peakTotal = 0;
    const sampler = setInterval(() => { peakTotal = Math.max(peakTotal, pool.totalCount); }, 2);

    const web = Array.from({ length: 60 }, (_, i) => (async () => {
      const t0 = Date.now();
      await withOrgDb(ORGS[i % ORGS.length]!, (c) => c.query(`SELECT pg_sleep(0.02), current_setting('app.current_org_id', true) AS org`));
      return Date.now() - t0;
    })());

    const crons = Promise.all([
      checkAllMonitorsDue(), checkCalendarReminders(), runScheduledAuditsTick(),
      runWorkflowSchedulerTick(), checkTrialEndingReminders(), retryLifecycleEmails(),
    ]);

    const [latencies] = await Promise.all([Promise.all(web), crons]);
    clearInterval(sampler);

    expect(latencies).toHaveLength(60);
    expect(Math.max(...latencies)).toBeLessThan(4_000);         // sous connectionTimeoutMillis (5 s)
    expect(peakTotal).toBeLessThanOrEqual(4);                   // jamais au-dela du plafond
    // Rien ne reste « sorti » du pool une fois tout termine.
    await new Promise((r) => setTimeout(r, 50));
    expect(pool.totalCount - pool.idleCount).toBe(0);
    expect(pool.waitingCount).toBe(0);
    const stats = getPoolStats();
    expect(stats.max).toBe(4);
    expect(stats.connectionErrorsTotal).toBe(0);
    expect(stats.acquireTotal).toBeGreaterThan(60);
    expect(stats.waitMsMax).toBeLessThan(4_000);
  }, 30_000);

  it("deux instances executant les taches ensemble ne traitent rien en double", async () => {
    await pool.query(`DELETE FROM notifications WHERE org_id = ANY($1::text[])`, [ORGS]);
    await pool.query(`DELETE FROM monitor_checks WHERE org_id = ANY($1::text[])`, [ORGS]);
    await pool.query(`UPDATE monitors SET last_check=$1 WHERE id LIKE 'pl-mon-%'`, [new Date(Date.now() - 3_600_000).toISOString()]);

    await Promise.all([
      checkAllMonitorsDue(), checkAllMonitorsDue(),
      checkCalendarReminders(), checkCalendarReminders(),
    ]);

    const checks = await pool.query(
      `SELECT monitor_id, COUNT(*)::int AS n FROM monitor_checks WHERE org_id = ANY($1::text[]) GROUP BY 1`, [ORGS]);
    expect(checks.rows).toHaveLength(12);
    expect(checks.rows.every((r: { n: number }) => r.n === 1)).toBe(true);
    const notifs = await pool.query(`SELECT COUNT(*)::int AS n, COUNT(DISTINCT id)::int AS d FROM notifications WHERE org_id = ANY($1::text[])`, [ORGS]);
    expect(notifs.rows[0].n).toBe(40);
    expect(notifs.rows[0].d).toBe(40);
  }, 30_000);
});
