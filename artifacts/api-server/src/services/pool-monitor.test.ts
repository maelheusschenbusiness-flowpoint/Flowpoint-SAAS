import { describe, it, expect, vi, beforeEach } from "vitest";
import { EventEmitter } from "node:events";

const warn = vi.hoisted(() => vi.fn());
vi.mock("../lib/logger.js", () => ({ logger: { warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
const dbMocks = vi.hoisted(() => ({ stats: vi.fn(), peaks: vi.fn() }));
vi.mock("@workspace/db", () => ({ getPoolStats: dbMocks.stats, drainPoolPeaks: dbMocks.peaks }));

import { evaluatePoolStats, runPoolMonitorOnce, stopPoolMonitor, DEFAULT_POOL_THRESHOLDS } from "./pool-monitor.js";
import { instrumentPool, classifyConnectionError } from "../../../../lib/db/src/pool-metrics.js";

const baseStats = {
  max: 6, totalCount: 2, idleCount: 2, waitingCount: 0, activeCount: 0, acquireTotal: 100,
  connectionErrorsTotal: 0, errorsByCode: {}, waitMsAvg: 1, waitMsP95: 3, waitMsMax: 9,
  waitSamples: 100, peakWaitingCount: 0, peakActiveCount: 1,
};

describe("evaluatePoolStats", () => {
  it("aucune alerte en regime normal", () => {
    expect(evaluatePoolStats(baseStats, { peakWaitingCount: 0, peakActiveCount: 2 }, 0)).toEqual([]);
  });
  it("saturation, file d'attente, acquisition lente et erreurs de connexion", () => {
    const alerts = evaluatePoolStats(
      { ...baseStats, waitMsP95: 400, connectionErrorsTotal: 3, errorsByCode: { EMAXCONNSESSION: 3 } },
      { peakWaitingCount: 2, peakActiveCount: 6 }, 0,
    ).map((a) => a.kind).sort();
    expect(alerts).toEqual(["connection_errors", "saturation", "slow_acquire", "waiting"]);
  });
  it("seuils par defaut documentes", () => {
    expect(DEFAULT_POOL_THRESHOLDS).toEqual({ saturationRatio: 0.8, waitP95Ms: 250, waitingCount: 1 });
  });
});

describe("runPoolMonitorOnce — volume de logs limite et sans donnee sensible", () => {
  beforeEach(() => { warn.mockClear(); stopPoolMonitor(); });
  it("un seul avertissement par type dans la fenetre de silence, aucun en regime normal", () => {
    dbMocks.stats.mockReturnValue({ ...baseStats, connectionErrorsTotal: 0 });
    dbMocks.peaks.mockReturnValue({ peakWaitingCount: 0, peakActiveCount: 1 });
    runPoolMonitorOnce(1_000);
    expect(warn).not.toHaveBeenCalled();

    dbMocks.stats.mockReturnValue({ ...baseStats });
    dbMocks.peaks.mockReturnValue({ peakWaitingCount: 3, peakActiveCount: 6 });
    for (let i = 0; i < 10; i++) runPoolMonitorOnce(2_000 + i * 60_000 / 10);
    expect(warn).toHaveBeenCalledTimes(2); // saturation + waiting, une fois chacun
    runPoolMonitorOnce(2_000 + 6 * 60_000);
    expect(warn).toHaveBeenCalledTimes(4); // fenetre de silence ecoulee
  });
  it("ne journalise que des compteurs et des codes (aucun message d'erreur brut)", () => {
    dbMocks.stats.mockReturnValue({ ...baseStats, connectionErrorsTotal: 2, errorsByCode: { EMAXCONNSESSION: 2 } });
    dbMocks.peaks.mockReturnValue({ peakWaitingCount: 0, peakActiveCount: 1 });
    runPoolMonitorOnce(10_000_000);
    const payload = JSON.stringify(warn.mock.calls);
    expect(payload).toContain("EMAXCONNSESSION");
    expect(payload).not.toMatch(/postgres(ql)?:\/\/|password|SELECT |INSERT /i);
  });
});

describe("instrumentPool", () => {
  function fakePool() {
    const ee = new EventEmitter() as EventEmitter & Record<string, unknown>;
    ee["totalCount"] = 0; ee["idleCount"] = 0; ee["waitingCount"] = 0;
    ee["connect"] = vi.fn(async () => ({ release: vi.fn() }));
    return ee;
  }
  it("mesure l'attente des acquisitions (promesse ET callback) et compte les erreurs par code", async () => {
    const p = fakePool();
    const m = instrumentPool(p as never, 6);
    await (p["connect"] as () => Promise<unknown>)();
    (p["connect"] as (cb: (...a: unknown[]) => void) => void)(() => undefined);
    p.emit("error", Object.assign(new Error("(EMAXCONNSESSION) max clients reached in session mode"), { code: "XX000" }));
    const s = m.getStats();
    expect(s.acquireTotal).toBe(1 + 0 + 0); // la forme callback ne rappelle pas son cb dans ce faux pool
    expect(s.connectionErrorsTotal).toBe(1);
    expect(s.errorsByCode).toEqual({ EMAXCONNSESSION: 1 });
    expect(s.max).toBe(6);
  });
  it("erreur d'acquisition (promesse rejetee) comptee et propagee", async () => {
    const p = fakePool();
    p["connect"] = vi.fn(async () => { throw new Error("timeout exceeded when trying to connect"); });
    const m = instrumentPool(p as never, 6);
    await expect((p["connect"] as () => Promise<unknown>)()).rejects.toThrow();
    expect(m.getStats().errorsByCode).toEqual({ ACQUIRE_TIMEOUT: 1 });
  });
  it("classifyConnectionError ne renvoie jamais de texte libre", () => {
    expect(classifyConnectionError(new Error("password authentication failed for user x"))).toBe("OTHER");
    expect(classifyConnectionError(Object.assign(new Error("x"), { code: "ECONNRESET" }))).toBe("ECONNRESET");
    expect(classifyConnectionError(new Error("terminating connection due to administrator command"))).toBe("CONNECTION_TERMINATED");
  });
});
