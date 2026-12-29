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
vi.mock("../services/mailer.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/mailer.js")>();
  return { ...actual, mailer: { ...actual.mailer, sendPaymentFailed: vi.fn(async () => {}) } };
});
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
        const sub = { ...params, id: "sub_"+intentId, livemode: false, status: "trialing", items: { has_more: false, data: params.items.map((it: any) => ({ price: {id:it.price}, quantity:it.quantity })) } };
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

describe("signed subscription lifecycle — independent add-on vs main plan", () => {
  const snapshot = async (orgId: string) => (await pool.query(
    `SELECT plan, subscription_status, stripe_subscription_id, last_subscription_event_at,
        trial_consumed_at, trial_started_email_eligible_at, past_due_since
       FROM organizations WHERE id=$1`, [orgId],
  )).rows[0];
  const setPlan = async (orgId: string) => pool.query(
    `UPDATE organizations SET plan='pro', subscription_status='active',
        stripe_subscription_id='sub_main', current_period_end=NOW()+INTERVAL '2 weeks',
        last_subscription_event_at=NOW()-INTERVAL '1 day' WHERE id=$1`, [orgId],
  );
  const deletedPlan = (o: Awaited<ReturnType<typeof org>>) => ({
    id: "sub_main", object: "subscription", livemode: false, customer: o.customer,
    status: "canceled", metadata: { plan: "pro", orgId: o.orgId },
    items: { has_more: false, data: [{ price: { id: PRICE }, quantity: 1 }] },
  });

  it("dedicated creation and failed modern invoice never consume main trial or change main status/watermark", async () => {
    const o = await org(); const f = fixture(o);
    await setPlan(o.orgId);
    const before = await snapshot(o.orgId);
    await returned(f);
    expect((await event(f.subscriptions[0], "customer.subscription.created")).status).toBe(200);
    expect(await snapshot(o.orgId)).toEqual(before);
    expect((await event({
      id: "in_radar_"+randomUUID(), object: "invoice", livemode: false, customer: o.customer,
      attempt_count: 1, parent: { type: "subscription_details",
        subscription_details: { subscription: f.subscriptions[0].id, metadata: { addonSub: "true" } },
      },
    }, "invoice.payment_failed")).status).toBe(200);
    expect(await snapshot(o.orgId)).toEqual(before);
    expect(await rights(o.orgId)).toEqual([{quantity:1}]);
  });

  it("plan deletion preserves separately paid Radar plus unrelated grants, removes only old bundle rights", async () => {
    const o = await org(); const other = await org(); const f = fixture(o);
    await setPlan(o.orgId);
    const { activateAddon } = await import("../services/addons-service.js");
    await activateAddon("advancedWebhooks", o.orgId);
    await activateAddon("globalMonitoring", o.orgId);
    await activateAddon(KEY, other.orgId);
    await returned(f);
    expect((await event(deletedPlan(o), "customer.subscription.deleted")).status).toBe(200);
    expect(await snapshot(o.orgId)).toMatchObject({plan:"standard", subscription_status:"canceled"});
    const active = (await pool.query("SELECT addon_key FROM org_addons WHERE org_id=$1 AND active=true ORDER BY addon_key", [o.orgId])).rows;
    expect(active).toEqual([{addon_key:"globalMonitoring"}, {addon_key:KEY}]);
    expect(await rights(other.orgId)).toEqual([{quantity:1}]);
  });

  it("incomplete provider list does not revoke rights or acknowledge cancellation; safe replay can reconcile", async () => {
    const o = await org(); const f = fixture(o); await setPlan(o.orgId);
    await returned(f);
    f.stripe.subscriptions.list.mockResolvedValueOnce({data:[],has_more:true});
    const id = "evt_lifecycle_"+randomUUID();
    expect((await event(deletedPlan(o), "customer.subscription.deleted", id)).status).toBe(500);
    expect(await rights(o.orgId)).toEqual([{quantity:1}]);
    expect(await snapshot(o.orgId)).toMatchObject({plan:"pro", subscription_status:"active"});
    expect((await event(deletedPlan(o), "customer.subscription.deleted", id)).status).toBe(200);
    expect(await rights(o.orgId)).toEqual([{quantity:1}]);
  });

  it("expired dedicated cancellation removes the right only when no remaining paid subscription carries it; stale creation cannot reactivate", async () => {
    const o = await org(); const f = fixture(o); await setPlan(o.orgId);
    const before = await snapshot(o.orgId);
    await returned(f);
    const original = {...f.subscriptions[0]};
    f.pi.created -= 31 * 86400;
    f.subscriptions[0].status = "canceled";
    expect((await event(f.subscriptions[0], "customer.subscription.deleted")).status).toBe(200);
    expect(await rights(o.orgId)).toEqual([]);
    expect((await event(original, "customer.subscription.created")).status).toBe(200);
    expect(await rights(o.orgId)).toEqual([]);
    expect(await snapshot(o.orgId)).toEqual(before);
  });

  it("early prepaid cancellation preserves the month already paid and records a durable review flag", async () => {
    const o = await org(); const f = fixture(o); await setPlan(o.orgId);
    const before = await snapshot(o.orgId);
    await returned(f);
    f.subscriptions[0].status = "canceled";
    const id = "evt_early_cancel_"+randomUUID();
    expect((await event(f.subscriptions[0], "customer.subscription.deleted", id)).status).toBe(200);
    expect(await rights(o.orgId)).toEqual([{quantity:1}]);
    expect(await snapshot(o.orgId)).toEqual(before);
    const review = (await pool.query("SELECT metadata FROM billing_events WHERE stripe_event_id=$1",[id])).rows[0]?.metadata;
    expect(review).toMatchObject({status:"processed", reconciliation_required:true, code:"addon_prepaid_cancellation_review_required"});
  });

  it("mismatched provider customer does not touch either organization", async () => {
    const o = await org(); const other = await org(); const f = fixture(o);
    await returned(f);
    const original = {...f.subscriptions[0]};
    f.subscriptions[0].customer = other.customer;
    expect((await event(original, "customer.subscription.updated")).status).toBe(500);
    expect(await rights(o.orgId)).toEqual([{quantity:1}]);
    expect(await rights(other.orgId)).toEqual([]);
  });

  it("refund of an already claimed standalone purchase records a durable review flag, without a second charge or entitlement mutation", async () => {
    const o = await org(); const f = fixture(o);
    await returned(f);
    const id = "evt_refund_"+randomUUID();
    expect((await event({
      id: "re_radar_"+randomUUID(), object: "refund", livemode: false, customer: o.customer,
      payment_intent: f.pi.id, status:"succeeded", amount:1200,
    }, "refund.updated", id)).status).toBe(200);
    const review = (await pool.query("SELECT metadata FROM billing_events WHERE stripe_event_id=$1",[id])).rows[0]?.metadata;
    expect(review).toMatchObject({status:"processed", reconciliation_required:true, code:"addon_refund_review_required"});
    expect(await rights(o.orgId)).toEqual([{quantity:1}]);
    expect(f.stripe.subscriptions.create).toHaveBeenCalledTimes(1);
  });
});

