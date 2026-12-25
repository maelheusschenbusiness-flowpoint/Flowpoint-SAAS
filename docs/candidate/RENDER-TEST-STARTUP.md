# Déploiement TEST : contrat PostgreSQL rétabli (#644)

La candidate doit démarrer sur **flowpoint-test-fra**, avec les variables PostgreSQL séparées existantes (`PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD`, `PGDATABASE`) ou l'URL complète TEST existante. Ne copier aucun secret depuis la production. Une URL existante prime ; une URL présente mais erronée n'est jamais masquée. TLS vérifié avec la CA Supabase ; dans TEST, aucune option de connexion dans l'URL ne peut écraser les options du pool. Le pool a un défaut de 6 en TEST (20 en production pour préserver Flowpoint), configurable par PG_POOL_MAX.

La garde vérifie le projet TEST à partir de l'empreinte déjà versionnée sur Test-Replit, et les déclarations DB_HOTE_ATTENDU / DB_UTILISATEUR_ATTENDU. L'identité effective du client du pool est attestée avant toute écriture ; seuls statuts / empreintes sortent en journal. Confirmer que ces gardes existent, jamais remplacer leur valeur à l'aveugle. Le service refuse une clé LIVE, l'activation de la 034 ou le mode enforce.

## Déploiement de certification
- Avant déploiement : sauvegarder la base de TEST, noter branche/commit/commandes actuels, désactiver l'auto-déploiement. NODE_ENV=test, STRIPE_TEST_MODE=true, FP_RECONCILE_MIGRATIONS=apply, PAID_ACCESS_MODE=report. Laisser FP_RECONCILE_OWNER_EMAIL_UNIQUE absent.
- Exécuter explicitement le lanceur de migrations **sur la base TEST attestée**, avant de démarrer le service. Si Render permet une commande Pre-Deploy : `cd artifacts/api-server && node --enable-source-maps ./dist/migrate.mjs`, puis conserver le Start Command historique `cd artifacts/api-server && pnpm run start`. Sinon, **uniquement pendant la certification sur flowpoint-test-fra**, Start Command temporaire : `cd artifacts/api-server && node --enable-source-maps ./dist/migrate.mjs && pnpm run start`. Ne pas configurer les deux. Lancer la migration seulement après sauvegarde et autorisation TEST.
- En l'absence des migrations obligatoires 029–033, 035 et 036 enregistrées avec checksum, le démarrage TEST échoue avant DDL. La 034 reste dormante.
- Vérifier les logs : `DB TEST attestation` PASS, `DB TEST migrations: required reconciliation ledger complete`. L'API santé et version doivent servir le SHA validé, Stripe doit servir pk_test_, puis vérifier le catalogue. Le protocole original reste applicable.

## Retour
Restaurer la branche Test-Replit, toutes les commandes/variables d'origine et redéployer lorsque la certification est terminée. Les migrations additives ne sont pas annulées par le retour de branche. Aucune modification du service flowpoint-main-fra.
