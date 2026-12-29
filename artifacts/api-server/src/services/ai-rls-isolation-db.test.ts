/**
 * Isolation RLS du lot « IA » — tests sur base REELLE, sous le role restreint `app_user`.
 *
 * Perimetre : routes/ai.ts (historique, config, propositions, contexte), services/ai-prefs.ts,
 * services/ai-economy.ts, services/ai-engine.ts (file d'usage `ai_usage_pending_writes`, alertes).
 *
 * Pour chaque table touchee : l'organisation A voit / ecrit ses lignes ; l'organisation B ne les voit pas,
 * ne les modifie pas, ne les supprime pas, n'en insere pas au nom de A (WITH CHECK) — y compris avec un
 * filtre `org_id = A` explicite (le filtre applicatif seul ne suffit pas a B). Sans contexte
 * d'organisation : zero ligne. Politique `ai_usage_pending_writes` : reproduction du defaut
 * (GUC `app.org_id` jamais positionne) puis correction.
 *
 * Ignores si `app_user` n'est pas utilisable (meme convention que organizations-rls-policy-db.test.ts).
 */
import { vi, describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "node:crypto";

vi.mock("@workspace/db", async (importOriginal) => importOriginal<typeof import("@workspace/db")>());
vi.mock("../lib/logger.js", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn(), fatal: vi.fn() },
}));
vi.mock("./store.js", () => ({
  store: { broadcast: vi.fn(), logActivity: vi.fn().mockResolvedValue(undefined), me: { plan: "standard", email: null, name: null } },
}));

import { pool, withOrgDb, type Queryable } from "@workspace/db";
import { initAgentTables } from "./init-agent-tables.js";
import { loadOrgAIPrefs } from "./ai-prefs.js";
import { loadOrgEconomyThresholds } from "./ai-economy.js";
import { processAiUsageOutboxOnce } from "./ai-engine.js";
import { ensureAiUsagePendingWritesPolicies } from "./init-ai-usage-pending-writes-rls-policy.js";

const A = randomUUID();
const B = randomUUID();
const ORGS = [A, B];

let roleUsable = false;

/** Executeur lie a une organisation, comme `req.orgDb` (une transaction courte par appel). */
const bound = (org: string): Queryable => ({
  query: ((text: string, values?: unknown[]) =>
    withOrgDb(org, (c) => (values !== undefined ? c.query(text, values) : c.query(text)))) as Queryable["query"],
});

/** Connexion sous `app_user` SANS contexte d'organisation (GUC absent). */
async function noContext<T>(fn: (c: import("pg").PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query("SET LOCAL ROLE app_user");
    const out = await fn(c);
    await c.query("ROLLBACK");
    return out;
  } finally { c.release(); }
}

async function expectDenied(p: Promise<unknown>): Promise<void> {
  await expect(p).rejects.toMatchObject({ code: "42501" });
}

beforeAll(async () => {
  const c = await pool.connect();
  try {
    const has = await c.query("SELECT 1 FROM pg_roles WHERE rolname = 'app_user'");
    if (has.rowCount === 0) await c.query("CREATE ROLE app_user NOLOGIN");
    try { await c.query("SET ROLE app_user"); await c.query("RESET ROLE"); roleUsable = true; } catch { roleUsable = false; }
  } finally { c.release(); }
  if (!roleUsable) return;

  await initAgentTables(); // ai_chat_history, ai_action_proposals, ai_action_logs + leurs politiques reelles
  await pool.query("GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO app_user");
  await pool.query(
    `INSERT INTO organizations (id, name, slug, owner_user_id, status, plan, owner_email)
     VALUES ($1,'RLS IA A',$3,'u','active','pro',$5), ($2,'RLS IA B',$4,'u','active','pro',$6)
     ON CONFLICT (id) DO NOTHING`,
    [A, B, `rls-ia-a-${A.slice(0, 8)}`, `rls-ia-b-${B.slice(0, 8)}`, `rls-ia-a-${A.slice(0, 8)}@example.test`, `rls-ia-b-${B.slice(0, 8)}@example.test`],
  );
  await pool.query(
    `INSERT INTO user_prefs (org_id, settings) VALUES
       ($1, $3::jsonb), ($2, $4::jsonb)
     ON CONFLICT (org_id) DO UPDATE SET settings = EXCLUDED.settings`,
    [A, B,
     JSON.stringify({ preferredProvider: "anthropic", aiIntensity: "Performant", aiEconomyThresholds: { optimizedAt: 11, economyAt: 22, criticalAt: 33, exhaustedAt: 100 } }),
     JSON.stringify({ preferredProvider: "gemini", aiIntensity: "Conservateur" })],
  );
});

