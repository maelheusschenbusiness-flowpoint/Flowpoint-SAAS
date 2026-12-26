/** Signed webhook + browser-return service, real PostgreSQL claim/entitlement.
 * No Stripe network or real payments: provider calls are a recording fake.
 */
import { vi, describe, it, expect, beforeEach, afterEach, afterAll } from "vitest";
import { createHmac, randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";

vi.hoisted(() => {
  process.env["STRIPE_TEST_MODE"] = "true";
  process.env["STRIPE_TEST_KEY"] = "sk_test_local_addon_reconciliation";
  process.env["STRIPE_TEST_PRICE_ID_ADDON_SEO_CONTENT_DECAY_RADAR"] = "price_test_radar_reconciliation";
});
vi.mock("@workspace/db", async (importOriginal) => importOriginal<typeof import("@workspace/db")>());
vi.mock("../lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), fatal: vi.fn() },
}));
vi.mock("../services/store.js", () => ({
  store: { me: { addons: {} }, broadcast: vi.fn(), broadcastPlanUpdate: vi.fn(), logActivity: vi.fn(async () => {}) },
}));

import { pool } from "@workspace/db";
import { setStripeForTesting } from "../services/stripe-factory.js";
import { verifyStandaloneAddonPayment, reconcileStandaloneAddonPayment } from "../services/standalone-addon-reconciliation.js";
const SECRET = "whsec_local_test_addon_reconciliation";
const STRIPE_KEY = "sk_test_local_addon_reconciliation";
const PRICE = "price_test_radar_reconciliation";
const KEY = "seoContentDecayRadar";
const orgs: string[] = [];
const events: string[] = [];
const intents: string[] = [];
const oldEnv = { ...process.env };

beforeEach(() => {
  process.env.NODE_ENV = "test";
  process.env.STRIPE_TEST_MODE = "true";
  process.env.STRIPE_TEST_KEY = STRIPE_KEY;
  process.env.STRIPE_TEST_WEBHOOK_SECRET = SECRET;
});
afterEach(() => setStripeForTesting(null));
afterAll(async () => {
  await pool.query("DELETE FROM checkout_subscription_claims WHERE intent_id = ANY($1::text[])", [intents]);
  await pool.query("DELETE FROM billing_events WHERE stripe_event_id = ANY($1::text[])", [events]);
  await pool.query("DELETE FROM org_addons WHERE org_id = ANY($1::uuid[])", [orgs]);
  await pool.query("DELETE FROM organizations WHERE id = ANY($1::uuid[])", [orgs]);
  process.env = oldEnv;
});
async function org() {
  const orgId = randomUUID();
  const customer = "cus_" + orgId.replaceAll("-", "");
  await pool.query(`INSERT INTO organizations (id, name, slug, owner_user_id, status, plan, owner_email, stripe_customer_id)
    VALUES ($1,'RADAR',$2,'u','active','standard',$3,$4)`, [orgId, "radar-"+orgId, orgId+"@example.test", customer]);
  orgs.push(orgId);
  return { orgId, customer };
}
const rights = async (orgId: string) => (await pool.query(
  "SELECT quantity FROM org_addons WHERE org_id = $1 AND addon_key = $2 AND active=true", [orgId, KEY])).rows;

function fixture(o: Awaited<ReturnType<typeof org>>, amount = 1200) {
  const intentId = "pi_radar_" + randomUUID().replaceAll("-", "");
  intents.push(intentId);
  const pi = {
    id: intentId, object: "payment_intent", status: "succeeded", livemode: false, created: Math.floor(Date.now()/1000),
    customer: o.customer, payment_method: "pm_test_radar", currency: "eur", amount, amount_received: amount,
    latest_charge: { id: "ch_radar", paid: true, refunded: false, amount_refunded: 0, disputed: false, amount, currency: "eur" },
    metadata: { source: "checkout_payment", flowpoint_cart: "true", plan: "", orgId: o.orgId, org_id: o.orgId,
      addons: JSON.stringify({ [KEY]: true }), addon_quote_plan: "standard", addon_quote_total: "1200" },
  };
  const subscriptions: any[] = [];
  let fail = false;
  const stripe = {
    paymentIntents: { retrieve: vi.fn(async () => pi) },
    prices: { retrieve: vi.fn(async () => ({ id: PRICE, active: true, livemode: false, currency: "eur", unit_amount: 1200, recurring: {interval:"month", interval_count:1} })) },
    paymentMethods: { retrieve: vi.fn(async () => ({ customer: o.customer })), attach: vi.fn() },
    subscriptions: {
      list: vi.fn(async () => ({ data: subscriptions.slice(), has_more: false })),
      retrieve: vi.fn(async (id: string) => subscriptions.find(s => s.id === id)),
      create: vi.fn(async (params: any) => {
        if (fail) throw new Error("provider unavailable");
        await new Promise(resolve => setTimeout(resolve, 75));
        const sub = { ...params, id: "sub_"+intentId, status: "trialing", items: { data: params.items.map((it: any) => ({ price: {id:it.price}, quantity:it.quantity })) } };
        subscriptions.push(sub);
        return sub;
      }),
    },
  };
  setStripeForTesting(stripe);
  const args = { stripe, stripeKey: STRIPE_KEY, intentId, orgId: o.orgId };
  return { pi, stripe, subscriptions, args, fail: (value: boolean) => { fail = value; } };
}
async function event(pi: Record<string, unknown>, type = "payment_intent.succeeded", eventId?: string) {
  const { default: router } = await import("./stripe-webhook.js");
  const app = express();
  app.use("/api/webhooks/stripe", express.raw({ type: "application/json" }), (req: express.Request & { rawBody?: Buffer }, _res, next) => {
    req.rawBody = req.body as Buffer; next();
  });
  app.use("/api", router);
  const id = eventId ?? "evt_radar_"+randomUUID();
  events.push(id);
  const timestamp = Math.floor(Date.now()/1000);
  const body = JSON.stringify({ id, type, livemode: false, created: timestamp, data: { object: pi } });
  const sign = createHmac("sha256", SECRET).update(`${timestamp}.${body}`).digest("hex");
  return request(app).post("/api/webhooks/stripe").set("Content-Type","application/json")
    .set("stripe-signature", `t=${timestamp},v1=${sign}`).send(body);
}
const returned = async (f: ReturnType<typeof fixture>) =>
  reconcileStandaloneAddonPayment(f.args, await verifyStandaloneAddonPayment(f.args));

