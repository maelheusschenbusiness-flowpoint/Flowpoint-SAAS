/**
 * Webhooks entrants Slack / GitHub signes (anomalie A2) : signature valide / invalide / rejouee / expiree,
 * secret absent (echec ferme), modes report / enforce / off, et route reelle avec corps brut.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

const deliveries = vi.hoisted(() => ({ seen: new Set<string>(), failing: false }));
vi.mock("@workspace/db", () => ({
  db: {},
  connectorsTable: {},
  pool: {
    query: vi.fn(async (sql: string, values: unknown[] = []) => {
      if (deliveries.failing) throw new Error("db down");
      if (/INSERT INTO inbound_webhook_deliveries/i.test(sql)) {
        const id = String(values[0]);
        if (deliveries.seen.has(id)) return { rowCount: 0, rows: [] };
        deliveries.seen.add(id);
        return { rowCount: 1, rows: [] };
      }
      return { rowCount: 0, rows: [] };
    }),
  },
}));
vi.mock("../lib/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
const broadcast = vi.hoisted(() => vi.fn());
vi.mock("../services/store.js", () => ({
  store: { broadcast, logActivity: vi.fn(async () => undefined) },
}));
vi.mock("../middlewares/requireAdmin.js", () => ({ requireAdmin: (_q: unknown, _r: unknown, n: () => void) => n() }));

import {
  guardInboundWebhook, resolveSignatureMode, signGithub, signSlack, verifyInboundSignature,
  SLACK_TOLERANCE_SECONDS,
} from "./inbound-webhook-signature.js";

const SLACK_SECRET = "slack-signing-secret-de-test-0123456789";
const GH_SECRET = "github-webhook-secret-de-test-0123456789";
const NOW = 1_800_000_000_000;
const body = Buffer.from(JSON.stringify({ type: "event_callback", event: { type: "message", text: "salut", user: "U1" } }));

function slackHeaders(ts: number, secret = SLACK_SECRET, b = body) {
  return { "x-slack-request-timestamp": String(ts), "x-slack-signature": signSlack(secret, ts, b) };
}
const nowSec = Math.floor(NOW / 1000);

beforeEach(() => { deliveries.seen.clear(); deliveries.failing = false; broadcast.mockClear(); });

describe("modes", () => {
  it("report par defaut, valeurs inconnues => report, surcharge par fournisseur", () => {
    expect(resolveSignatureMode("slack", {})).toBe("report");
    expect(resolveSignatureMode("slack", { WEBHOOK_SIGNATURE_MODE: "n'importe quoi" })).toBe("report");
    expect(resolveSignatureMode("slack", { WEBHOOK_SIGNATURE_MODE: "ENFORCE" })).toBe("enforce");
    expect(resolveSignatureMode("github", { WEBHOOK_SIGNATURE_MODE: "enforce", GITHUB_WEBHOOK_SIGNATURE_MODE: "off" })).toBe("off");
    expect(resolveSignatureMode("slack", { WEBHOOK_SIGNATURE_MODE: "enforce", GITHUB_WEBHOOK_SIGNATURE_MODE: "off" })).toBe("enforce");
  });
});

describe("Slack : verification pure", () => {
  const env = { SLACK_SIGNING_SECRET: SLACK_SECRET };
  it("signature valide", () => {
    expect(verifyInboundSignature({ provider: "slack", rawBody: body, headers: slackHeaders(nowSec), env, nowMs: NOW }).ok).toBe(true);
  });
  it("signature invalide (mauvais secret, corps altere)", () => {
    expect(verifyInboundSignature({ provider: "slack", rawBody: body, headers: slackHeaders(nowSec, "autre-secret-xxxxxxxxxxxx"), env, nowMs: NOW }).failure).toBe("signature_invalid");
    expect(verifyInboundSignature({ provider: "slack", rawBody: Buffer.from("{}"), headers: slackHeaders(nowSec), env, nowMs: NOW }).failure).toBe("signature_invalid");
  });
  it("horodatage expire ou futur", () => {
    const old = nowSec - SLACK_TOLERANCE_SECONDS - 1;
    expect(verifyInboundSignature({ provider: "slack", rawBody: body, headers: slackHeaders(old), env, nowMs: NOW }).failure).toBe("timestamp_expired");
    expect(verifyInboundSignature({ provider: "slack", rawBody: body, headers: slackHeaders(nowSec + 3600), env, nowMs: NOW }).failure).toBe("timestamp_expired");
  });
  it("en-tetes absents et secret absent", () => {
    expect(verifyInboundSignature({ provider: "slack", rawBody: body, headers: {}, env, nowMs: NOW }).failure).toBe("timestamp_missing");
    expect(verifyInboundSignature({ provider: "slack", rawBody: body, headers: { "x-slack-request-timestamp": String(nowSec) }, env, nowMs: NOW }).failure).toBe("signature_missing");
    expect(verifyInboundSignature({ provider: "slack", rawBody: body, headers: slackHeaders(nowSec), env: {}, nowMs: NOW }).failure).toBe("secret_missing");
  });
});

describe("GitHub : verification pure", () => {
  const env = { GITHUB_WEBHOOK_SECRET: GH_SECRET };
  const headers = (b = body) => ({ "x-hub-signature-256": signGithub(GH_SECRET, b), "x-github-delivery": "d-1" });
  it("valide / invalide / sans livraison", () => {
    expect(verifyInboundSignature({ provider: "github", rawBody: body, headers: headers(), env }).ok).toBe(true);
    expect(verifyInboundSignature({ provider: "github", rawBody: Buffer.from("{}"), headers: headers(), env }).failure).toBe("signature_invalid");
    expect(verifyInboundSignature({ provider: "github", rawBody: body, headers: { "x-hub-signature-256": signGithub(GH_SECRET, body) }, env }).failure).toBe("delivery_id_missing");
    expect(verifyInboundSignature({ provider: "github", rawBody: body, headers: {}, env }).failure).toBe("signature_missing");
    expect(verifyInboundSignature({ provider: "github", rawBody: undefined, headers: headers(), env }).failure).toBe("raw_body_missing");
  });
});

describe("garde complete : rejeu, modes, echec ferme", () => {
  const envE = { SLACK_SIGNING_SECRET: SLACK_SECRET, WEBHOOK_SIGNATURE_MODE: "enforce" };
  it("enforce : la 2e livraison identique est rejouee => 401", async () => {
    const input = { provider: "slack" as const, rawBody: body, headers: slackHeaders(nowSec), env: envE, nowMs: NOW };
    expect((await guardInboundWebhook(input)).allow).toBe(true);
    const second = await guardInboundWebhook(input);
    expect(second).toMatchObject({ allow: false, status: 401, failure: "replayed" });
  });
  it("enforce : secret absent => 503 (echec ferme) ; signature invalide => 401", async () => {
    expect(await guardInboundWebhook({ provider: "slack", rawBody: body, headers: slackHeaders(nowSec), env: { WEBHOOK_SIGNATURE_MODE: "enforce" }, nowMs: NOW }))
      .toMatchObject({ allow: false, status: 503, failure: "secret_missing" });
    expect(await guardInboundWebhook({ provider: "slack", rawBody: body, headers: {}, env: envE, nowMs: NOW }))
      .toMatchObject({ allow: false, status: 401 });
  });
  it("enforce : base anti-rejeu indisponible => 503", async () => {
    deliveries.failing = true;
    expect(await guardInboundWebhook({ provider: "slack", rawBody: body, headers: slackHeaders(nowSec), env: envE, nowMs: NOW }))
      .toMatchObject({ allow: false, status: 503, failure: "replay_store_unavailable" });
  });
  it("report : tout passe mais l'anomalie est signalee ; off : aucun controle", async () => {
    const r = await guardInboundWebhook({ provider: "github", rawBody: body, headers: {}, env: { GITHUB_WEBHOOK_SECRET: GH_SECRET }, nowMs: NOW });
    expect(r).toMatchObject({ allow: true, mode: "report", failure: "signature_missing" });
    const o = await guardInboundWebhook({ provider: "github", rawBody: body, headers: {}, env: { WEBHOOK_SIGNATURE_MODE: "off" } });
    expect(o).toMatchObject({ allow: true, mode: "off" });
  });
});

describe("routes reelles /api/connectors/{slack,github}/webhook (corps brut, mode enforce)", () => {
  async function buildApp() {
    const { default: connectors } = await import("../routes/connectors.js");
    const app = express();
    const capture = (req: express.Request, _res: express.Response, buf: Buffer) => {
      (req as express.Request & { rawBody?: Buffer }).rawBody = buf;
    };
    app.use(express.json({ verify: capture }));
    app.use("/api", connectors);
    return app;
  }
  const setEnv = (mode: string) => {
    process.env["SLACK_SIGNING_SECRET"] = SLACK_SECRET;
    process.env["GITHUB_WEBHOOK_SECRET"] = GH_SECRET;
    process.env["WEBHOOK_SIGNATURE_MODE"] = mode;
  };

  it("enforce Slack : non signe 401, signe 200 et diffuse, rejoue 401", async () => {
    setEnv("enforce");
    const app = await buildApp();
    const raw = JSON.stringify({ type: "event_callback", event: { type: "message", text: "hello", user: "U1" } });
    const ts = Math.floor(Date.now() / 1000);
    const unsigned = await request(app).post("/api/connectors/slack/webhook").set("Content-Type", "application/json").send(raw);
    expect(unsigned.status).toBe(401);
    expect(broadcast).not.toHaveBeenCalled();
    const h = { "Content-Type": "application/json", "x-slack-request-timestamp": String(ts), "x-slack-signature": signSlack(SLACK_SECRET, ts, raw) };
    const ok = await request(app).post("/api/connectors/slack/webhook").set(h).send(raw);
    expect(ok.status).toBe(200);
    expect(broadcast).toHaveBeenCalledTimes(1);
    const replay = await request(app).post("/api/connectors/slack/webhook").set(h).send(raw);
    expect(replay.status).toBe(401);
    expect(broadcast).toHaveBeenCalledTimes(1);
  });

  it("enforce GitHub : signature invalide 401, valide 200, meme livraison rejouee 401", async () => {
    setEnv("enforce");
    const app = await buildApp();
    const raw = JSON.stringify({ action: "opened", repository: { name: "r" }, pull_request: { title: "t" } });
    const bad = await request(app).post("/api/connectors/github/webhook")
      .set({ "Content-Type": "application/json", "x-github-event": "pull_request", "x-github-delivery": "g-1", "x-hub-signature-256": "sha256=" + "0".repeat(64) }).send(raw);
    expect(bad.status).toBe(401);
    const h = { "Content-Type": "application/json", "x-github-event": "pull_request", "x-github-delivery": "g-2", "x-hub-signature-256": signGithub(GH_SECRET, raw) };
    expect((await request(app).post("/api/connectors/github/webhook").set(h).send(raw)).status).toBe(200);
    expect((await request(app).post("/api/connectors/github/webhook").set(h).send(raw)).status).toBe(401);
  });

  it("report (defaut) : un webhook non signe continue de fonctionner", async () => {
    setEnv("report");
    const app = await buildApp();
    const res = await request(app).post("/api/connectors/slack/webhook").send({ challenge: "abc" });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ challenge: "abc" });
  });
});
