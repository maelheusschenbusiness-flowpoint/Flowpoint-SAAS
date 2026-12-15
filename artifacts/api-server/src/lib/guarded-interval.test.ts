import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
vi.mock("./logger.js", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
import { startGuardedJob } from "./guarded-interval.js";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("startGuardedJob", () => {
  it("premier declenchement decale, puis cadence fixe", async () => {
    const run = vi.fn().mockResolvedValue(undefined);
    const job = startGuardedJob({ name: "t", intervalMs: 60_000, initialDelayMs: 20_000, run });
    await vi.advanceTimersByTimeAsync(19_999);
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000 * 3);
    expect(run).toHaveBeenCalledTimes(4);
    job.stop();
  });

  it("n'execute jamais deux fois la meme tache en parallele (declenchement ignore)", async () => {
    let running = 0; let maxRunning = 0;
    const run = vi.fn(async () => {
      running++; maxRunning = Math.max(maxRunning, running);
      await new Promise((r) => setTimeout(r, 150_000)); // plus long que 2 intervalles
      running--;
    });
    const job = startGuardedJob({ name: "slow", intervalMs: 60_000, initialDelayMs: 0, run });
    await vi.advanceTimersByTimeAsync(400_000);
    expect(maxRunning).toBe(1);
    expect(job.stats().skippedOverlaps).toBeGreaterThan(0);
    job.stop();
  });

  it("une exception ne stoppe pas la tache", async () => {
    const run = vi.fn().mockRejectedValueOnce(new Error("boom")).mockResolvedValue(undefined);
    const job = startGuardedJob({ name: "err", intervalMs: 1_000, initialDelayMs: 0, run });
    await vi.advanceTimersByTimeAsync(3_500);
    expect(run.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(job.stats().failures).toBe(1);
    job.stop();
  });

  it("AUCUN chevauchement au-dela de maxRunMs : annulation cooperative, reprise seulement apres la fin", async () => {
    let running = 0; let maxRunning = 0; let signalSeen: AbortSignal | null = null; let firstSignal: AbortSignal | null = null;
    let finishCurrent: (() => void) | null = null;
    const run = vi.fn((signal: AbortSignal) => {
      signalSeen = signal; firstSignal ??= signal;
      running++; maxRunning = Math.max(maxRunning, running);
      return new Promise<void>((resolve) => {
        finishCurrent = () => { running--; resolve(); };
        // Corps cooperatif : s'arrete des que l'annulation est demandee.
        signal.addEventListener("abort", () => finishCurrent?.());
      });
    });
    const job = startGuardedJob({ name: "hang", intervalMs: 60_000, initialDelayMs: 0, run, maxRunMs: 15 * 60_000 });
    await vi.advanceTimersByTimeAsync(14 * 60_000);
    expect(run).toHaveBeenCalledTimes(1);
    expect(signalSeen!.aborted).toBe(false);
    // A 15 min : annulation demandee ; le corps s'arrete ; la tache reprend ensuite.
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(firstSignal!.aborted).toBe(true);
    expect(job.stats().aborted).toBe(1);
    expect(run.mock.calls.length).toBeGreaterThanOrEqual(2); // reprise APRES la fin de la 1re
    expect(maxRunning).toBe(1);
    job.stop();
  });

  it("un corps qui ignore l'annulation bloque la tache (jamais de 2e execution en parallele), pendant 40 min", async () => {
    let running = 0; let maxRunning = 0;
    const run = vi.fn(() => { running++; maxRunning = Math.max(maxRunning, running); return new Promise<void>(() => { /* ne rend jamais */ }); });
    const job = startGuardedJob({ name: "stuck", intervalMs: 60_000, initialDelayMs: 0, run, maxRunMs: 15 * 60_000 });
    await vi.advanceTimersByTimeAsync(40 * 60_000);
    expect(run).toHaveBeenCalledTimes(1);
    expect(maxRunning).toBe(1);
    expect(job.stats()).toMatchObject({ running: true, aborted: 1 });
    expect(job.stats().skippedOverlaps).toBeGreaterThan(30);
    job.stop();
  });

  it("stop() arrete tout declenchement", async () => {
    const run = vi.fn().mockResolvedValue(undefined);
    const job = startGuardedJob({ name: "stop", intervalMs: 1_000, initialDelayMs: 0, run });
    await vi.advanceTimersByTimeAsync(1_500);
    job.stop();
    const n = run.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(run).toHaveBeenCalledTimes(n);
  });
});
