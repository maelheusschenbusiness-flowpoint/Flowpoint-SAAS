-- 033_sso_providers_provider_nullable.sql
--
-- Reprend Test-Replit 022. Un sso_providers issu de l'ancien 002_dashboard_tables.sql porte
-- `provider TEXT NOT NULL`, que sso-service.ts ne renseigne pas : toute creation de fournisseur SSO
-- echoue (23502). La colonne et ses donnees sont CONSERVEES : seule la contrainte NOT NULL est levee.
-- No-op si la table ou la colonne est absente, ou si la colonne est deja nullable (cas general en
-- production : le schema vient de init-data-tables.ts, sans colonne `provider`).
-- Verrou : ACCESS EXCLUSIVE bref (changement de catalogue uniquement).
-- RETOUR ARRIERE : rollback/033_sso_providers_provider_nullable.down.sql

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'sso_providers'
       AND column_name = 'provider' AND is_nullable = 'NO'
  ) THEN
    ALTER TABLE public.sso_providers ALTER COLUMN provider DROP NOT NULL;
  END IF;
END $$;
