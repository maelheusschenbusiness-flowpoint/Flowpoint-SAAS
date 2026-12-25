/**
 * Lot 3 securite : tentatives d'attaque REELLES contre la pile app.ts (CORS + CSRF + auth + garde d'ecriture)
 * et la table user_sessions de PostgreSQL. Aucune base simulee pour les sessions.
 *
 *  - cookie forge / aleatoire / signature invalide : 401
 *  - session expiree en base : 401 ; session valide : acceptee
 *  - fixation : un cookie fp_token choisi par l'attaquant n'est jamais adopte (aucune ligne creee a sa valeur)
 *  - CSRF cross-origin, Origin: null, CORS non autorise (mode enforce)
 *  - lecteur (viewer) tentant une ecriture : 403 en mode enforce
 *  - webhooks signes (Stripe) sans cookie ni origine : jamais bloques par le CSRF
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { randomUUID } from "node:crypto";

vi.mock("@workspace/db", async (importOriginal) => importOriginal<typeof import("@workspace/db")>());
vi.stubEnv("LOG_LEVEL", "silent");
vi.stubEnv("CSRF_ORIGIN_MODE", "enforce");
vi.stubEnv("WRITE_ROLE_GUARD_MODE", "enforce");
vi.stubEnv("NODE_ENV", "test");

const { pool } = await import("@workspace/db");
const { createSession } = await import("../services/sessions.js");
const { default: app } = await import("../app.js");

const ORG = randomUUID();
const USER = randomUUID();
const created: string[] = [];

async function sessionFor(role: string, ttlMs = 3_600_000): Promise<string> {
  const token = await createSession({ userId: USER, orgId: ORG, email: `${role}@attaque.test`, role, userUuid: USER });
  created.push(token);
  if (ttlMs < 0) await pool.query(`UPDATE user_sessions SET expires_at = NOW() - interval '1 minute' WHERE token=$1`, [token]);
  return token;
}

beforeAll(async () => { await pool.query("SELECT 1"); });
afterAll(async () => {
  if (created.length) await pool.query(`DELETE FROM user_sessions WHERE token = ANY($1)`, [created]);
});

describe("cookies de session : forge, expiration, fixation", () => {
  it("cookie fp_token forge (valeur aleatoire) : 401", async () => {
    const r = await request(app).get("/api/missions").set("Cookie", `fp_token=${"a".repeat(64)}`);
    expect(r.status).toBe(401);
  });
  it("jeton au bon format mais signature alteree : 401", async () => {
    const t = await sessionFor("owner");
    const tampered = Buffer.from(Buffer.from(t, "base64url").toString().replace(/\.[0-9a-f]{64}$/, "." + "0".repeat(64))).toString("base64url");
    const r = await request(app).get("/api/missions").set("Cookie", `fp_token=${tampered}`);
    expect(r.status).toBe(401);
  });
  it("session expiree en base : 401", async () => {
    const t = await sessionFor("owner", -1);
    const r = await request(app).get("/api/missions").set("Cookie", `fp_token=${t}`);
    expect(r.status).toBe(401);
  });
  it("session valide : acceptee (non-regression parcours legitime)", async () => {
    const t = await sessionFor("owner");
    const r = await request(app).get("/api/missions").set("Cookie", `fp_token=${t}`);
    expect(r.status).not.toBe(401);
  });
  it("fixation : le cookie choisi par l'attaquant n'est jamais adopte ni cree par le serveur", async () => {
    const chosen = "attacker-chosen-session-token";
    await request(app).post("/api/auth/login-request").set("Cookie", `fp_token=${chosen}`).send({ email: "victime@exemple.test" });
    const n = await pool.query(`SELECT 1 FROM user_sessions WHERE token=$1`, [chosen]);
    expect(n.rowCount).toBe(0);
  });
});

describe("CSRF / CORS en mode enforce, avec une vraie session", () => {
  it("POST cross-origin avec cookie valide : 403 CSRF_ORIGIN_REJECTED", async () => {
    const t = await sessionFor("owner");
    const r = await request(app).post("/api/missions").set("Cookie", `fp_token=${t}`).set("Origin", "https://evil.example").send({ title: "x" });
    expect(r.status).toBe(403);
    expect(r.body.code).toBe("CSRF_ORIGIN_REJECTED");
  });
  it("Origin: null avec cookie valide : 403", async () => {
    const t = await sessionFor("owner");
    const r = await request(app).post("/api/missions").set("Cookie", `fp_token=${t}`).set("Origin", "null").send({ title: "x" });
    expect(r.status).toBe(403);
  });
  it("preflight CORS d'une origine non autorisee : 403 sans en-tete Allow-Origin", async () => {
    const r = await request(app).options("/api/missions").set("Origin", "https://evil.example").set("Access-Control-Request-Method", "POST");
    expect(r.status).toBe(403);
    expect(r.headers["access-control-allow-origin"]).toBeUndefined();
  });
  it("origine legitime app.flowpoint.pro : preflight et requete acceptes", async () => {
    const t = await sessionFor("owner");
    const pre = await request(app).options("/api/missions").set("Origin", "https://app.flowpoint.pro").set("Access-Control-Request-Method", "POST");
    expect(pre.status).toBeLessThan(300);
    const r = await request(app).get("/api/missions").set("Cookie", `fp_token=${t}`).set("Origin", "https://app.flowpoint.pro");
    expect(r.headers["access-control-allow-origin"]).toBe("https://app.flowpoint.pro");
  });
  it("webhook Stripe sans cookie ni origine : jamais bloque par le CSRF (signature invalide => 400, pas 403)", async () => {
    const r = await request(app).post("/api/webhooks/stripe").set("Content-Type", "application/json").send("{}");
    expect(r.status).not.toBe(403);
  });
});

describe("garde d'ecriture par role (mode enforce)", () => {
  it("un lecteur (viewer) qui tente une ecriture : 403 WRITE_ROLE_REQUIRED", async () => {
    const t = await sessionFor("viewer");
    const r = await request(app).post("/api/missions").set("Cookie", `fp_token=${t}`).set("Origin", "https://app.flowpoint.pro").send({ title: "x" });
    expect(r.status).toBe(403);
    expect(r.body.code).toBe("WRITE_ROLE_REQUIRED");
  });
  it("un lecteur peut toujours lire", async () => {
    const t = await sessionFor("viewer");
    const r = await request(app).get("/api/missions").set("Cookie", `fp_token=${t}`);
    expect(r.status).not.toBe(403);
    expect(r.status).not.toBe(401);
  });
});
