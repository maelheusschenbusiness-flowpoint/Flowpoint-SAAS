-- 035_pending_signups_language.sql
--
-- Demande par la PR #638 (nouveau parcours d'inscription a quatre champs : prenom, nom, e-mail, langue).
-- Langue choisie a l'inscription, conservee jusqu'a l'activation du compte (e-mails localises). NULL pour toute
-- inscription anterieure : le code retombe alors sur la langue par defaut (anglais pour les NOUVEAUX comptes ;
-- les comptes existants gardent leur langue actuelle, inchangee).
-- ADDITIVE, IDEMPOTENTE, SANS PERTE : ADD COLUMN ... NULL sans defaut = metadata seule (pas de reecriture),
-- ACCESS EXCLUSIVE bref. No-op si la table est absente.
-- RETOUR ARRIERE : rollback/035_pending_signups_language.down.sql

DO $$
BEGIN
  IF to_regclass('public.pending_signups') IS NULL THEN
    RAISE NOTICE '035: pending_signups absente : rien a faire';
    RETURN;
  END IF;
  ALTER TABLE public.pending_signups ADD COLUMN IF NOT EXISTS language TEXT NULL;
END $$;
