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

## 7. Lot « divers » (branche `claude/rls-mig-misc`) — CRM, integrations, overview, missions, funnels, reports, data-explorer, review/market-intel, client-mode, add-ons, billing-context, store

Migre sous RLS (`withOrgDb` / executeur lie, filtre `org_id` explicite CONSERVE) : `services/crm/crm-core.ts` (19 sites ; seuls 3 restent privilegies, voir ci-dessous), `services/crm-service.ts` (5), `services/integrations-service.ts` (`createIntegration`), `routes/overview.ts` + `services/overview-service.ts` (32), `routes/missions.ts` (GET /missions : ancien contournement par `pool` retire), `routes/funnels.ts` (`assertSiteOwnership`), `routes/reports.ts` (3 transactions a verrou consultatif) + `services/reports-service.ts`, `data-explorer-service`, `review-intel-service`, `market-intel-service`, `client-mode-service`, `services/addons-service.ts` (`activateAddon`, `deactivateAddon`, `pauseMonitoringOnCancellation`), `services/store.ts` (`logActivity`, `getFilteredActivity(Page)`, `refresh`, `broadcastPlanUpdate`). Aide partagee : `lib/rls-misc-db.ts` (`orgExecutor(orgId)`, `requestExecutor(req)` ; repli SUR la RLS, jamais sur le pool).
`billing-context.ts` et `addon-entitlement.ts` : parametre `db: Queryable = pool` (defaut PRIVILEGIE : appeles par webhooks Stripe, cron, workers) ; `routes/integrations.ts` passe l'executeur de requete.
Nouvelle politique : `services/init-activity-logs-rls-policy.ts` (SELECT + INSERT `app_user` bornes a `app.current_org_id`, posees seulement si absentes ; cablee au demarrage).

### Reste PRIVILEGIE (justifie)
| Fichier / fonction | Justification |
|---|---|
| `crm-core.consumeCrmState` | callback OAuth public : l'organisation n'est connue qu'apres resolution par le hash d'un etat 256 bits a usage unique |
| `crm-core.startCrmOAuth` (purge `DELETE ... expires_at < NOW()`) | entretien INTER-organisations sans parametre ; sous RLS elle ne purgerait que l'organisation courante |
| `crm-core.processCrmWebhook` (SELECT portail -> org) | webhook signe HubSpot : resolution portail -> organisation AVANT contexte ; deduplication/upserts ensuite sous RLS |
| `integrations-service.processIncomingWebhook` (SELECT jeton -> org), `dispatchEventToAllOrgs` (DISTINCT org_id) | endpoint public par jeton ; balayage multi-organisations ; la suite s'execute sous `withOrgDb(orgId)` |
| `routes/integrations.ts` GET /integrations/templates | catalogue GLOBAL en lecture seule, desormais borne a `org_id='default'` (ne peut plus exposer un modele propre a une organisation) |
| `billing-context.loadOrgData`, `addon-entitlement` (defaut), `overview-service` (defaut `pool`) | appelants webhooks Stripe / cron / workers sans contexte ; les appelants de requete passent `db` |

### Non migre (precis)
- `services/addons-service.ts` `getOrgAddons` (Drizzle `db`, 1 site) : Drizzle ne passe pas par `withOrgDb` ; filtre `org_id` explicite ; a convertir en requete brute.
- `services/crm/crm-core.ts`/`overview-service` : `getGA4Overview`, `getImpressionsOverTime`, `getGA4ConversionHistory` (lot ga4/gsc, autre fichier).
- `services/data-explorer-service.ts` sources GA4/GSC (via `ga4-service`/`gsc-service`, autre lot).
- `services/client-mode-service.ts` `selfHealDataTables` : DDL (classe B).

### Anomalies constatees (non modifiees : hors perimetre fonctionnel)
- `data-explorer-service.queryMonitors` selectionne `response_time`, colonne absente de `monitors` : la source « monitors » renvoie toujours [] (catch interne).
- `reports-service.listReports` selectionne `client`, colonne absente d'une base migree seule : renvoie [] ; fonctions sans appelant (code mort).
