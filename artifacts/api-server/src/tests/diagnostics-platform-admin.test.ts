import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { pool } from "@workspace/db";
import { requirePlatformDiagnostics } from "../middlewares/requirePlatformDiagnostics.js";

vi.mock("../services/stripe-factory.js", () => ({ getStripeKey: vi.fn() }));
vi.mock("../workers/cron-scheduler.js", () => ({ getCronStatus: vi.fn() }));
vi.mock("../services/store.js", () => ({ store: {} }));
vi.mock("../lib/openai-client.js", () => ({ resolveOpenAIConnection: vi.fn() }));

import diagnosticsRouter from "../routes/diagnostics.js";

const ADMIN = "a".repeat(48);
const SCOPED = "s".repeat(48);
const paths = ["/diagnostics", "/diagnostics/workers", "/diagnostics/integrations", "/diagnostics/billing", "/diagnostics/database"];

const actual = express();
// Simulate an already authenticated customer reaching the protected router.
actual.use("/api", diagnosticsRouter);
actual.get("/api/unrelated", (_req, res) => res.status(200).json({ ok: true }));

beforeEach(() => {
  vi.stubEnv("ADMIN_KEY", ADMIN);
  vi.stubEnv("SELLER_ADMIN_KEY", SCOPED);
  vi.stubEnv("GROWTH_ADMIN_KEY", SCOPED);
  vi.stubEnv("ATTRIBUTION_EXPORT_KEY", SCOPED);
  vi.mocked(pool.query).mockClear();
});
afterEach(() => vi.unstubAllEnvs());

describe("platform diagnostics authorization", () => {
  it.each(paths)("%s rejects a customer before database access", async (path) => {
    expect((await request(actual).get("/api" + path)).status).toBe(403);
    expect((await request(actual).get("/api" + path).set("x-admin-key", SCOPED)).status).toBe(403);
    expect(vi.mocked(pool.query)).not.toHaveBeenCalled();
  });

  it.each(["x-seller-admin-key", "x-growth-admin-key", "x-attribution-export-key"])(
    "does not accept a scoped key in %s",
    async (header) => {
      expect((await request(actual).get("/api/diagnostics").set(header, SCOPED)).status).toBe(403);
      expect(vi.mocked(pool.query)).not.toHaveBeenCalled();
    },
  );

  it.each(["", "short"])("fails closed with absent or weak platform key", async (configured) => {
    vi.stubEnv("ADMIN_KEY", configured);
    expect((await request(actual).get("/api/diagnostics").set("x-admin-key", ADMIN)).status).toBe(503);
    expect(vi.mocked(pool.query)).not.toHaveBeenCalled();
  });

  it("does not gate unrelated customer routes", async () => {
    expect((await request(actual).get("/api/unrelated")).status).toBe(200);
  });

  it("allows the exact platform key to reach the next handler", async () => {
    const app = express();
    app.use("/diagnostics", requirePlatformDiagnostics);
    app.get("/diagnostics", (_req, res) => res.status(204).end());
    expect((await request(app).get("/diagnostics").set("x-admin-key", ADMIN)).status).toBe(204);
  });
});