describe("TEST-only historical Radar recovery", () => {
  const age = 26 * 3600;
  let previous: NodeJS.ProcessEnv;
  beforeEach(() => {
    previous = { ...process.env };
    Object.assign(process.env, {
      NODE_ENV: "test", STRIPE_TEST_MODE: "true", STRIPE_TEST_KEY: STRIPE_KEY,
      STRIPE_TEST_PUBLISHABLE_KEY: "pk_test_local_recovery",
      RENDER_SERVICE_NAME: "flowpoint-test-fra",
      RENDER_EXTERNAL_HOSTNAME: "flowpoint-test-fra.onrender.com",
      RENDER_GIT_BRANCH: "claude/candidate-beta2-consolidated",
    });
    for (const k of ["STRIPE_SECRET_KEY", "STRIPE_LIVE_API_KEY", "STRIPE_PUBLISHABLE_KEY", "PUBLIC_STRIPE_API_KEY", "STRIPE_TEST_SECRET_KEY"]) delete process.env[k];
  });
  afterEach(() => { process.env = previous; });

  async function recoveryFixture() {
    const svc = await import("../services/test-addon-recovery.js");
    const o = await org();
    const f = fixture(o);
    f.pi.created -= age;
    const created = Math.floor(Date.now()/1000);
    const sessionId = "cs_test_recovery_" + randomUUID().replaceAll("-", "");
    let session: any, setup: any;
    const stripe = {
      ...f.stripe,
      paymentIntents: { ...f.stripe.paymentIntents, list: vi.fn(async () => ({ data: [f.pi], has_more: false })) },
      paymentMethods: { ...f.stripe.paymentMethods, retrieve: vi.fn(async () => ({
        id: "pm_recovery", type: "card", livemode: false, customer: o.customer,
      })) },
      checkout: { sessions: {
        create: vi.fn(async (params: any) => {
          session = { ...params, id: sessionId, livemode: false, status: "complete", created,
            setup_intent: "seti_recovery", url: "https://checkout.stripe.com/c/pay/test" };
          setup = { id: "seti_recovery", status: "succeeded", livemode: false, usage: "off_session",
            customer: o.customer, payment_method: "pm_recovery", metadata: params.setup_intent_data.metadata };
          return session;
        }),
        retrieve: vi.fn(async () => session),
      }},
      setupIntents: { retrieve: vi.fn(async () => setup) },
      subscriptions: {
        ...f.stripe.subscriptions,
        create: vi.fn(async (params: any) => {
          const sub = await f.stripe.subscriptions.create(params);
          sub.livemode = false;
          return sub;
        }),
      },
    };
    const args = { ...f.args, stripe };
    return { svc, o, f, stripe, args, sessionId, getSession: () => session, getSetup: () => setup };
  }

  it("only exact FRA TEST candidate, not LIVE, production, or another service", async () => {
    const { recoveryEnabled } = await import("../services/test-addon-recovery.js");
    expect(recoveryEnabled(process.env, STRIPE_KEY)).toBe(true);
    for (const bad of [
      { NODE_ENV:"production" }, { STRIPE_TEST_MODE:"false" },
      { RENDER_SERVICE_NAME:"flowpoint-main-fra" }, { RENDER_EXTERNAL_HOSTNAME:"app.flowpoint.pro" },
      { RENDER_GIT_BRANCH:"Flowpoint" }, { STRIPE_SECRET_KEY:"sk_live_never" },
    ]) expect(recoveryEnabled({...process.env,...bad}, STRIPE_KEY)).toBe(false);
    expect(recoveryEnabled(process.env, "sk_live_never")).toBe(false);
  });

  it("inspects payment redacted, waits out the automatic attempt, never charges on setup", async () => {
    const r = await recoveryFixture();
    const inspected = await r.svc.inspectRadarRecovery(r.args);
    expect(inspected).toMatchObject({status:"setup_required",amountMinor:1200});
    expect(JSON.stringify(inspected)).not.toContain(r.f.pi.id);
    expect(JSON.stringify(inspected)).not.toContain(r.o.customer);
    expect(r.stripe.subscriptions.create).not.toHaveBeenCalled();
    fakedFresh(r.f.pi);
    expect((await r.svc.inspectRadarRecovery(r.args)).status).toBe("wait");
    await expect(r.svc.startRadarRecovery(r.args)).rejects.toMatchObject({code:"recovery_wait_for_original_attempt"});
    r.f.pi.created -= age;
    await r.svc.startRadarRecovery(r.args);
    expect(r.stripe.checkout.sessions.create).toHaveBeenCalledWith(expect.objectContaining({
      mode:"setup",currency:"eur",customer:r.o.customer,payment_method_types:["card"],
    }));
    expect(r.stripe.checkout.sessions.create.mock.calls[0]?.[0]).not.toHaveProperty("line_items");
    expect(r.stripe.subscriptions.create).not.toHaveBeenCalled();
    expect(await rights(r.o.orgId)).toEqual([]);
  });

  function fakedFresh(pi: {created:number}) { pi.created = Math.floor(Date.now()/1000); }

  it("reuses the paid month and creates at most one renewal under concurrent returns", async () => {
    const r = await recoveryFixture();
    await r.svc.startRadarRecovery(r.args);
    const results = await Promise.allSettled([
      r.svc.completeRadarRecovery(r.args,r.sessionId), r.svc.completeRadarRecovery(r.args,r.sessionId),
    ]);
    expect(results.some(x => x.status === "fulfilled")).toBe(true);
    expect(r.stripe.subscriptions.create).toHaveBeenCalledTimes(1);
    expect(r.stripe.subscriptions.create.mock.calls[0]?.[0]).toMatchObject({
      customer:r.o.customer, items:[{price:PRICE, quantity:1}],
      trial_end:r.f.pi.created+30*86400, default_payment_method:"pm_recovery",
      metadata:{origin_intent:r.f.pi.id},
    });
    expect(await rights(r.o.orgId)).toEqual([{quantity:1}]);
    expect(await r.svc.completeRadarRecovery(r.args,r.sessionId)).toMatchObject({status:"verified"});
    expect(r.stripe.subscriptions.create).toHaveBeenCalledTimes(1);
    expect(await rights(r.o.orgId)).toEqual([{quantity:1}]);
  });

  it("does not create after a lost/failed provider call, even if the lease expired", async () => {
    const r = await recoveryFixture();
    await r.svc.startRadarRecovery(r.args);
    r.f.fail(true);
    await expect(r.svc.completeRadarRecovery(r.args,r.sessionId)).rejects.toThrow("provider unavailable");
    await pool.query("UPDATE checkout_subscription_claims SET claim_expires_at = NOW() - interval '1 minute' WHERE intent_id = $1",[r.f.pi.id]);
    r.f.fail(false);
    await expect(r.svc.completeRadarRecovery(r.args,r.sessionId)).rejects.toMatchObject({code:"recovery_claim_needs_review"});
    expect(r.stripe.subscriptions.create).toHaveBeenCalledTimes(1);
    expect(await rights(r.o.orgId)).toEqual([]);
  });

  it("rejects foreign setup, refund after setup, wrong price, and incomplete provider lists", async () => {
    const r = await recoveryFixture();
    await r.svc.startRadarRecovery(r.args);
    r.getSetup().customer = "cus_foreign";
    await expect(r.svc.completeRadarRecovery(r.args,r.sessionId)).rejects.toMatchObject({code:"recovery_setup_intent_unverified"});
    r.getSetup().customer = r.o.customer;
    r.f.pi.latest_charge.amount_refunded = 1;
    await expect(r.svc.completeRadarRecovery(r.args,r.sessionId)).rejects.toMatchObject({code:"addon_charge_unverified_or_refunded"});
    r.f.pi.latest_charge.amount_refunded = 0;
    r.stripe.prices.retrieve.mockResolvedValueOnce({id:PRICE, active:true,livemode:false,currency:"eur",unit_amount:1300,recurring:{interval:"month",interval_count:1}});
    await expect(r.svc.completeRadarRecovery(r.args,r.sessionId)).rejects.toMatchObject({code:"recovery_price_mismatch"});
    r.stripe.paymentIntents.list.mockResolvedValueOnce({data:[r.f.pi],has_more:true});
    await expect(r.svc.completeRadarRecovery(r.args,r.sessionId)).rejects.toMatchObject({code:"recovery_payment_list_incomplete"});
    expect(r.stripe.subscriptions.create).not.toHaveBeenCalled();
    expect(await rights(r.o.orgId)).toEqual([]);
  });

  it("setup webhooks alone never grant Radar or alter plan state, including replay", async () => {
    const r = await recoveryFixture();
    await r.svc.startRadarRecovery(r.args);
    const before = (await pool.query("SELECT plan, subscription_status, stripe_subscription_id, stripe_customer_id FROM organizations WHERE id=$1",[r.o.orgId])).rows;
    const recoveryEvent = "evt_recovery_setup_" + randomUUID();
    expect((await event(r.getSession(),"checkout.session.completed",recoveryEvent)).status).toBe(200);
    const persisted = await pool.query("SELECT metadata FROM billing_events WHERE stripe_event_id=$1",[recoveryEvent]);
    expect(persisted.rows[0]?.metadata).toMatchObject({status:"processed"});
    expect(persisted.rows[0]?.metadata).not.toHaveProperty("aiLabStages");
    expect(persisted.rows[0]?.metadata).not.toHaveProperty("growthFacts");
    expect((await event(r.getSetup(),"setup_intent.succeeded")).status).toBe(200);
    expect((await event(r.getSession(),"checkout.session.completed")).status).toBe(200);
    expect(await rights(r.o.orgId)).toEqual([]);
    expect(r.stripe.subscriptions.create).not.toHaveBeenCalled();
    expect((await pool.query("SELECT plan, subscription_status, stripe_subscription_id, stripe_customer_id FROM organizations WHERE id=$1",[r.o.orgId])).rows).toEqual(before);
  });

  it("HTTP recovery rejects non-owner, cross-origin and missing consent before provider access", async () => {
    const r = await recoveryFixture();
    const { default: router } = await import("./test-addon-recovery.js");
    const app = express(); app.use(express.json());
    app.use((req,res,next)=>{
      req.userId="owner"; req.orgContext={orgId:r.o.orgId, role:req.get("x-test-role")||"owner"};
      next();
    });
    app.use("/api",router);
    setStripeForTesting(r.stripe);
    const path="/api/billing/test-addon-recovery";
    expect((await request(app).get(path).set("x-test-role","member")).status).toBe(403);
    expect((await request(app).post(path+"/setup").set("Origin","https://app.flowpoint.pro").send({confirm:true})).status).toBe(403);
    expect((await request(app).post(path+"/setup").set("Origin","https://flowpoint-test-fra.onrender.com").send({})).status).toBe(403);
    expect(r.stripe.checkout.sessions.create).not.toHaveBeenCalled();
    expect(r.stripe.paymentIntents.list).not.toHaveBeenCalled();
    process.env.RENDER_SERVICE_NAME="flowpoint-main-fra";
    expect((await request(app).get(path)).status).toBe(404);
  });
});