afterAll(async () => {
  if (!roleUsable) return;
  await pool.query(`DELETE FROM ai_usage_pending_writes WHERE org_id = ANY($1::text[])`, [ORGS]).catch(() => {});
  await pool.query(`DELETE FROM ai_usage_logs WHERE org_id = ANY($1::uuid[])`, [ORGS]).catch(() => {});
  await pool.query(`DELETE FROM ai_monthly_usage WHERE org_id = ANY($1::uuid[])`, [ORGS]).catch(() => {});
  await pool.query(`DELETE FROM ai_chat_history WHERE org_id = ANY($1::text[])`, [ORGS]).catch(() => {});
  await pool.query(`DELETE FROM ai_action_proposals WHERE org_id = ANY($1::text[])`, [ORGS]).catch(() => {});
  await pool.query(`DELETE FROM user_prefs WHERE org_id = ANY($1::text[])`, [ORGS]).catch(() => {});
  await pool.query(`DELETE FROM organizations WHERE id = ANY($1::uuid[])`, [ORGS]).catch(() => {});
});

describe("ai-prefs / ai-economy (user_prefs) — lecture liee a l'organisation", () => {
  it("A lit ses preferences ; B ne lit pas celles de A meme avec org_id = A", async () => {
    if (!roleUsable) return;
    expect((await loadOrgAIPrefs(A, bound(A))).preferredProvider).toBe("anthropic");
    expect((await loadOrgAIPrefs(B, bound(B))).preferredProvider).toBe("gemini");
    // Tentative d'acces croise : executeur de B, identifiant de A -> valeurs par defaut, jamais celles de A.
    const cross = await loadOrgAIPrefs(A, bound(B));
    expect(cross.preferredProvider).toBeUndefined();
    expect(cross.aiIntensity).toBe("Équilibré");
  });

  it("seuils d'economie : A voit les siens ; B ne voit pas ceux de A", async () => {
    if (!roleUsable) return;
    expect((await loadOrgEconomyThresholds(A, bound(A))).optimizedAt).toBe(11);
    expect((await loadOrgEconomyThresholds(A, bound(B))).optimizedAt).not.toBe(11);
  });

  it("PATCH /ai/config : A ecrit ses preferences ; B ne peut pas ecraser celles de A", async () => {
    if (!roleUsable) return;
    const upsert = (org: string, settings: object) => bound(org).query(
      `INSERT INTO user_prefs (org_id, settings, updated_at) VALUES ($1,$2,NOW())
       ON CONFLICT (org_id) DO UPDATE SET settings=$2, updated_at=NOW()`,
      [A, JSON.stringify(settings)],
    );
    await expectDenied(upsert(B, { preferredProvider: "pirate" }));
    expect((await loadOrgAIPrefs(A, bound(A))).preferredProvider).toBe("anthropic");
    await upsert(A, { preferredProvider: "openai", aiIntensity: "Équilibré" });
    expect((await loadOrgAIPrefs(A, bound(A))).preferredProvider).toBe("openai");
  });

  it("sans contexte d'organisation : zero ligne", async () => {
    if (!roleUsable) return;
    const r = await noContext((c) => c.query("SELECT org_id FROM user_prefs WHERE org_id = ANY($1::text[])", [ORGS]));
    expect(r.rowCount).toBe(0);
  });
});

