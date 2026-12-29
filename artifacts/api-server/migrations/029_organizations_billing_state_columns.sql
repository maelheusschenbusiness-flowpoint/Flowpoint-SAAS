-- 029_organizations_billing_state_columns.sql
--
-- Reprend (sous un numero libre) les migrations Test-Replit 020, 021 et 023 :
--   020 last_subscription_event_at : filigrane d'ordonnancement des evenements Stripe
--       (un customer.subscription.updated ancien relivre ne doit pas ecraser un etat recent) ;
--   021 current_period_end + colonnes lues par loadOrgData() ;
--   023 cancel_at_period_end / cancel_at : annulation programmee.
--
-- ADDITIVE, IDEMPOTENTE, SANS PERTE : uniquement des ADD COLUMN IF NOT EXISTS, sans reecriture de ligne.
--   * En production current_period_end et cancel_at_period_end existent deja : ces lignes sont des no-op.
--   * Valeurs par defaut metadata-only (PostgreSQL >= 11) : pas de reecriture de table.
--   * Verrou : ACCESS EXCLUSIVE tres bref sur organizations (lock_timeout 5 s pose par le runner).
-- RETOUR ARRIERE : rollback/029_organizations_billing_state_columns.down.sql

ALTER TABLE organizations ADD COLUMN IF NOT EXISTS last_subscription_event_at TIMESTAMPTZ;
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS current_period_end         TIMESTAMPTZ;
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS cancel_at_period_end       BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS cancel_at                  TIMESTAMPTZ;
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS addons                     JSONB;
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS pending_plan               TEXT;
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS pending_plan_date          TIMESTAMPTZ;
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS owner_first_name           TEXT;
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS owner_last_name            TEXT;
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS website                    TEXT;
