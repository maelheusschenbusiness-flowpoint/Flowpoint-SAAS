import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OWNER_EMAIL_MIGRATION_ID, RECONCILE_MIGRATIONS } from "./reconcile-migrations.js";
import { assertRenderTestMigrationsApplied } from "./render-test-startup.js";

const mockReport = vi.hoisted(() => vi.fn());
vi.mock("./reconcile-migrations.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./reconcile-migrations.js")>(),
  applyReconcileMigrations: mockReport,
}));

const ids = RECONCILE_MIGRATIONS.filter(m => m.id !== OWNER_EMAIL_MIGRATION_ID).map(m => m.id);
const dir = new URL("file:///synthetic/migrations/");
const reportOk = () => ids.map(id => ({ id, outcome: "already-applied" }));

beforeEach(() => {
  vi.stubEnv("RENDER_SERVICE_NAME", "flowpoint-test-fra");
  vi.stubEnv("RENDER_EXTERNAL_HOSTNAME", "flowpoint-test-fra.onrender.com");
  mockReport.mockReset();
});
afterEach(() => vi.unstubAllEnvs());

describe("garde de schéma avant démarrage TEST", () => {
  it("autorise les migrations obligatoires complètes avec 034 exclue", async () => {
    mockReport.mockResolvedValue(reportOk());
    const client = {
      query: vi.fn().mockResolvedValue({ rows: ids.map(id => ({ migration_id: id, checksum: "a".repeat(64) })) }),
      release: vi.fn(),
    };
    const pool = { connect: vi.fn().mockResolvedValue(client) };
    await expect(assertRenderTestMigrationsApplied(pool as never, dir)).resolves.toBeUndefined();
    expect(mockReport).toHaveBeenCalledWith(pool, { dir, mode: "report", only: ids });
    expect(ids).not.toContain(OWNER_EMAIL_MIGRATION_ID);
    expect(client.query).toHaveBeenCalledTimes(1);
    expect(client.release).toHaveBeenCalledOnce();
  });
  it("refuse une migration non appliquée", async () => {
    mockReport.mockResolvedValue([...reportOk().slice(1), { id: ids[0], outcome: "pending" }]);
    const pool = { connect: vi.fn() };
    await expect(assertRenderTestMigrationsApplied(pool as never, dir)).rejects.toThrow(/non appliquées/);
    expect(pool.connect).not.toHaveBeenCalled();
  });
  it("refuse une somme de contrôle absente et libère la connexion", async () => {
    mockReport.mockResolvedValue(reportOk());
    const client = {
      query: vi.fn().mockResolvedValue({ rows: ids.map(id => ({ migration_id: id, checksum: null })) }),
      release: vi.fn(),
    };
    const pool = { connect: vi.fn().mockResolvedValue(client) };
    await expect(assertRenderTestMigrationsApplied(pool as never, dir)).rejects.toThrow(/checksum absent/);
    expect(client.release).toHaveBeenCalledOnce();
  });
  it("n'impose pas de nouvelle migration aux autres environnements", async () => {
    vi.stubEnv("RENDER_SERVICE_NAME", "flowpoint-main-fra");
    vi.stubEnv("RENDER_EXTERNAL_HOSTNAME", "flowpoint-main-fra.onrender.com");
    const pool = { connect: vi.fn() };
    await assertRenderTestMigrationsApplied(pool as never, dir);
    expect(mockReport).not.toHaveBeenCalled();
    expect(pool.connect).not.toHaveBeenCalled();
  });
});
