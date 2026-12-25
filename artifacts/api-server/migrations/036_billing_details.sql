-- 036_billing_details.sql
--
-- Collecte des informations de facturation A L'ETAPE DE PAIEMENT (Address Element + numero de TVA), jamais dans le
-- formulaire d'inscription a quatre champs (prenom, nom, e-mail, langue) : voir docs/portage-lot4/CONTRAT-DONNEES-FACTURATION.md.
--   pending_signups.billing_details : saisie validee cote serveur, conservee jusqu'a l'activation du compte, reprise
--                                     pour creer / completer le Customer Stripe (adresse, nom de facturation, Tax ID) ;
--   organizations.billing_details   : copie persistante (societe facultative, adresse, pays, numero de TVA + type).
-- Format JSON : { company?, line1, line2?, city, state?, postal_code, country, taxId?: { type, value }, updatedAt }.
-- ADDITIVE, IDEMPOTENTE, SANS PERTE : ADD COLUMN ... JSONB NULL sans defaut = metadata seule (pas de reecriture de
-- table), ACCESS EXCLUSIVE bref (lock_timeout pose par le runner). No-op si une table est absente.
-- Les colonnes existantes (company_name, address, city, postal_code, country, vat de pending_signups ; vat, postal_code
-- de organizations) restent alimentees comme avant : aucune lecture existante n'est modifiee.
-- RETOUR ARRIERE : rollback/036_billing_details.down.sql

DO $$
BEGIN
  IF to_regclass('public.pending_signups') IS NOT NULL THEN
    ALTER TABLE public.pending_signups ADD COLUMN IF NOT EXISTS billing_details JSONB NULL;
  ELSE
    RAISE NOTICE '036: pending_signups absente : rien a faire pour cette table';
  END IF;
  IF to_regclass('public.organizations') IS NOT NULL THEN
    ALTER TABLE public.organizations ADD COLUMN IF NOT EXISTS billing_details JSONB NULL;
  ELSE
    RAISE NOTICE '036: organizations absente : rien a faire pour cette table';
  END IF;
END $$;
