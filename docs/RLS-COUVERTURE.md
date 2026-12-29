# RLS PostgreSQL — couverture des politiques et isolement entre organisations

Branche `claude/rls-coverage` (base : `claude/rls-organizations-policy`). Aucun privilège ni aucune donnée de production n'ont été touchés : tout ce qui suit est mesuré sur une base PostgreSQL 16 locale migrée comme la CI, puis démarrée avec le serveur (initialisations de démarrage).

## 1. Audit de couverture rejouable

`artifacts/api-server/tools/rls-coverage.mjs` — lecture seule (transaction `READ ONLY`, catalogues uniquement), utilisable sur n'importe quelle base avec une URL fournie par le propriétaire (TEST ou production : **ne jamais l'exécuter sans son accord**).

```
DATABASE_URL=postgresql://... node tools/rls-coverage.mjs [--json] [--strict]
```

Classes : `ORG_OK` (org_id/organization_id + RLS + SELECT/INSERT/UPDATE/DELETE couverts par `COALESCE(org_id,'default') = current_setting('app.current_org_id', true)` — USING / WITH CHECK identiques, aucune politique permissive étrangère pour `app_user`), `SPECIAL` (cas documentés : organizations, organization_members, agency_customer_portals, users), `BACKEND_ONLY` (deny-all voulu), `ORG_DEFECT`, `GAP_NO_POLICY`, `GAP_NO_RLS`, `GAP_NO_ORG` (écarts). FORCE est rapporté mais non exigé : `app_user` n'est pas propriétaire, la RLS s'applique à lui sans FORCE.

### Chiffres (base locale : 146 tables publiques après migrations + démarrage)

| | Avant | Après |
|---|---|---|
| Tables publiques | 146 | 146 |
| RLS activée | 142 | 146 |
| FORCE | 90 | 90 |
| Tables avec org_id / organization_id | 137 | 137 |
| `ORG_OK` (4 politiques tenant correctes) | 129 | 134 |
| `SPECIAL` | 3 | 4 |
| `BACKEND_ONLY` (fermées volontairement) | 7 | 8 |
| **Écarts** | **7 (+2 tables créées paresseuses, voir ci-dessous)** | **0** |

Écarts « avant » : `behavior_nonces`, `behavior_site_tokens`, `crm_field_mappings` (RLS désactivée) ; `google_product_connections` (INSERT `WITH CHECK (true)` : insertion inter-organisations possible) ; `seller_commissions` / `sellers` (`FOR ALL TO app_user USING (true)`) ; `ai_recommendations` (politique ALL sur le GUC `app.org_id`, jamais positionné) ; `users` (RLS inactive en local, sans politique `app_user`). Deux tables créées paresseusement à l'usage, absentes d'une base fraîche, avaient le même défaut de GUC : **`usage_events`** (compteurs de quota `pdf_export` : lus à 0 sous `app_user`, donc quota contournable) et `ai_usage_pending_writes`.

Comparaison avec les constats de production (lecture seule du coordinateur : 155 tables, 154 RLS) : les écarts « commande manquante » (`billing_events` SELECT seul, `local_seo_ranking_history` sans UPDATE, `member_activity_days`, `user_activity_days`) et « aucune politique » (`activity_logs`, `competitor_map_results`) n'existent pas sur la base locale (les migrations créent les 4 politiques) : ils proviennent d'un historique de création différent en production. Le correctif les traite quand même (commande manquante uniquement, voir §3). `sso_saml_cache` (RLS désactivée en production) est activée deny-all. Les 9 tables présentes en production et absentes en local (155 − 146) ne sont pas auditées ici : **relancer le script en lecture seule sur TEST/production pour les couvrir**.

## 2. Découverte empirique (tables réellement touchées sous `app_user`)

`withOrgDbClient` instrumenté temporairement (patch NON commité, journal des requêtes exécutées après `SET LOCAL ROLE app_user`), suite complète `--no-file-parallelism` : 269 fichiers passés, 3598 tests passés. 876 requêtes sous `app_user`, 24 tables : monitors, monitor_checks, monitor_incidents, ai_operation_leases, automation_integrations, notifications, team_files, ai_usage_logs, **organizations**, ai_monthly_usage, ai_credit_purchases, user_prefs, user_activity_days, org_addons, audits, reports, tracked_keywords, **usage_events**, gsc_keyword_data, gsc_page_data, content_strategies, org_settings.

Limite : la majorité des routes sont testées avec `@workspace/db` simulé, donc ce plancher n'est PAS exhaustif. Il a été complété par une lecture du code (appels `req.orgDb` / `withOrgDb` contre `pool.query` / `pool.connect`) pour chaque table en écart :
- lues/écrites sous `app_user` : `organizations` (corrigé dans la branche de base), `users` (jointure `users u ON u.email = organizations.owner_email` dans `routes/team.ts` et `team-messages.ts` : tombait sur NULL avec RLS active sans politique), `usage_events`, `behavior_site_tokens` (authentifié, filtré par org_id), `crm_field_mappings` ;
- chemin privilégié uniquement (pool) : sellers, seller_commissions, seller_financial_ledger, billing_events, activity_logs, competitor_map_results, local_seo_ranking_history, member_activity_days, sso_saml_cache, behavior_nonces, funnel_events, magic_link_tokens, pending_signups, checkout_post_tokens, ai_usage_pending_writes, schema_migrations.

