-- 030_organizations_past_due_since.sql
--
-- Reprend Test-Replit 028. Debut de l'episode past_due : la grace (PAST_DUE_GRACE_DAYS) se mesure
-- depuis cette date ; posee une fois par invoice.payment_failed, remise a NULL au retour actif.
--
-- SEUL ENDROIT QUI MODIFIE DES DONNEES (UPDATE ci-dessous) : les organisations DEJA past_due sans
-- horodatage recoivent NOW(), de sorte que leur grace demarre a l'application de la migration
-- (aucun client n'est bascule brutalement en lecture seule). Aucune autre colonne n'est touchee.
-- Le runner n'applique ce fichier qu'UNE fois (registre schema_migrations) : un rejeu ne repousse
-- donc jamais une grace deja en cours. Idempotent de toute facon (WHERE past_due_since IS NULL).
-- RETOUR ARRIERE : rollback/030_organizations_past_due_since.down.sql (perd les dates posees).

ALTER TABLE organizations ADD COLUMN IF NOT EXISTS past_due_since TIMESTAMPTZ;

UPDATE organizations
   SET past_due_since = NOW()
 WHERE subscription_status = 'past_due'
   AND past_due_since IS NULL;
