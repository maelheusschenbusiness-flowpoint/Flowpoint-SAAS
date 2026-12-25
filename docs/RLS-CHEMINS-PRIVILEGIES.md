# RLS — classification des acces directs, casses a l'activation, pools

Branche `claude/rls-paths` (base `claude/rls-organizations-policy`). Perimetre `artifacts/api-server/src` + `lib/db/src/index.ts`. Rien n'a ete execute ni modifie en production. Comptes = occurrences `grep` (hors tests), pas chemins d'execution.

## 1. Mecanismes

| Appel | Role apres `GRANT app_user TO postgres WITH SET TRUE` | RLS |
|---|---|---|
| `req.orgDb`, `withOrgDb`, `withOrgDbClient` | `BEGIN; SET LOCAL app.current_org_id; SET LOCAL ROLE app_user; ...; COMMIT` | appliquee |
| `pool.query`, `pool.connect`, Drizzle `db` | `postgres` (BYPASSRLS) | contournee |

Totaux : 61 fichiers utilisent `orgDb`/`withOrgDb` (324 occ.) ; 118 fichiers utilisent `pool.query` (552) / `pool.connect` (253) / Drizzle (31). L'identifiant d'organisation vient exclusivement de `orgContext.ts` (session verifiee ou cle API) — prouve section 5.

## 2. Classification (A = doit etre sous RLS, B = privilegie legitime, C = injustifie a migrer)

### Classe B — privilegie LEGITIME (justification)
| Fichiers | Fonction | Justification / moindre privilege |
|---|---|---|
| `index.ts`, `migrate.ts`, `services/init-*.ts`, `canonical-system-seeds.ts`, `services/init-rls-*.ts` | DDL, `ENABLE/FORCE RLS`, seeds, sondes de role | DDL impossible sous `app_user` ; hors requete utilisateur |
| `middlewares/orgContext.ts` (resolution cle API `user_prefs`), `services/sessions.ts`, `routes/auth.ts`, `services/sso-service.ts`, `saml-sso.ts`, `behavioral-session-auth.ts` | authentification AVANT contexte d'organisation | l'organisation n'est pas encore connue ; lecture par jeton/e-mail |
| `routes/stripe-webhook.ts` → `services/org-data.ts`(`findOrgByStripeCustomer`), `billing-service`, `ensure-stripe-customer`, `reactivate-subscription`, `lib/conversion-outbox.ts`, `funnel-events.ts`, `seller-*` | webhooks Stripe (signature verifiee), tunnel public, ledger vendeurs | organisation deduite de la charge signee ; tables backend-only sans politique (`funnel_events`, `pending_signups`, `checkout_*`, `seller_*`) |
| `routes/betterstack.ts`, `services/betterstack-service.ts`, `routes/crm.ts` webhook, `services/github-service.ts`, `routes/connectors.ts` webhooks Slack/GitHub | webhooks tiers | avant resolution de l'organisation (voir A2 : Slack/GitHub non signes) |
| `services/monitor-cron.ts`, `audit-schedule-cron.ts`, `agency-report-scheduler.ts`, `routes/dataforseo-cron.ts`, `background-jobs.ts`, `mission-engine.ts`, `forecasting-service.ts`, `gbp-posting-service.ts` (publication planifiee), `automation-*`, `usage-events`, `activity-streak`, `pagespeed-service`, `routes/monitors.ts` (tick de verification l.990-1013), `ai-engine` outbox (`processAiUsageOutboxOnce`) | taches planifiees multi-organisations | doivent balayer toutes les organisations ; **moindre privilege : voir section 4 (`app_service`)** et recommandation de resoudre l'organisation puis `withOrgDb` pour les ecritures propres a une organisation |
| `routes/admin.ts`, `routes/diagnostics.ts`, `routes/qa-fixtures.ts`, `routes/health.ts`, `services/account-deletion.ts`, `routes/org-data-export.ts` | administration par cle / maintenance / suppression de compte | cle admin, hors session ; `account-deletion` doit toucher toutes les tables d'une organisation |
| `agent/*` (128 `pool.query`) | outils d'agent IA | **B provisoire** : chaque requete porte `org_id` explicite et la verification d'appartenance precede l'usage d'un identifiant client (`undo.ts`, `snapAudit`, proposition « reclamee » `routes/ai.ts` l.2977). Candidats classe C, voir 3 |

