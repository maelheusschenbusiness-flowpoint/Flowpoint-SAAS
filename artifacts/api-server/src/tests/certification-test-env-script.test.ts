/**
 * tools/certification-test-env.mjs : garde-fous de securite (refus sur hotes de production / cle non TEST / cle LIVE
 * dans une reponse) et deroulement nominal contre un faux service HTTP local (aucun reseau externe, aucune carte).
 */
import { describe, it, expect, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import { spawn } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "../../../../tools/certification-test-env.mjs");

function run(args: string[], env: Record<string, string> = {}): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    const p = spawn("node", [SCRIPT, ...args], { env: { ...process.env, ...env } });
    let out = "", err = "";
    p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", (d) => (err += d));
    p.on("close", (code) => resolve({ code: code ?? -1, out, err }));
  });
}

let server: Server | null = null;
afterEach(() => new Promise<void>((r) => { if (server) server.close(() => r()); else r(); server = null; }));

type Handler = (method: string, path: string, body: Record<string, unknown>) => { status: number; json?: unknown; text?: string };
function fakeService(handler: Handler): Promise<string> {
  return new Promise((resolve) => {
    server = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        let body: Record<string, unknown> = {};
        try { body = raw ? JSON.parse(raw) : {}; } catch { /* corps vide */ }
        const r = handler(req.method ?? "GET", req.url ?? "/", body);
        res.statusCode = r.status;
        res.setHeader("content-type", "application/json");
        res.end(r.text ?? JSON.stringify(r.json ?? {}));
      });
    }).listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server!.address() as AddressInfo).port}`));
  });
}

/** Faux service TEST conforme : toutes les sondes sans session passent. */
const conforme = (publishable = "pk_test_fake"): Handler => (m, p, b) => {
  if (p === "/api/billing/config") return { status: 200, json: { publishableKey: publishable } };
  if (p === "/api/health") return { status: 200, json: { status: "ok", uptime: 5 } };
  if (p === "/api/admin/test-session") return { status: 404, json: { ok: false } };
  if (p === "/api/webhooks/stripe") return { status: 400, json: { error: "Stripe signature required" } };
  if (m === "GET" && ["/api/me", "/api/audits", "/api/team", "/api/ai-credits/usage"].includes(p)) return { status: 401, json: {} };
  if (p === "/api/auth/pre-register") {
    if (b["_hp"]) return { status: 200, json: { ok: true, preRegisterToken: "hp_123" } };
    if (!b["firstName"] || !/@/.test(String(b["email"]))) return { status: 400, json: { error: "x" } };
    return { status: 200, json: { ok: true, preRegisterToken: "t".repeat(40) } };
  }
  if (p === "/api/public/payment-intent") {
    if (b["plan"] === "inexistant") return { status: 400, json: { error: "x" } };
    return { status: 200, json: { mode: "setup", immediateAmount: 0, publishableKey: publishable, quote: { trialEligible: true, trialDays: 14, amountDueTodayMinor: 0 } } };
  }
  if (p === "/api/public/billing-details") {
    const addr = b["billingAddress"] as Record<string, string> | undefined;
    if (!addr) return { status: 200, json: { ok: true, saved: false } };
    if (b["taxId"] === "12345") return { status: 400, json: { code: "INVALID_BILLING_DETAILS", fields: ["taxId"] } };
    return { status: 200, json: { ok: true, saved: true, taxId: "pending" } };
  }
  return { status: 404, json: {} };
};

describe("tools/certification-test-env.mjs : refus de securite (code 2)", () => {
  for (const base of ["https://flowpoint-main-fra.onrender.com", "https://app.flowpoint.pro", "https://api.flowpoint.pro", "https://www.flowpoint.pro", "https://flowpoint.pro"]) {
    it(`refuse l'hote de production ${base} sans aucune requete`, async () => {
      const r = await run(["--base", base]);
      expect(r.code).toBe(2);
      expect(r.err).toContain("PRODUCTION");
    });
  }
  it("refuse sans --base, en HTTP hors localhost, et un nom de run hors prefixe cert-", async () => {
    expect((await run([])).code).toBe(2);
    expect((await run(["--base", "http://exemple-test.example"])).code).toBe(2);
    expect((await run(["--base", "https://flowpoint-test-fra.onrender.com", "--run", "prod-1"])).code).toBe(2);
  });
  it("refuse quand la cle publique visible n'est pas pk_test_ (pk_live_, absente, autre prefixe)", async () => {
    for (const key of ["pk_live_abcdef", "", "pk_xyz_abc"]) {
      const base = await fakeService(conforme(key));
      const r = await run(["--base", base]);
      expect(r.code, key).toBe(2);
      expect(r.err).toContain(key.startsWith("pk_live_") ? "LIVE" : "pk_test_"); // pk_live_ : arrete des la lecture de la reponse
      await new Promise<void>((res) => server!.close(() => res())); server = null;
    }
  });
  it("s'arrete des qu'une reponse laisse apparaitre une cle LIVE", async () => {
    const base = await fakeService((m, p, b) => (p === "/api/health" ? { status: 200, text: JSON.stringify({ status: "ok", leak: "sk_live_0123456789" }) } : conforme()(m, p, b)));
    const r = await run(["--base", base]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("LIVE");
  });
});

describe("tools/certification-test-env.mjs : deroulement nominal (faux service TEST local)", () => {
  it("toutes les sondes sans session passent (code 0) ", async () => {
    const base = await fakeService(conforme());
    const r = await run(["--base", base, "--run", "cert-test-unit"]);
    expect(r.err).toBe("");
    expect(r.code, r.out).toBe(0);
    expect(r.out).toMatch(/contrôles verts/);
    expect(r.out).not.toContain("ÉCHEC");
  });
  it("un service non conforme (/admin/test-session ouverte) fait echouer la sonde S1 (code 1)", async () => {
    const base = await fakeService((m, p, b) => (p === "/api/admin/test-session" ? { status: 200, json: { ok: true } } : conforme()(m, p, b)));
    const r = await run(["--base", base]);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/ÉCHEC\s+S1/);
  });
  it("--with-sessions exige les jetons dans l'environnement (jamais en argument)", async () => {
    const base = await fakeService(conforme());
    const r = await run(["--base", base, "--with-sessions"], { CERT_TOKEN_A: "", CERT_TOKEN_B: "" });
    expect(r.code).toBe(2);
    expect(r.err).toContain("CERT_TOKEN_A");
  });
});