describe("routes/ai.ts — ai_chat_history / ai_action_proposals", () => {
  const ins = (org: string, owner: string, id: string) => bound(org).query(
    `INSERT INTO ai_chat_history (id, org_id, user_id, role, content, feature, model, tokens_used, conversation_id)
     VALUES ($1,$2,'u','user','secret-A','chat','m',1,'conv1')`, [id, owner]);

  it("A ecrit et relit son historique ; B ne le voit, ne le modifie, ne le supprime pas, n'en forge pas", async () => {
    if (!roleUsable) return;
    await ins(A, A, "ach_a1");
    const mine = await bound(A).query("SELECT id FROM ai_chat_history WHERE org_id = $1", [A]);
    expect(mine.rows.map((r) => r.id)).toEqual(["ach_a1"]);

    expect((await bound(B).query("SELECT id FROM ai_chat_history WHERE org_id = $1", [A])).rowCount).toBe(0);
    expect((await bound(B).query("UPDATE ai_chat_history SET content='pwn' WHERE org_id = $1", [A])).rowCount).toBe(0);
    expect((await bound(B).query("DELETE FROM ai_chat_history WHERE org_id = $1", [A])).rowCount).toBe(0);
    await expectDenied(ins(B, A, "ach_forged")); // B insere au nom de A : WITH CHECK
    const after = await pool.query("SELECT content FROM ai_chat_history WHERE id = 'ach_a1'");
    expect(after.rows[0].content).toBe("secret-A");
  });

  it("revendication d'une proposition (confirm) : A la reclame une fois ; B ne peut pas la reclamer", async () => {
    if (!roleUsable) return;
    await pool.query(
      `INSERT INTO ai_action_proposals (id, org_id, user_id, conversation_id, kind, payload, status, expires_at)
       VALUES ('aap_a1',$1,'u','conv1','pending_tool_call','{}','pending', NOW() + interval '10 minutes')`, [A]);
    const claim = (org: string) => bound(org).query(
      `UPDATE ai_action_proposals SET status='claimed'
       WHERE id=$1 AND org_id=$2 AND conversation_id=$3 AND kind='pending_tool_call' AND status='pending' AND expires_at > NOW()
       RETURNING id`, ["aap_a1", A, "conv1"]);
    expect((await claim(B)).rowCount).toBe(0);             // filtre applicatif = A, mais contexte = B
    expect((await claim(A)).rowCount).toBe(1);
    expect((await claim(A)).rowCount).toBe(0);             // deja reclamee : pas de double execution
    // Confirmation : UPDATE ... WHERE id AND org_id (defense en profondeur ajoutee)
    expect((await bound(B).query(`UPDATE ai_action_proposals SET status='confirmed' WHERE id=$1 AND org_id=$2`, ["aap_a1", A])).rowCount).toBe(0);
    expect((await bound(A).query(`UPDATE ai_action_proposals SET status='confirmed' WHERE id=$1 AND org_id=$2`, ["aap_a1", A])).rowCount).toBe(1);
  });

  it("sans contexte d'organisation : zero ligne (historique, propositions)", async () => {
    if (!roleUsable) return;
    const h = await noContext((c) => c.query("SELECT 1 FROM ai_chat_history WHERE org_id = ANY($1::text[])", [ORGS]));
    const p = await noContext((c) => c.query("SELECT 1 FROM ai_action_proposals WHERE org_id = ANY($1::text[])", [ORGS]));
    expect(h.rowCount).toBe(0);
    expect(p.rowCount).toBe(0);
  });

  it("pas de contamination entre connexions du pool : 60 requetes concurrentes A/B ne voient que leurs lignes", async () => {
    if (!roleUsable) return;
    await ins(B, B, "ach_b1");
    const jobs = Array.from({ length: 60 }, (_, i) => {
      const org = i % 2 === 0 ? A : B;
      return bound(org).query("SELECT org_id FROM ai_chat_history WHERE id IN ('ach_a1','ach_b1')")
        .then((r) => ({ org, seen: r.rows.map((x) => x.org_id as string) }));
    });
    for (const j of await Promise.all(jobs)) expect(j.seen).toEqual([j.org]);
  });
});