### Classe A/C — donnees d'UNE organisation sur requete authentifiee (doivent etre sous RLS)
| Fichier | Acces prives | Etat |
|---|---|---|
| `routes/data-explorer.ts` (3), `routes/client-mode.ts` (1), `routes/review-intelligence.ts` (1), `routes/addons.ts` (1 : quantite avant desactivation) | `pool.query` | **MIGRE → `req.orgDb`** |
| `routes/connectors.ts` (Drizzle, 8) | **anomalie : aucune borne `org_id`** (lecture/ecriture inter-organisations) | **CORRIGE** (filtre `org_id` sur GET/connect/disconnect/sync, ligne par organisation, test reel A/B) ; `resolveConnectorOrg` n'attribue plus d'organisation arbitraire |
| `routes/team.ts` (20), `routes/ai.ts` (47), `routes/overview.ts` + `overview-service` (11+20), `routes/me.ts` (3+1), `routes/seo.ts` (5+1), `routes/ga4.ts` (3), `routes/gsc.ts` (4+1), `routes/google.ts` (10+12), `routes/local-maps.ts` + service, `routes/funnels.ts` (`assertSiteOwnership`), `routes/missions.ts` (2), `routes/reports.ts`, `routes/security.ts`, `routes/location.ts`, `routes/integrations.ts` | `pool.query/connect` avec `WHERE org_id` explicite | **RESTE C** (non migre) |
| `services/crm/crm-core.ts` (19), `crm-service.ts`, `integrations-service.ts`, `keyword-engine.ts`, `org-settings.ts`, `permissions-service.ts`, `store.ts`, `data-explorer-service.ts`, `reports-service.ts`, `review-intel-service.ts`, `market-intel-service.ts`, `addons-service.ts`, `addon-entitlement.ts`, `client-mode-service.ts`, `ai-prefs.ts`, `billing-context.ts`, `ai-economy.ts`, `google-service`, `gsc-service`, `ga4-service`, `local-maps-service` | services appeles a la fois par requete et par worker | **RESTE C-mixte** : migrer en faisant passer un `Queryable` (orgDb ou pool) par l'appelant |

