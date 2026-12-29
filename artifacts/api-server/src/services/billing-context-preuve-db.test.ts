/**
 * PostgreSQL reel : la preuve d'un paiement vient de la base (organizations.last_subscription_event_at /
 * current_period_end), pas de l'identifiant d'abonnement. Scenarios : identifiant perime, webhook retarde puis recu,
 * rejeu d'un ancien evenement, renouvellement reussi, paiement refuse.
 */
import { describe, it, expect, vi, afterAll } from "vitest";
import { randomUUID } from "node:crypto";

vi.mock("@workspace/db", async (importOriginal) => importOriginal<typeof import("@workspace/db")>());
vi.mock("../lib/logger.js", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const { pool } = await import("@workspace/db");
const { loadBillingContext } = await import("./billing-context.js");

const RUN = randomUUID().slice(0, 8);
const ids: string[] = [];
const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString();

async function seed(tag: string, o: { status: string; trialEnd: string; sub?: string | null; lastEvent?: string | null; periodEnd?: string | null; pastDueSince?: string | null }) {
  const id = randomUUID(); ids.push(id);
  await pool.query(
    `INSERT INTO organizations (id,name,slug,status,plan,subscription_status,owner_email,stripe_customer_id,stripe_subscription_id,
                                trial_ends_at,trial_consumed_at,last_subscription_event_at,current_period_end,past_due_since)
     VALUES ($1,$2,$3,'active','standard',$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [id, `Org ${tag}`, `preuve-${RUN}-${tag}`, o.status, `preuve-${RUN}-${tag}@example.test`, `cus_preuve_${RUN}_${tag}`,
      o.sub === undefined ? `sub_preuve_${RUN}_${tag}` : o.sub, o.trialEnd, day(-30), o.lastEvent ?? null, o.periodEnd ?? null, o.pastDueSince ?? null],
  );
  return id;
}
afterAll(async () => { if (ids.length) await pool.query(`DELETE FROM organizations WHERE id = ANY($1::uuid[])`, [ids]); await pool.end(); });

describe("billing-context : preuve de paiement lue en base", () => {
  it("essai expire + identifiant perime, sans evenement : incomplete, a reconcilier, acces non accorde", async () => {
    const ctx = await loadBillingContext(await seed("stale", { status: "trialing", trialEnd: day(-20) }));
    expect(ctx.subscriptionStatus).toBe("incomplete");
    expect(ctx.needsReconciliation).toBe(true);
    expect(ctx.hasPremiumAccess).toBe(false);
    expect(ctx.accessMode).toBe("blocked");
  });
  it("webhook retarde : dans les 72 h, l'essai reste borne ; des que le webhook authentifie arrive : active", async () => {
    const id = await seed("late", { status: "trialing", trialEnd: day(-1) });
    expect((await loadBillingContext(id)).subscriptionStatus).toBe("trialing");
    expect((await loadBillingContext(id)).needsReconciliation).toBe(false);
    await pool.query(`UPDATE organizations SET last_subscription_event_at = $2, current_period_end = $3 WHERE id=$1`, [id, day(0), day(29)]);
    const ctx = await loadBillingContext(id);
    expect(ctx.subscriptionStatus).toBe("active");
    expect(ctx.hasPremiumAccess).toBe(true);
    expect(ctx.accessMode).toBe("full");
  });
  it("rejeu d'un evenement ancien (anterieur a la fin d'essai) : ne prouve pas le paiement", async () => {
    const ctx = await loadBillingContext(await seed("replay", { status: "trialing", trialEnd: day(-10), lastEvent: day(-24) }));
    expect(ctx.subscriptionStatus).toBe("incomplete");
  });
  it("renouvellement reussi : evenement posterieur a la fin d'essai => active", async () => {
    const ctx = await loadBillingContext(await seed("renew", { status: "trialing", trialEnd: day(-10), lastEvent: day(-9), periodEnd: day(21) }));
    expect(ctx.subscriptionStatus).toBe("active");
    expect(ctx.needsReconciliation).toBe(false);
  });
  it("pending_billing + identifiant seul : jamais active", async () => {
    const ctx = await loadBillingContext(await seed("pb", { status: "pending_billing", trialEnd: day(-3) , lastEvent: null }));
    expect(ctx.subscriptionStatus).not.toBe("active");
  });
  it("paiement refuse (past_due) : reste past_due, grace puis lecture seule", async () => {
    const inGrace = await loadBillingContext(await seed("pd1", { status: "past_due", trialEnd: day(-40), pastDueSince: day(-1), periodEnd: day(5) }));
    expect(inGrace.subscriptionStatus).toBe("past_due");
    expect(inGrace.accessMode).toBe("full");
    const expired = await loadBillingContext(await seed("pd2", { status: "past_due", trialEnd: day(-40), pastDueSince: day(-10), periodEnd: day(5) }));
    expect(expired.subscriptionStatus).toBe("past_due");
    expect(expired.accessMode).toBe("read_only");
  });
});