describe("ai_usage_pending_writes — politique RLS (defaut GUC app.org_id) et rejeu par le worker", () => {
  const enqueue = (org: string, owner: string, reqId: string, payload: object) => bound(org).query(
    `INSERT INTO ai_usage_pending_writes (id, request_id, org_id, payload) VALUES ($1,$2,$3,$4)`,
    [`aup_${reqId}`, reqId, owner, JSON.stringify(payload)]);

  it("reproduit le defaut : avec l'ancienne politique `org_isolation` (app.org_id), l'ecriture sous app_user est refusee", async () => {
    if (!roleUsable) return;
    await pool.query("DROP TABLE IF EXISTS ai_usage_pending_writes");
    await pool.query(`CREATE TABLE ai_usage_pending_writes (
      id TEXT PRIMARY KEY, request_id TEXT UNIQUE NOT NULL, org_id TEXT NOT NULL, payload JSONB NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT, next_retry_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    await pool.query("ALTER TABLE ai_usage_pending_writes ENABLE ROW LEVEL SECURITY");
    await pool.query("GRANT ALL ON ai_usage_pending_writes TO app_user");
    await pool.query(`CREATE POLICY org_isolation ON ai_usage_pending_writes USING (org_id = current_setting('app.org_id', true))`);
    await expectDenied(enqueue(A, A, "req_defect", {}));
  });

  it("apres correction : politiques tenant_* sur app.current_org_id, ancienne politique retiree, idempotent", async () => {
    if (!roleUsable) return;
    expect(await ensureAiUsagePendingWritesPolicies(pool)).toBe("created");
    const pol = await pool.query(
      "SELECT policyname FROM pg_policies WHERE schemaname='public' AND tablename='ai_usage_pending_writes' ORDER BY 1");
    expect(pol.rows.map((r) => r.policyname)).toEqual(["tenant_delete", "tenant_insert", "tenant_select", "tenant_update"]);
    expect(await ensureAiUsagePendingWritesPolicies(pool)).toBe("exists");

    await enqueue(A, A, "req_a_1", {});
    await enqueue(B, B, "req_b_1", {});
    expect((await bound(A).query("SELECT org_id FROM ai_usage_pending_writes")).rows.map((r) => r.org_id)).toEqual([A]);
    expect((await bound(B).query("SELECT org_id FROM ai_usage_pending_writes WHERE org_id = $1", [A])).rowCount).toBe(0);
    expect((await bound(B).query("DELETE FROM ai_usage_pending_writes WHERE org_id = $1", [A])).rowCount).toBe(0);
    await expectDenied(enqueue(B, A, "req_forged", {}));
    const none = await noContext((c) => c.query("SELECT 1 FROM ai_usage_pending_writes"));
    expect(none.rowCount).toBe(0);
  });

  it("le worker rejoue les lignes de A et de B (balayage prive) : usage trace dans la bonne organisation, lignes supprimees sous RLS", async () => {
    if (!roleUsable) return;
    const base = { feature: "chat", userId: "u", model: "claude-sonnet-4-5", provider: "anthropic", tokensIn: 100, tokensOut: 50, latencyMs: 5, success: true };
    await pool.query("DELETE FROM ai_usage_pending_writes");
    await enqueue(A, A, "req_replay_a", { ...base, orgId: A, requestId: "req_replay_a" });
    await enqueue(B, B, "req_replay_b", { ...base, orgId: B, requestId: "req_replay_b" });
    const recovered = await processAiUsageOutboxOnce();
    expect(recovered).toBe(2);
    expect((await pool.query("SELECT 1 FROM ai_usage_pending_writes")).rowCount).toBe(0);
    for (const [org, rid] of [[A, "req_replay_a"], [B, "req_replay_b"]] as const) {
      const r = await pool.query("SELECT org_id::text AS org_id FROM ai_usage_logs WHERE idempotency_key = $1", [rid]);
      expect(r.rows.map((x) => x.org_id)).toEqual([org]);
    }
  });

  it("ai_usage_logs / ai_monthly_usage : B ne voit rien de A", async () => {
    if (!roleUsable) return;
    expect((await bound(A).query("SELECT 1 FROM ai_usage_logs WHERE org_id = $1::uuid", [A])).rowCount).toBe(1);
    expect((await bound(B).query("SELECT 1 FROM ai_usage_logs WHERE org_id = $1::uuid", [A])).rowCount).toBe(0);
    expect((await bound(B).query("SELECT 1 FROM ai_monthly_usage WHERE org_id = $1::uuid", [A])).rowCount).toBe(0);
    expect((await bound(B).query("DELETE FROM ai_usage_logs WHERE org_id = $1::uuid", [A])).rowCount).toBe(0);
  });
});