#### Pourquoi le reste n'est pas migre ici (liste precise)
Chaque fichier ci-dessus est un lot distinct ; la migration est mecanique (`pool.query` → `req.orgDb`) mais exige : (1) la suppression des `pool.connect` multi-instructions vers `withOrgDb` (`team.ts` reserveSeat, `me.ts` l.813, `gsc.ts` l.325, `seo.ts` l.94, `google.ts` x12 : transactions avec verrous consultatifs de transaction a conserver) ; (2) mise a jour de mocks de tests qui simulent `pool.query` (ex. `team-*.test.ts`) ; (3) les tables doivent avoir une politique pour `app_user` (verifie : oui, hors `users` — corrige C1). Estimation : `team.ts` ~0,5 j, `ai.ts` ~1 j (47 sites + lease), `overview` ~0,5 j, OAuth Google/GA4/GSC ~1 j, CRM/integrations ~1 j, services mixtes ~1,5 j, agent ~1 j. Aucun risque d'isolation aujourd'hui (filtre `org_id` explicite verifie sur l'echantillon) mais ces chemins ne profitent pas de la RLS.
`routes/missions.ts` GET : le commentaire (l.78) signale que `withOrgDb` aurait renvoye `[]` quand `SET LOCAL ROLE` echoue sur un pooler ; la cause (drapeau colle sur erreur transitoire) est corrigee (C2) mais le chemin reste prive jusqu'a validation sur pooler reel.

## 3. Casses a l'activation (code sous `withOrgDb`/`req.orgDb`)
| # | Constat | Statut |
|---|---|---|
| C1 | `users` sans politique pour `app_user` : 3 requetes de `routes/team.ts` (decompte de sieges, liste, garde « proprietaire non modifiable ») perdent le proprietaire (garde affaiblie) | **Corrige** : `services/init-users-rls-policy.ts` (SELECT proprietaire + membres de l'organisation courante), cable au demarrage ; test reel `users-rls-policy-db.test.ts` |
| C2 | `_appUserRoleUnavailable` collant : toute erreur sur `SET LOCAL ROLE` (meme transitoire) desactivait la RLS jusqu'au redemarrage | **Corrige** (`lib/db`) : seuls 42501/22023/42704 basculent ; test |
| C3 | `ai_usage_pending_writes` : politique sur le GUC `app.org_id` (pas `app.current_org_id`) | liste (table lue via `pool` seulement) |
| C4 | `withOrgDbClient(clientEnTransaction)` : BEGIN imbrique / COMMIT premature | aucun appelant aujourd'hui ; contrat a documenter |
| C5 | Politiques `organizations`/`users` posees AVANT la creation des tables sur le chemin de demarrage complet (`skipped`) | liste (effectives au redemarrage ; chemin rapide en production) |
| — | Tables RLS sans politique `app_user` : `behavior_nonces`, `funnel_events`, `magic_link_tokens`, `pending_signups`, `schema_migrations`, `sso_saml_cache`, `organizations` (branche de base), `users` (C1) ; aucune n'est lue sous `orgDb` (verifie) | OK |

## 4. Moindre privilege des acces B — faisabilite d'un role `app_service`
Constat : tous les workers/webhooks tournent en `postgres` (superuser BYPASSRLS) : une injection SQL dans un cron donne un acces total. Conception proposee (NON implementee : necessite un `CREATE ROLE`/`GRANT` en production, interdit ici) :
- `CREATE ROLE app_service NOLOGIN NOBYPASSRLS`; `GRANT app_service TO postgres WITH SET TRUE`; usage par `SET LOCAL ROLE app_service` dans un helper `withServiceDb(cb)`.
- Droits : `GRANT SELECT, UPDATE (colonnes utiles)` table par table (monitors : `last_check, status, latency, uptime` ; `monitor_checks` INSERT ; `notifications` INSERT) — aucun DDL, aucun DELETE global.
- RLS : politiques `FOR ... TO app_service USING (true)` ciblees SUR LES SEULES tables balayees par cron ; les ecritures propres a une organisation passent par `withOrgDb(orgId)` apres resolution.
- Risques : (1) ~25 tables a couvrir, un oubli = cron silencieusement vide (a detecter par test « cron sous app_service » en CI) ; (2) GRANT en production reste une action humaine a autoriser ; (3) rollback = `REVOKE app_service FROM postgres` (le code retombe sur `pool`).
Faisabilite : bonne mais ~2-3 j avec tests ; recommande APRES migration des classes A/C. En attendant (moindre privilege applicatif) : requetes de cron a colonnes/filtres explicites (deja le cas dans `monitor-cron`, `monitors.ts` tick).

## 5. Verifications prouvees par tests reels (base PostgreSQL 16, `app_user` utilisable)
- `rls-isolation-security-db.test.ts` (17 tests) : GUC hostile (`x' OR '1'='1`, `'; SET LOCAL ROLE postgres; --`, `\`, `'`, `"; DROP TABLE`, octet nul) → litteral inerte, role `app_user` conserve, 0 ligne ; sans GUC → 0 ligne sur 6 tables et INSERT refuse par la RLS ; orgId `default` ne voit que `org_id='default'` ; chaine vide → 0 ; **200 transactions paralleles de 12 organisations sur un pool de 4 connexions (dont erreurs volontaires et `pg_sleep`) : aucune ligne croisee, connexions rendues propres** ; statique : `req.orgId` n'est affecte que par `orgContext.ts` (+ `public-billing.ts` : identifiant issu de la session verifiee), aucun `withOrgDb` n'est appele avec `req.body/query/params/headers`, `X-Org-Id` n'est lu nulle part (autorise en CORS seulement).
- Limite documentee et prouvee : du SQL libre pourrait `SET LOCAL app.current_org_id` ou `RESET ROLE` dans la transaction ; la garantie repose sur l'absence de SQL fourni par le client (aucune route n'en accepte ; `data-explorer` n'interpole pas de SQL client).
- `withorgdb-connection-reuse-db.test.ts` (7), `users-rls-policy-db.test.ts` (6), `connectors-isolation-db.test.ts` (3), `pg-pooler-compat.test.ts` (10, statique).
- Webhooks Stripe, cron, workers, admin : **inchanges par construction** (restent `pool`/BYPASSRLS, aucun fichier de la classe B n'a ete modifie ; `stripe-webhook.ts` n'importe pas `pool`) ; test d'execution reelle sous PgBouncer non realise.

## 6. Anomalies restantes
- **A2** Webhooks Slack/GitHub non signes (`connectors.ts`) : evenements attribues desormais seulement si UNE organisation a le fournisseur connecte, sinon `default`. Signature a ajouter (secret par organisation).
- **A3** Politiques `COALESCE(org_id,'default') = GUC` non sargables : voir `RLS-PERFORMANCE.md` (index ignore sans filtre explicite ; ×5-7 plus lent a 60 000 lignes, lineaire).
- Cout reseau : `req.orgDb` = 5 allers-retours ; `BEGIN; SET LOCAL ...; SET LOCAL ROLE ...` en un message (protocole simple) en ramenerait 3 a 1 (non implemente).

## 7. Lot « equipe / profil / securite / permissions » (branche `claude/rls-mig-team`)

Migres SOUS RLS (`req.orgDb`, `withOrgDb`, ou parametre `db`/executeur) : `routes/team.ts` (reservation de siege = transaction `withOrgDb` + verrou consultatif de transaction ; lecture du proprietaire a la suppression de membre ; organisation courante de `GET /organizations` ; 3 comptages de `/team/contributions` ; fuseau + series de `/team/streaks` ; `loadOrgSettings` de l'invitation et du renvoi), `routes/me.ts` (identifiants DataForSEO x3, `/me/storage`, `loadOrgSettings`/`upsertOrgSettings` du profil, des addons et de l'entitlement), `routes/security.ts` (`/security/score`, `/data/storage`), `routes/permissions.ts` + `services/permissions-service.ts` (parametre `db: Queryable = pool` sur chaque fonction ; defaut inchange pour les appelants hors requete), `services/org-settings.ts` (le parametre existant `clientOverride` accepte tout executeur `{ query }` ; workers/webhooks Stripe inchanges : defaut `pool`). Le journal de permissions est ecrit dans sa PROPRE transaction (un echec avale par `logAccess` ne doit pas annuler l'operation). `/me/storage` : un SAVEPOINT par table (table absente = 0, comportement historique) sur une seule connexion.

Restent PRIVILEGIES (classe B, justifies dans le code par `PRIVILEGIE VOLONTAIRE`) :
| Site | Raison |
|---|---|
| `team.ts` `GET /team/invitations/validate`, `POST /team/invitations/accept` | routes publiques ; l'organisation est deduite du jeton d'invitation ; l'acceptation fait un UPSERT global de `users` (aucune politique d'ecriture pour `app_user`) et ecrit `organization_members` |
| `team.ts` `POST /organizations/:id/switch`, `GET /organizations` (autres organisations) | lecture INTER-organisations par e-mail de la session verifiee avant l'emission d'une session pour l'organisation cible |
| `team.ts` `PATCH /team/:id` (double ecriture `organization_members`), `DELETE /team/:id` (`canonicalLookup`), `/team/contributions` (`principalRes`), `/team/streaks` (membres + proprietaire) | jointures `users` par e-mail pour des lignes heritees (`team_members.user_id` = e-mail) HORS de la politique `users` (qui ne couvre que `user_id` = UUID et le proprietaire) : sous `app_user` l'identifiant canonique serait faux ou l'ecriture ignoree SANS erreur. Toutes bornees par l'organisation. Recommandation : normaliser `team_members.user_id` en UUID puis migrer |
| `team.ts` `/team/contributions` (diagnostic `OWNER DIAG`) | rapproche volontairement des `activity_logs.org_id` historiques (e-mail/owner_user_id) differents de l'organisation courante ; diagnostic temporaire, a supprimer |
| `me.ts` `DELETE /settings/data` (purge multi-tables) | operation de maintenance sur ~50 tables dont certaines sans politique `app_user` ; lecture de `pg_tables` ; protegee `ownerOnly` + `org_id::text = $1`. Non migree (risque de purge partielle silencieuse) : a traiter avec un test table par table |
## 7. Lot IA (`routes/ai.ts`, `services/ai-prefs.ts`, `ai-economy.ts`, `ai-engine.ts`) — branche `claude/rls-mig-ai`
Migres sous RLS (filtre `org_id` explicite conserve) : `routes/ai.ts` (≈40 sites : historique, config, `/ai/actions`, revendication `confirm` de la proposition « reclamee », timeline, `/ai/audit`, `/ai/seo`, `/ai/reports`, contexte `buildFlowpointContext` y compris les deux lectures Drizzle `audits`/`monitors`, langue de l'organisation, ecriture de l'historique `persistChatMessage`) via `req.orgDb` / `reqDb(req)` ; `loadOrgAIPrefs`, `selectOptimalModel`, `loadOrgEconomyThresholds` acceptent un `db: Queryable = pool` (requetes : executeur lie ; workers `automation-service`, `mission-engine`, `keyword-engine` : defaut prive, inchange) ; `ai-engine` : `triggerAIAlert` et `enqueueAiUsageOutbox` en `withOrgDb`, suppression / replanification des lignes de la file en `withOrgDb(org de la ligne)`. Le bail d'operation et l'enregistrement d'usage (`ai_usage_logs`, `ai_monthly_usage`) etaient deja sous `withOrgDb`.
Reste PRIVILEGIE, justifie :
| Acces | Pourquoi |
| `ai-engine.resolveCanonicalOrgUuid` (`organizations` par `owner_email`) | resolution e-mail → organisation, anterieure a tout contexte (comme le webhook Stripe) ; ne renvoie que l'identifiant |
| `ai-engine.ensureAiUsageOutboxTable` | DDL (creation de table + politiques), hors contexte d'organisation |
| `ai-engine.processAiUsageOutboxOnce` : `SELECT ... WHERE next_retry_at <= NOW()` | balayage multi-organisations d'un worker ; le rejeu, la suppression et la replanification de chaque ligne passent en `withOrgDb` |
| `routes/ai.ts` : 3 lectures `psi_cache` (`buildFlowpointContext`, `/ai/audit`, `/ai/seo`) | cache PSI PARTAGE, cle `(url, strategy)`, ecrit par `pagespeed-service` sans `org_id` (valeur par defaut) : sous `app_user` ces lignes seraient invisibles pour toute organisation (perte silencieuse des problemes PSI du contexte IA). Borne par la jointure `audits.org_id = $org` |
| `routes/ai.ts` : 2 lectures `information_schema.tables` | catalogue systeme, aucune donnee d'organisation |
Anomalie corrigee : `ai_usage_pending_writes` etait creee avec `org_isolation USING (org_id = current_setting('app.org_id'))` ; ce GUC n'est jamais positionne (l'application utilise `app.current_org_id`) : sous `app_user`, tout INSERT de la file de compensation de facturation IA etait refuse jusqu'a ce que `init-rls-migration` repasse (au redemarrage suivant). `services/init-ai-usage-pending-writes-rls-policy.ts` retire cette politique et pose les 4 politiques `tenant_*` standard ; appelee a la creation de la table et au demarrage du worker. Test : `services/ai-rls-isolation-db.test.ts`. Non migres (hors lot) : `agent/*` (`executeTool`, `undoAction`, `createNavigationProposal`, `resolveEffectivePermissions`), `resolvePlanFromDB`, `loadOrgData` appeles depuis `routes/ai.ts`.