describe("real database — standalone paid add-on convergence", () => {
  it("signed webhook only creates one renewal and one right; replay is idempotent", async () => {
    const o = await org(); const f = fixture(o);
    const id = "evt_radar_"+randomUUID();
    expect((await event(f.pi, "payment_intent.succeeded", id)).status).toBe(200);
    expect((await event(f.pi, "payment_intent.succeeded", id)).status).toBe(200);
    expect(f.stripe.subscriptions.create).toHaveBeenCalledTimes(1);
    expect(await rights(o.orgId)).toEqual([{quantity:1}]);
  });

  it("webhook and return race using the real claim; no second subscription and no tenant leak", async () => {
    const o = await org(); const other = await org(); const f = fixture(o);
    const [r, result] = await Promise.all([event(f.pi), returned(f)]);
    expect(r.status).toBe(200);
    expect(result).toEqual([KEY]);
    expect(f.stripe.subscriptions.create).toHaveBeenCalledTimes(1);
    expect(await rights(o.orgId)).toEqual([{quantity:1}]);
    expect(await rights(other.orgId)).toEqual([]);
    await expect(verifyStandaloneAddonPayment({...f.args, orgId: other.orgId})).rejects.toMatchObject({code:"addon_organization_mismatch"});
  });

  it("return first then webhook observes one claim and one paid renewal", async () => {
    const o = await org(); const f = fixture(o);
    expect(await returned(f)).toEqual([KEY]);
    expect((await event(f.pi)).status).toBe(200);
    expect(f.stripe.subscriptions.create).toHaveBeenCalledTimes(1);
    expect(await rights(o.orgId)).toEqual([{quantity:1}]);
  });

  it("refunded payment and an expired or cancelled renewal cannot be used to create another subscription", async () => {
    const o = await org(); const f = fixture(o);
    f.pi.latest_charge.refunded = true;
    f.pi.latest_charge.amount_refunded = 1200;
    await expect(returned(f)).rejects.toMatchObject({code:"addon_charge_unverified_or_refunded"});
    expect(f.stripe.subscriptions.create).not.toHaveBeenCalled();
    expect(await rights(o.orgId)).toEqual([]);
    f.pi.latest_charge.refunded = false;
    f.pi.latest_charge.amount_refunded = 0;
    await returned(f);
    f.subscriptions[0].status = "canceled";
    await expect(returned(f)).rejects.toMatchObject({code:"addon_subscription_unconfirmed"});
    expect(f.stripe.subscriptions.create).toHaveBeenCalledTimes(1);
    f.pi.created -= 31*86400;
    await expect(returned(f)).rejects.toMatchObject({code:"addon_prepaid_period_expired"});
    expect(f.stripe.subscriptions.create).toHaveBeenCalledTimes(1);
  });

  it("SetupIntent cannot grant rights; underpayment cannot create a renewal", async () => {
    const o = await org(); const f = fixture(o, 1100);
    expect((await event({...f.pi, id:"seti_radar", object:"setup_intent"}, "setup_intent.succeeded")).status).toBe(200);
    expect((await event(f.pi)).status).toBe(503);
    expect(f.stripe.subscriptions.create).not.toHaveBeenCalled();
    expect(await rights(o.orgId)).toEqual([]);
  });

  it("failure persists reconciliation_required, redelivery settles without charging again", async () => {
    const o = await org(); const f = fixture(o);
    const id = "evt_radar_"+randomUUID();
    f.fail(true);
    expect((await event(f.pi, "payment_intent.succeeded", id)).status).toBe(503);
    const r = await pool.query("SELECT metadata FROM billing_events WHERE stripe_event_id = $1", [id]);
    expect(r.rows[0]?.metadata).toMatchObject({status:"failed", reconciliation_required:true});
    expect(await rights(o.orgId)).toEqual([]);
    f.fail(false);
    expect((await event(f.pi, "payment_intent.succeeded", id)).status).toBe(200);
    expect(f.subscriptions).toHaveLength(1);
    expect(await rights(o.orgId)).toEqual([{quantity:1}]);
  });
});
