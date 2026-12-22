/**
 * Resiliation de l'add-on crmIntegration : deactivateAddon (chemin reel utilise par les webhooks
 * Stripe et /api/addons) deconnecte les CRM de l'organisation. PostgreSQL reel, aucune fausse API :
 * le jeton est inexistant chez HubSpot, la revocation distante est « au mieux » et ne bloque rien.
 */
import { vi, describe, it, expect, beforeAll, afterAll } from "vitest";
vi.mock("@workspace/db", async (importOriginal) => importOriginal<typeof import("@workspace/db")>());
vi.mock("../../lib/logger.js", () => ({ logger: { info() {}, warn() {}, error() {}, debug() {} } }));
import { randomUUID } from "node:crypto";
import { pool } from "@workspace/db";
import { deactivateAddon, activateAddon } from "../addons-service.js";
import { initDataTables } from "../init-data-tables.js";
import { initCrmTables } from "../init-crm-tables.js";
import { encryptCrmToken } from "./token-crypto.js";

const org = randomUUID();
let dbOk = false;
beforeAll(async () => {
  process.env["CRM_TOKEN_ENCRYPTION_KEY"] = "cd".repeat(32);
  process.env["HUBSPOT_API_BASE"] = "http://127.0.0.1:9"; // revocation injoignable : ne doit rien bloquer
  process.env["NODE_ENV"] = "test";
  try {
    await initDataTables(); await initCrmTables();
    await pool.query("SELECT 1 FROM org_addons LIMIT 1");
    await pool.query("INSERT INTO organizations (id, name) VALUES ($1,'crm-cancel-test') ON CONFLICT DO NOTHING", [org]).catch(() => undefined);
    dbOk = true;
  } catch { dbOk = false; }
});
afterAll(async () => {
  if (!dbOk) return;
  for (const t of ["crm_integrations", "org_addons"]) await pool.query(`DELETE FROM ${t} WHERE org_id=$1`, [org]).catch(() => undefined);
  await pool.query("DELETE FROM organizations WHERE id=$1", [org]).catch(() => undefined);
});

describe("resiliation crmIntegration", () => {
  it("deactivateAddon('crmIntegration') : add-on inactif ET jetons CRM effaces, meme si la revocation HubSpot echoue", async (ctx) => {
    if (!dbOk) return ctx.skip();
    expect(await activateAddon("crmIntegration", org, 1)).toBe(true);
    await pool.query(
      `INSERT INTO crm_integrations (id, org_id, provider, name, status, access_token, refresh_token, token_expires_at, portal_id)
       VALUES ($1,$2,'hubspot','hubspot','connected',$3,$4,NOW()+INTERVAL '1 hour','555')`,
      [randomUUID(), org, encryptCrmToken("at-x"), encryptCrmToken("rt-x")],
    );
    expect(await deactivateAddon("crmIntegration", org)).toBe(true);
    const addon = await pool.query("SELECT active FROM org_addons WHERE org_id=$1 AND addon_key='crmIntegration'", [org]);
    expect(addon.rows[0].active).toBe(false);
    const row = (await pool.query("SELECT status, access_token, refresh_token FROM crm_integrations WHERE org_id=$1", [org])).rows[0];
    expect(row).toEqual({ status: "disconnected", access_token: null, refresh_token: null });
  });
});
