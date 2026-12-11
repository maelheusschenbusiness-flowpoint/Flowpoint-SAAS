/**
 * DISABLE_BACKGROUND_JOBS : jobs actives (comportement historique) et desactives.
 * L'interrupteur ne coupe que les minuteurs lances par le processus ; il ne touche
 * ni aux routes HTTP, ni a Stripe, ni aux health checks (voir lib/background-jobs.ts).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";

const calls = {
  monitor: vi.fn(), agency: vi.fn(), gbp: vi.fn(), conversion: vi.fn(), aiUsage: vi.fn(),
};
const warn = vi.fn();

vi.mock("../lib/logger.js", () => ({
  logger: { warn: (...a: unknown[]) => warn(...a), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../services/monitor-cron.js", () => ({ startMonitorCron: () => calls.monitor() }));
vi.mock("../services/agency-report-scheduler.js", () => ({ startAgencyReportScheduler: () => calls.agency() }));
vi.mock("../services/gbp-posting-service.js", () => ({ startGBPPostScheduler: () => calls.gbp() }));
vi.mock("../lib/conversion-outbox.js", () => ({ startConversionOutboxWorker: () => calls.conversion() }));
vi.mock("../services/ai-engine.js", () => ({ startAiUsageOutboxWorker: () => calls.aiUsage() }));

import {
  backgroundJobsDisabled,
  BACKGROUND_JOBS_FLAG,
  BACKGROUND_JOB_NAMES,
} from "../lib/background-jobs.js";
import { startBackgroundJobs } from "../services/background-jobs.js";

const pool = { connect: vi.fn() };
const flush = () => new Promise((r) => setImmediate(r));

describe("backgroundJobsDisabled", () => {
  it("n'est actif que pour 1 / true / yes / on (insensible a la casse et aux espaces)", () => {
    for (const v of ["1", "true", "TRUE", " yes ", "On"]) {
      expect(backgroundJobsDisabled({ [BACKGROUND_JOBS_FLAG]: v }), v).toBe(true);
    }
    for (const v of [undefined, "", "0", "false", "no", "off", "2", "disabled"]) {
      expect(backgroundJobsDisabled({ [BACKGROUND_JOBS_FLAG]: v }), String(v)).toBe(false);
    }
    expect(backgroundJobsDisabled({})).toBe(false);
  });
});

describe("startBackgroundJobs", () => {
  let intervalSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    Object.values(calls).forEach((f) => f.mockClear());
    warn.mockClear();
    intervalSpy = vi.spyOn(globalThis, "setInterval").mockImplementation((() => 0) as never);
  });
  afterEach(() => {
    intervalSpy.mockRestore();
    delete process.env[BACKGROUND_JOBS_FLAG];
  });

  it("jobs ACTIVES (flag absent) : les 5 demarreurs et la purge horaire sont lances", async () => {
    expect(startBackgroundJobs(pool)).toBe(true);
    await flush();
    for (const [name, fn] of Object.entries(calls)) expect(fn, name).toHaveBeenCalledTimes(1);
    expect(intervalSpy).toHaveBeenCalledTimes(1);
    expect(intervalSpy.mock.calls[0]?.[1]).toBe(60 * 60 * 1000);
    expect(warn).not.toHaveBeenCalled();
  });

  it("jobs ACTIVES avec DISABLE_BACKGROUND_JOBS=0 : comportement inchange", async () => {
    process.env[BACKGROUND_JOBS_FLAG] = "0";
    expect(startBackgroundJobs(pool)).toBe(true);
    await flush();
    for (const [name, fn] of Object.entries(calls)) expect(fn, name).toHaveBeenCalledTimes(1);
  });

  it("jobs DESACTIVES (DISABLE_BACKGROUND_JOBS=1) : aucun demarreur, aucun minuteur, avertissement explicite", async () => {
    process.env[BACKGROUND_JOBS_FLAG] = "1";
    expect(startBackgroundJobs(pool)).toBe(false);
    await flush();
    for (const [name, fn] of Object.entries(calls)) expect(fn, name).not.toHaveBeenCalled();
    expect(intervalSpy).not.toHaveBeenCalled();
    expect(pool.connect).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls[0])).toContain("DISABLE_BACKGROUND_JOBS");
    expect((warn.mock.calls[0]![0] as { disabled: readonly string[] }).disabled).toEqual(BACKGROUND_JOB_NAMES);
  });
});

describe("audit statique : perimetre de l'interrupteur", () => {
  const read = (f: string) => fs.readFileSync(path.join(__dirname, "..", f), "utf8");
  const index = read("index.ts");
  const jobs = read("services/background-jobs.ts");

  it("index.ts ne lance plus directement aucun demarreur de tache (tout passe par startBackgroundJobs)", () => {
    expect(index).not.toMatch(
      /startMonitorCron|startAgencyReportScheduler|startGBPPostScheduler|startConversionOutboxWorker|startAiUsageOutboxWorker|signup-cleanup/,
    );
    expect(index).toMatch(/app\.listen\([\s\S]*startBackgroundJobs\(pool\)/);
  });

  it("l'ecoute HTTP n'est pas conditionnee par l'interrupteur (routes, Stripe, health checks actifs)", () => {
    expect(index).not.toMatch(/backgroundJobsDisabled|DISABLE_BACKGROUND_JOBS/);
    // Seuls lib/background-jobs.ts et services/background-jobs.ts lisent l'interrupteur :
    // aucune route, middleware ou handler Stripe/health ne depend de lui.
    const walk = (d: string): string[] =>
      fs.readdirSync(d, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? walk(path.join(d, e.name))
          : /\.ts$/.test(e.name) && !/\.test\.ts$/.test(e.name) ? [path.join(d, e.name)] : []);
    const readers = walk(path.join(__dirname, ".."))
      .filter((f) => /backgroundJobsDisabled|DISABLE_BACKGROUND_JOBS/.test(fs.readFileSync(f, "utf8")))
      .map((f) => path.relative(path.join(__dirname, ".."), f).split(path.sep).join("/"))
      .sort();
    expect(readers).toEqual(["lib/background-jobs.ts", "services/background-jobs.ts"]);
  });

  it("chaque tache demarree est declaree dans BACKGROUND_JOB_NAMES", () => {
    const started = (jobs.match(/start[A-Z][A-Za-z]+\(/g) ?? []).filter((s) => s !== "startBackgroundJobs(");
    expect(new Set(started).size).toBe(5);
    expect(jobs).toContain("setInterval");
    const names = BACKGROUND_JOB_NAMES.join("|");
    for (const k of ["monitor-cron", "agency-report-scheduler", "gbp-posting", "conversion-outbox", "ai-usage-outbox", "signup-cleanup"]) {
      expect(names).toContain(k);
    }
    expect(BACKGROUND_JOB_NAMES.length).toBe(10);
  });
});
