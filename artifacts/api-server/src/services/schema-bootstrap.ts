/**
 * schema-bootstrap — tables et colonnes que l'application cree historiquement a son DEMARRAGE
 * (src/index.ts), regroupees pour que `pnpm run migrate` produise le schema CANONIQUE complet.
 *
 * Avant ce module, `users`, `organization_members`, `org_member_permissions`, les tables agent IA,
 * CRM, comportement/CRO, GBP, etc. n'existaient qu'apres le premier demarrage du serveur : une base
 * vierge construite par `pnpm run migrate` (comme en CI) etait donc INCOMPLETE, et les suites de tests
 * ne passaient qu'avec des fixtures locales masquant l'ecart. Toutes les etapes ci-dessous sont
 * idempotentes (`IF NOT EXISTS`, gardes) et strictement additives : en production elles sont deja
 * appliquees par le demarrage, les rejouer ne change rien.
 */
import { pool } from "@workspace/db";
import { initDataTables } from "./init-data-tables.js";
import { ensureAiUsageOutboxTable } from "./ai-engine.js";
import { initPhase1Users } from "./init-phase1-users.js";
import { initAgentTables } from "./init-agent-tables.js";
import { initBehavioralCroTables } from "./init-behavioral-cro-tables.js";
import { initCrmTables } from "./init-crm-tables.js";
import { initGbpPostingTables } from "./init-gbp-posting-tables.js";
import { initMarketIntelTables } from "./init-market-intel-tables.js";
import { initContentStrategistTables } from "./init-content-strategist-tables.js";
import { ensureOrganizationsTenantPolicy } from "./init-organizations-rls-policy.js";
import { ensureUsersTenantPolicy } from "./init-users-rls-policy.js";
import { ensureRlsCoveragePolicies } from "./init-rls-coverage-policies.js";
import { ensureCompetitorMapResultsTenantPolicies } from "./init-competitor-map-results-rls-policy.js";
import { ensureActivityLogsTenantPolicies } from "./init-activity-logs-rls-policy.js";
import { ensureBsOwnershipSchema } from "./init-bs-ownership.js";
import { ensureCheckoutPostTokensSchema } from "./init-checkout-post-tokens.js";

export interface SchemaBootstrapStep { name: string; run: () => Promise<unknown> }

/** Etapes de creation de tables (ordre = ordre du demarrage complet de index.ts). */
export function tableBootstrapSteps(): SchemaBootstrapStep[] {
  return [
    { name: "phase1-users (users, organization_members, org_member_permissions)", run: initPhase1Users },
    { name: "init-behavioral-cro-tables", run: initBehavioralCroTables },
    { name: "init-crm-tables", run: initCrmTables },
    { name: "init-gbp-posting-tables", run: initGbpPostingTables },
    { name: "init-market-intel-tables", run: initMarketIntelTables },
    { name: "init-content-strategist-tables", run: initContentStrategistTables },
    { name: "init-agent-tables", run: initAgentTables },
    { name: "ai_usage_pending_writes (outbox IA)", run: ensureAiUsageOutboxTable },
    {
      name: "checkout_post_tokens + bs_monitor_ownership",
      run: async () => {
        const client = await pool.connect();
        try {
          await ensureCheckoutPostTokensSchema(client);
          await ensureBsOwnershipSchema(client);
        } finally { client.release(); }
      },
    },
  ];
}

/** Politiques d'isolation poseés par le demarrage : a rejouer une fois toutes les tables creees. */
export function policyBootstrapSteps(): SchemaBootstrapStep[] {
  return [
    { name: "organizations tenant policy", run: () => ensureOrganizationsTenantPolicy(pool) },
    { name: "users tenant policy", run: () => ensureUsersTenantPolicy(pool) },
    // `migrate` ne retire jamais d'objet de production (garde prod-schema-compat-db) : le durcissement qui
    // SUPPRIME sellers_app_user_all / seller_commissions_app_user_all reste applique par le demarrage.
    { name: "rls coverage policies (sans suppression)", run: () => ensureRlsCoveragePolicies(pool, { keepExistingPolicies: true }) },
    { name: "competitor_map_results policies", run: () => ensureCompetitorMapResultsTenantPolicies(pool) },
    { name: "activity_logs policies", run: () => ensureActivityLogsTenantPolicies(pool) },
  ];
}

/**
 * Derniere passe (apres la passe RLS generique et les politiques) : initDataTables est rejoue a chaque demarrage ;
 * il complete des colonnes (keywords...) et rend aux tables a acces pool leur etat NO FORCE RLS. Place en dernier,
 * l'etat final est le meme a chaque execution de `migrate` (idempotence) et identique a celui d'un premier boot.
 */
export function bootParitySteps(): SchemaBootstrapStep[] {
  return [{ name: "init-data-tables (passe 2, parite demarrage)", run: initDataTables }];
}

export async function runSteps(steps: SchemaBootstrapStep[], log: (l: string) => void = console.log): Promise<void> {
  for (const s of steps) {
    try { await s.run(); log(`  ✓ ${s.name}`); }
    catch (err) { throw new Error(`${s.name}: ${err instanceof Error ? err.message : String(err)}`); }
  }
}
