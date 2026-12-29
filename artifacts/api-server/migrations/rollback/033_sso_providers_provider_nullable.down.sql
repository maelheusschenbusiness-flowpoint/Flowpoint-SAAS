-- Retour arriere de 033 : NO-OP volontaire. Remettre NOT NULL sur sso_providers.provider casserait la
-- creation de fournisseurs SSO (le code ne renseigne pas la colonne) et echouerait si des NULL existent.
-- Ce script ne retire que la trace du registre.
-- Usage : psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -f 033_..._down.sql
DELETE FROM public.schema_migrations WHERE migration_id = 'reconcile-033-sso-providers-provider-nullable';
