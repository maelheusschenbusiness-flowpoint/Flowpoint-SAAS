-- 034_organizations_owner_email_unique.sql   (@fp:no-transaction)
--
-- Reprend Test-Replit 025 (A-06 : « un e-mail = une organisation »). Le correctif applicatif
-- (verrou advisory + reutilisation de l'organisation) empeche de NOUVEAUX doublons ; cet index en fait
-- une garantie de la base.
--
-- Index PARTIEL, insensible a la casse, hors organisations supprimees, NULL et '' :
--   (lower(owner_email)) WHERE owner_email IS NOT NULL AND owner_email <> '' AND status IS DISTINCT FROM 'deleted'
-- Meme nom et meme expression que Test-Replit 025 : le code porte (ON CONFLICT / 23505) reste valable.
--
-- CONCURRENTLY : ce fichier ne contient QU'UNE instruction, executee HORS transaction par le runner
-- (src/services/reconcile-migrations.ts), qui fait avant :
--   1. pre-controle des doublons (lecture seule) : S'IL EN EXISTE, la migration S'ARRETE avec un message
--      clair (groupes + tailles, jamais d'e-mail en clair dans les journaux) ; RIEN n'est cree, modifie
--      ni supprime ; traiter les doublons a la main puis relancer ;
--   2. un index INVALIDE laisse par une construction CONCURRENTLY interrompue est supprime (DROP INDEX
--      CONCURRENTLY) avant recreation ; apres creation, indisvalid est verifie.
-- Si une ecriture concurrente cree un doublon pendant la construction, PostgreSQL echoue (23505) : le
-- runner supprime l'index invalide et signale l'echec ; relancer.
-- Verrous : CONCURRENTLY ne bloque NI lectures NI ecritures (verrou SHARE UPDATE EXCLUSIVE ; deux
-- passes de table). Sur quelques milliers d'organisations : < 1 s.
-- ORDRE CONSEILLE : appliquer APRES le deploiement du code qui gere 23505 sur l'insertion d'organisation
-- (lots 3/4) ; avec le code actuel, une course d'inscription produirait une erreur au lieu d'un doublon.
-- RETOUR ARRIERE : rollback/034_organizations_owner_email_unique.down.sql (aucune donnee touchee).

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS organizations_owner_email_active_uniq
    ON organizations (lower(owner_email))
 WHERE owner_email IS NOT NULL
   AND owner_email <> ''
   AND status IS DISTINCT FROM 'deleted';