## 3. Corrections (`services/init-rls-coverage-policies.ts`)

Idempotent, non fatal, appelé au démarrage après `ensureOrganizationsTenantPolicy` (même style). Jamais de `USING (true)`.
1. Commande manquante uniquement → politique `tenant_<cmd>` (billing_events, local_seo_ranking_history, member_activity_days, user_activity_days, activity_logs, competitor_map_results, crm_field_mappings, behavior_site_tokens).
2. RLS activée puis 4 politiques tenant : `crm_field_mappings`, `behavior_site_tokens` (les lectures pré-authentification par `token_hash` passent par `pool`).
3. `google_product_connections` : `tenant_insert` resserrée (était `WITH CHECK (true)`).
4. `users` : RLS activée si inactive ; `tenant_select_org_users` (posée par `init-users-rls-policy.ts` ; SELECT pour `app_user` limité au propriétaire et aux membres de l'organisation courante, ligne du propriétaire de l'organisation courante).
5. `behavior_nonces`, `sso_saml_cache`, `users` : RLS sans politique pour `app_user` (deny-all ; le pool propriétaire contourne).
6. `sellers` / `seller_commissions` : suppression des politiques `USING (true)` pour `app_user` (accès par pool uniquement) ; leur création est retirée de `init-data-tables.ts`.
7. `usage_events`, `ai_recommendations`, `ai_usage_pending_writes` : `ALTER POLICY` vers `app.current_org_id` ; sources de création corrigées (`usage-events.ts`, `ai-engine.ts`, `init-ai-migration.ts`).

Rollback : chaque correction est une politique supprimable (`DROP POLICY`), `ALTER TABLE ... DISABLE ROW LEVEL SECURITY` pour les tables dont la RLS a été activée, ou `CREATE POLICY ... USING (true)` pour rétablir l'ancien état vendeur. Aucun effet tant que l'application se connecte avec un rôle contournant la RLS.

## 4. Tests

- `services/rls-isolation-generic-db.test.ts` (base réelle, `withOrgDb` réel) : pour **136/136 tables org-scopées** (3 valeurs par défaut CHECK surchargées à la main : sla_targets, seller_financial_ledger, org_member_permissions), lignes A et B créées via le rôle privilégié (`session_replication_role = replica`, nettoyées ensuite) puis : A voit A seul ; SELECT/UPDATE/DELETE visant B → 0 ; INSERT org B → 42501 ; UPDATE A→B → 42501 ; ses propres lignes restent modifiables/supprimables ; sans GUC → 0 ligne et 42501 ; 15 GUC forgés (apostrophes/SQL, `RESET ROLE`, vide, espace, casse, 20 000 caractères, org inexistante, `default`) → 0 ligne ; valeur malveillante en paramètre inerte ; `set_config(..., false)` posé par un appelant n'affecte pas la transaction suivante ; 60 transactions concurrentes entrelacées (A, B, forgé, inexistante) sans contamination, et connexions du pool saines après coup ; garde de couverture (zéro écart) ; tentatives croisées nommées sur les 12 tables critiques + `organizations` + `users`.
- `services/init-rls-coverage-policies-db.test.ts` : reproduit chaque défaut, vérifie la réparation sous `app_user` (quota `usage_events` lu à 0 avant, correct après) et l'idempotence.

## 5. Limites (ce que cela ne prouve pas)

- La RLS protège contre un oubli de filtre applicatif, pas contre une **injection SQL** : un appelant qui exécute du SQL arbitraire dans la transaction peut `SET LOCAL app.current_org_id` ou `RESET ROLE`. Le GUC est posé par le serveur avec échappement ; les requêtes sont paramétrées.
- Le test générique prouve le modèle (4 commandes, sans contexte, GUC forgé) ligne à ligne mais pas la **sémantique métier** : jointures, vues, fonctions `SECURITY DEFINER`, tables sans `org_id` accédées par des utilisateurs (users limité au propriétaire ; organization_members/organizations testées à part).
- L'org `default` (ou `org_id` NULL) est un contexte légitime hérité : `COALESCE(org_id,'default')` donne accès aux lignes legacy `default` pour le GUC `default`. Non testé comme fuite.
- Les chemins privilégiés (`pool`) contournent la RLS par construction : workers, cron, webhooks Stripe, admin, démarrage (voir §2) ; leur filtrage par `org_id` reste applicatif.
- Base locale 146 tables ≠ production 155 : le script doit être rejoué en lecture seule sur TEST/production pour confirmer. Couverture empirique de la suite limitée par les mocks (§2).
