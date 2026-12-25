/**
 * Degradation controlee (lot 2) : colonnes de facturation recentes absentes
 * (current_period_end, cancel_at_period_end, cancel_at, past_due_since) = migration de reconciliation
 * pas encore appliquee. La lecture et l'ecriture d'etat de facturation ne doivent ni echouer ni
 * corrompre : lecture degradee (NULL/false), ecriture rejouee sans les colonnes absentes, parametres renumerotes.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const queries: Array<{ sql: string; params: unknown[] }> = [];
let missingColumns = true;
const undefinedColumn = Object.assign(new Error('column "past_due_since" does not exist'), { code: "42703" });

const client = {
  query: vi.fn(async (sql: string, params: unknown[] = []) => {
    const s = String(sql).replace(/\s+/g, " ");
    queries.push({ sql: s, params });
    if (missingColumns && /past_due_since|cancel_at_period_end|current_period_end/.test(s)
        && !/NULL::timestamptz AS current_period_end/.test(s) && !/^UPDATE organizations SET [^W]*WHERE/.test(s.replace(/past_due_since[^,]*,?/g, "")) ) {
      throw undefinedColumn;
    }
    if (/^SELECT plan/.test(s)) {
      return { rows: [{
        plan: "pro", subscription_status: "active", stripe_customer_id: "cus_1", stripe_subscription_id: "sub_1",
        trial_ends_at: null, trial_consumed_at: null, trial_started_at: null,
        current_period_end: null, cancel_at_period_end: false, cancel_at: null, past_due_since: null,
        addons: {}, pending_plan: null, pending_plan_date: null, owner_email: "o@x.co", owner_first_name: "O",
        name: "Org", is_internal_qa: false, created_at: new Date("2026-01-01"),
      }], rowCount: 1 };
    }
    return { rows: [], rowCount: 1 };
  }),
  release: vi.fn(),
};

vi.mock("@workspace/db", () => ({ pool: { connect: vi.fn(async () => client), query: vi.fn(async () => ({ rows: [], rowCount: 0 })) } }));
vi.mock("../lib/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("./org-settings.js", () => ({ loadOrgSettings: vi.fn(async () => null), saveOrgSettings: vi.fn(async () => undefined) }));

const ORG = "0d9e2f6a-1b3c-4d5e-8f70-123456789abc";

beforeEach(() => { queries.length = 0; missingColumns = true; client.query.mockClear(); });

describe("loadOrgData — colonnes de facturation absentes", () => {
  it("relit sans les colonnes absentes : valeurs neutres, jamais d'echec", async () => {
    const { loadOrgData } = await import("./org-data.js");
    const d = await loadOrgData(ORG);
    expect(d).not.toBeNull();
    expect(d!.plan).toBe("pro");
    expect(d!.currentPeriodEnd).toBeNull();
    expect(d!.cancelAtPeriodEnd).toBe(false);
    expect(d!.pastDueSince).toBeNull();
    // 1 tentative complete (echec 42703) puis 1 lecture degradee
    expect(queries.filter(q => /^SELECT plan/.test(q.sql))).toHaveLength(2);
    expect(queries.at(-1)!.sql).toContain("NULL::timestamptz AS past_due_since");
  });

  it("colonnes presentes : une seule lecture, valeurs reelles", async () => {
    missingColumns = false;
    const { loadOrgData } = await import("./org-data.js");
    await loadOrgData(ORG);
    expect(queries.filter(q => /^SELECT plan/.test(q.sql))).toHaveLength(1);
  });
});

describe("persistOrgData — colonnes de facturation absentes", () => {
  it("rejoue l'ecriture sans les colonnes optionnelles, parametres renumerotes, le reste est ecrit", async () => {
    const { persistOrgData } = await import("./org-data.js");
    await persistOrgData(ORG, {
      plan: "pro", subscriptionStatus: "past_due", stripeSubscriptionId: "sub_9",
      currentPeriodEnd: "2026-12-01T00:00:00.000Z", cancelAtPeriodEnd: true, cancelAt: "2026-12-01T00:00:00.000Z",
    });
    const updates = queries.filter(q => /^UPDATE organizations SET/.test(q.sql));
    expect(updates.length).toBeGreaterThanOrEqual(2);
    const last = updates.at(-1)!;
    expect(last.sql).not.toMatch(/current_period_end|cancel_at|past_due_since/);
    expect(last.sql).toContain("plan = $2");
    expect(last.sql).toContain("subscription_status = $3");
    expect(last.sql).toContain("stripe_subscription_id = $4");
    expect(last.params).toEqual([ORG, "pro", "past_due", "sub_9"]);
  });
});
