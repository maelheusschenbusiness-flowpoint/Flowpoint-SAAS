-- 031_ai_credit_refunds.sql
--
-- Reprend Test-Replit 027 : journal d'audit des remboursements de credits IA (refund_adjustment),
-- cumulatif par achat, cle = identifiant de remboursement Stripe (idempotence).
-- Table ABSENTE en production : creation pure, aucune donnee existante concernee.
--
-- Prerequis : organizations.id de type UUID (cas de la production) ; sinon la FK echoue (SQLSTATE
-- 42804) et la migration est refusee proprement, sans rien modifier (transaction).
-- RLS : ENABLE + FORCE + 4 politiques tenant_* (org_id::text = GUC). FORCE est pose ici parce que le
-- durcissement RLS de migrate.ts (init-rls-migration) le pose de toute facon sur toutes les tables a RLS :
-- l'etat final est ainsi identique des la premiere application (idempotence). Le serveur accede par un role
-- BYPASSRLS, que FORCE n'affecte pas. Pas de donnee personnelle (identifiants Stripe, montants).
-- Verrou : aucun verrou prolonge (nouvelle table ; SHARE ROW EXCLUSIVE bref sur organizations pour la FK).
-- RETOUR ARRIERE : rollback/031_ai_credit_refunds.down.sql (destructif, garde-fous).

CREATE TABLE IF NOT EXISTS ai_credit_refunds (
  refund_id                  TEXT PRIMARY KEY,
  purchase_id                TEXT NOT NULL,
  org_id                     UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  payment_intent             TEXT,
  charge_id                  TEXT,
  refund_amount_cents        BIGINT NOT NULL,
  status                     TEXT NOT NULL,
  refund_status              TEXT,
  kind                       TEXT NOT NULL DEFAULT 'refund_adjustment',
  credits_target             INTEGER NOT NULL DEFAULT 0,
  credits_removed            INTEGER NOT NULL DEFAULT 0,
  credits_shortfall          INTEGER NOT NULL DEFAULT 0,
  cumulative_refunded_cents  BIGINT NOT NULL DEFAULT 0,
  cumulative_credits_removed INTEGER NOT NULL DEFAULT 0,
  livemode                   BOOLEAN,
  created_at                 TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at                 TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_ai_credit_refunds_purchase ON ai_credit_refunds(purchase_id);
CREATE INDEX IF NOT EXISTS idx_ai_credit_refunds_org      ON ai_credit_refunds(org_id, created_at DESC);

ALTER TABLE ai_credit_refunds ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_credit_refunds FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='ai_credit_refunds' AND policyname='tenant_select') THEN
    CREATE POLICY tenant_select ON ai_credit_refunds FOR SELECT
      USING (org_id::text = (SELECT current_setting('app.current_org_id', true)));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='ai_credit_refunds' AND policyname='tenant_insert') THEN
    CREATE POLICY tenant_insert ON ai_credit_refunds FOR INSERT
      WITH CHECK (org_id::text = (SELECT current_setting('app.current_org_id', true)));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='ai_credit_refunds' AND policyname='tenant_update') THEN
    CREATE POLICY tenant_update ON ai_credit_refunds FOR UPDATE
      USING (org_id::text = (SELECT current_setting('app.current_org_id', true)));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='ai_credit_refunds' AND policyname='tenant_delete') THEN
    CREATE POLICY tenant_delete ON ai_credit_refunds FOR DELETE
      USING (org_id::text = (SELECT current_setting('app.current_org_id', true)));
  END IF;
END $$;
