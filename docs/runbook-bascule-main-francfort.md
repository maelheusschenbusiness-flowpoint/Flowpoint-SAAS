# Runbook — bascule de Flowpoint-Main vers Francfort (même forfait Starter)

Statut : **EXÉCUTÉ le 2026-12-13** (voir « Compte rendu d'exécution » en fin de document). Les sections 0 à 6 décrivent la procédure préparée ; les écarts constatés à l'exécution sont dans le compte rendu.
Aucun secret dans ce document : les valeurs se copient de Render à Render.

> ⚠️ **Ne pas réexécuter la séquence historique ci-dessous telle quelle.** Les sections 0 à 6 sont le plan rédigé *avant* la bascule et contiennent des données obsolètes : SHA attendu `60755956` (production = `5a9d194f` au 2026-12-13), un seul domaine `app` (les deux domaines `app.flowpoint.pro` **et** `api.flowpoint.pro` sont migrés ensemble), « §4 bis non répété » (la répétition a été faite : ≈16 min de TLS), statut Stripe LIVE « à confirmer » (endpoint LIVE = `https://app.flowpoint.pro/api/billing/webhook`, 12 événements). Pour l'état réel, voir [`ARCHITECTURE-RENDER-FRANCFORT.md`](ARCHITECTURE-RENDER-FRANCFORT.md) et le §7 ci-dessous. Pour un retour arrière, il faut déplacer **les deux domaines** et leurs deux CNAME.

## 0. Constats (vérifiés le 2026-12-11)
| Élément | Constat |
|---|---|
| Service actuel | `Flowpoint-Main` (`srv-d631rbonputs738jgjq0`), Oregon, Starter, branche `Flowpoint`, auto-déploiement sur commit, health check `/api/healthz` |
| Base de production | Supabase, `eu-central-1` (Francfort) |
| Domaine / DNS (lu en DoH le 2026-12-11) | Zone `flowpoint.pro` chez Cloudflare (NS `augustus`/`rosalie`). `app` = **CNAME `flowpoint-saas-1.onrender.com`, TTL 300 s**, résolu tel quel (chaîne `…onrender.com → gcp-us-west1-1.origin.onrender.com → …cdn.cloudflare.net`) : l'enregistrement est donc **DNS seul (nuage gris)**, le « Cloudflare » des en-têtes est le CDN de Render. Aucun enregistrement CAA. Ne PAS utiliser le mode Under Attack comme page de maintenance |
| TLS | Certificat géré par Render pour le domaine personnalisé ; HSTS `max-age=31536000; includeSubDomains` actif : **aucun repli HTTP possible** pendant un trou de certificat |
| Pre-Deploy Render | Aucun configuré (volontaire, cf. `render.yaml`). Build : `pnpm install` + `pnpm run build`, sans `migrate` |
| Schéma au démarrage | Chaque démarrage exécute des `CREATE … IF NOT EXISTS`/réparations idempotentes (`init*Tables`, RLS) — comportement **déjà celui de Main à chaque déploiement** |

## 1. Ce que fait — et ne fait pas — `DISABLE_BACKGROUND_JOBS=1`
Coupe (10 tâches, `BACKGROUND_JOB_NAMES`) : rappels de fin d'essai, relance e-mails de cycle de vie, vérification des monitors (+alertes), rappels calendrier, audits programmés, rapports d'agence, publication GBP programmée (Google réel), outbox de conversion (AI Lab), outbox d'usage IA, purge horaire des inscriptions.

**Ne coupe pas** (ce n'est pas une isolation totale) : routes HTTP, auth, endpoints Stripe/OAuth, health checks ; écritures de schéma au démarrage ; traitements déclenchés par requête (connexion par lien magique, audit manuel, webhooks reçus, `POST /admin/trial-reminders`, flux SSE `/events`, agent IA, exports) ; minuteurs mémoire (caches, limiteurs). Une instance « jobs désactivés » qui reçoit du trafic réel (domaine, webhook) exécute ces traitements : **ne lui adresser que du trafic de test tant que l'ancienne instance n'est pas arrêtée**.

## 2. Protections contre les doublons
- Stripe : un seul endpoint LIVE (`app.flowpoint.pro`). Le nouveau service n'a **aucun** endpoint enregistré tant que le domaine n'est pas basculé → aucun événement ne lui parvient avant la bascule. Si l'URL du webhook LIVE est `app.flowpoint.pro`, ni l'URL ni le secret de signature ne changent.
- Tâches de fond : nouveau service créé avec `DISABLE_BACKGROUND_JOBS=1` ; retirée **seulement après** suspension de l'ancien.
- Base de production : le nouveau service utilise la même base ; aucune migration lancée (`migrate.mjs` non branché en Pre-Deploy) ; ne jamais exécuter `pnpm run migrate` pendant la bascule.
- Déploiement Render : un déploiement à zéro interruption fait brièvement coexister deux instances du même service (chevauchement déjà existant aujourd'hui, jobs actifs sur les deux).
- Verrou applicatif (leader lock PostgreSQL) non ajouté dans cette PR : choix à valider (les verrous de session sont fragiles derrière un pooler) ; la séquence ci-dessous est la protection.

## 3. Pré-requis (J-2 → J-0)
1. PR `DISABLE_BACKGROUND_JOBS` fusionnée dans `Flowpoint` et déployée sur Main (aucun changement tant que la variable est absente).
2. TTL du CNAME `app` : actuellement 300 s (valeur automatique Cloudflare). Un TTL court n'aide que si le CNAME change ; aucun temps de coupure n'est garanti (voir §4).
3. Relever (sans les exposer) : URL du webhook Stripe LIVE ; URI de redirection OAuth de production (Google Auth, GBP, GitHub, HubSpot, Apple) ; `PUBLIC_BASE_URL`, `GOOGLE_REDIRECT_URI`. Tous doivent utiliser `app.flowpoint.pro`. Sinon, ajouter les URI/endpoint correspondants **avant** la bascule.
4. Ajouter `CRM_OAUTH_REDIRECT_BASE=https://app.flowpoint.pro` au nouveau service et déclarer les URI CRM correspondantes (voir §5bis).
5. Répéter le transfert de domaine avec un sous-domaine temporaire (§4 bis) et mesurer le délai.
6. Geler `Flowpoint` : aucun merge pendant la fenêtre (auto-déploiement sur commit).
7. Choisir une fenêtre creuse ; annoncer une coupure de **10 à 15 min minimum** (durée réelle à ajuster d'après la répétition).

## 4. Séquence de bascule
| # | Qui | Action | Contrôle |
|---|---|---|---|
| 1 | Claude | Créer `flowpoint-main-fra` : Francfort, Starter, repo, branche `Flowpoint`, mêmes commandes, health check `/api/healthz`, auto-déploiement **désactivé**, `DISABLE_BACKGROUND_JOBS=1` posée **à la création** | Service créé, pas encore démarré avec les variables de production |
| 2 | Propriétaire | Copier l'environnement de Main vers le nouveau service (Environment → Add from .env). Aucune valeur à modifier si pré-requis 3 OK. `DISABLE_BACKGROUND_JOBS=1` conservée | Liste de noms identique (je compare) |
| 3 | Claude | Déployer ; vérifier SHA `60755956` (ou le SHA de la PR), logs, avertissement `[background-jobs] … actif`, **aucune** ligne `Monitor cron started`, santé OK, base de production joignable | Santé + logs |
| 4 | Propriétaire | Render : retirer `app.flowpoint.pro` de `Flowpoint-Main`, l'ajouter à `flowpoint-main-fra` ; DNS : CNAME `app` → `flowpoint-main-fra.onrender.com` | Début de coupure |
| 5 | Claude | Attendre la vérification du domaine et le certificat ; contrôler `https://app.flowpoint.pro/api/healthz` (en-tête `x-render-origin-server`, SHA/uptime du nouveau service) | Fin de coupure |
| 6 | Propriétaire | **Suspendre `Flowpoint-Main`** (ne pas supprimer) | Ancien service arrêté |
| 7 | Propriétaire/Claude | Retirer `DISABLE_BACKGROUND_JOBS` du nouveau service et redéployer ; vérifier que `Monitor cron started` apparaît **une seule fois** | Jobs actifs une fois |
| 8 | Propriétaire | Paiement et webhook LIVE de contrôle, connexion Google, lien magique (Claude ne touche pas à Stripe LIVE) | Fonctionnel |

Coupure : étapes 4→5 (retrait du domaine, propagation DNS, émission du certificat) ; durée non garantie, à mesurer lors de la répétition (§4 bis). Les webhooks Stripe reçus pendant la coupure sont rejoués par Stripe (jusqu'à 3 jours).

## 5. Retour arrière — répété sur TEST le 2026-12-11
Répétition réelle (TEST : `flowpoint-test-fra` = « nouveau », `flowpoint-test` Oregon = « ancien », même base TEST) : suspension du nouveau → reprise de l'ancien → vérifications → remise de l'état initial.
| Étape | Mesure |
|---|---|
| Suspendre le « nouveau » (immédiat) | arrêt du trafic dès l'ordre |
| Reprendre l'« ancien » | **la reprise déclenche un nouveau déploiement** (`trigger: service_resumed`) qui **reconstruit le dernier commit de la branche** : 502 pendant ~5 min 20 s (22:48:24 → live 22:53:26), puis 200 |
| Jobs à la reprise | `Monitor cron started` et `trial-cron` apparaissent **une seule fois**, après le démarrage de l'écoute HTTP |
| Remise en état initial (suspendre l'ancien, reprendre le nouveau) | live en ~2 min 05 s (23:00:29 → 23:02:34) |
Conclusions : (1) le retour arrière n'est **pas instantané** : prévoir 5–6 min de coupure + domaine ; (2) la reprise reconstruit le HEAD de la branche : **ne rien merger dans `Flowpoint` pendant la fenêtre**, sinon on revient sur un autre commit que celui qui tournait ; (3) la seule séquence sûre est « suspendre le service actif, puis reprendre l'autre ». Non répété : le déplacement du domaine et le certificat (impossible sans toucher au DNS de production ; voir §4 bis).

Retour arrière en production :
- **Avant** suspension de l'ancien (étape 6) : rattacher le domaine à `Flowpoint-Main`, CNAME de retour, suspendre `flowpoint-main-fra`. L'ancien tourne déjà (jobs actifs) : ne rien redéployer.
- **Après** suspension de l'ancien : suspendre `flowpoint-main-fra` **d'abord**, reprendre `Flowpoint-Main` (reconstruction ~5–6 min), vérifier SHA/logs/une seule occurrence des jobs, rattacher le domaine, CNAME de retour.
Conserver l'ancien service suspendu ≥ 7 jours.

## 4 bis. Transfert du domaine et certificat (non répété)
Un domaine personnalisé Render ne peut être attaché qu'à un service. Délai du transfert (vérification + certificat) **non garanti et non mesuré**. Répétition recommandée **avant** la bascule, sans toucher à `app.flowpoint.pro` : créer un CNAME temporaire (ex. `next-test.flowpoint.pro`, DNS seul) vers le service Francfort TEST, l'attacher dans Render, chronométrer la vérification et l'émission du certificat, puis le retirer. HSTS (`includeSubDomains`) impose HTTPS valide en permanence : aucun repli HTTP. Cloudflare ne sert que de DNS ici ; page de maintenance : service Render `maintenanceMode` ou Cloudflare Worker/Redirect Rule dédiée, jamais Under Attack.
Trafic pendant le transfert : navigateurs → erreur TLS/502 ; webhooks Stripe → échec et rejeu automatique (Stripe réessaie jusqu'à 3 jours en LIVE) ; callbacks OAuth en cours → échec utilisateur ; jobs → aucun (ancien arrêté, nouveau flag actif).

## 5bis. Preuves lecture seule sur la production (2026-12-11)
**Schéma PostgreSQL (155 tables, PG 17.6, 46 Mo)** — requêtes `SELECT` uniquement, aucune écriture :
- `audits` existe → la seconde instance prend le **chemin rapide** (comme Main aujourd'hui). `schema_migrations` contient `missing-production-tables-v3` et `fix-org-uuid-relations-v1` : les migrations de conversion de types ne se rejouent pas.
- `checkout_post_tokens` a déjà `token_hash` (schéma courant) → le `DROP TABLE` conditionnel de `index.ts` **ne se déclenche pas** ; 0 ligne dans la table.
- Gardes des blocs destructifs vérifiés, tous inactifs : `team_members.id/org_id` déjà `text` ; `organizations.id`, `org_addons.org_id`, `ai_usage_logs.org_id`, `ai_monthly_usage.org_id`, `ai_credit_purchases.org_id` déjà `uuid` ; `ai_usage_logs.id/user_id` et `ai_credit_purchases.id`, `ai_monthly_usage.id` déjà `text` ; `cro_recommendations.ai_generated` déjà booléen.
- Les `DELETE` de dédoublonnage exécutés à chaque démarrage (`team_members` en attente/actifs, `ai_monthly_usage`, `pending_signups`) ciblent **0 ligne** aujourd'hui.
- Le journal de démarrage du déploiement 60755956 sur Main (2026-12-08) montre exactement cette séquence (« already applied — skipping », « AI migration … OK », « NO FORCE RLS applied ») sans erreur : la seconde instance rejoue la même séquence idempotente.
- Réserve : à chaque démarrage, des `DROP POLICY IF EXISTS` puis `CREATE POLICY` recréent les politiques RLS de plusieurs tables (fenêtre très courte sans politique, déjà présente à chaque déploiement actuel). Deux instances qui démarrent en même temps se bloquent mutuellement sur ces verrous : **ne jamais démarrer/redéployer les deux simultanément**. Le DDL de démarrage n'est pas coupé par l'interrupteur.
- RLS désactivée seulement sur `behavior_nonces` et `behavior_site_tokens` (pré-existant, non lié à la bascule).
- `migrate.mjs` n'est ni exécuté ni nécessaire.

**Stripe — idempotence** : `billing_events` porte un index **unique** sur `stripe_event_id` (vérifié en production) ; le webhook réserve l'événement par `INSERT … ON CONFLICT` avec bail de 5 min avant toute mutation ; un doublon concurrent répond `duplicate:true` sans re-muter. Si le même événement arrive aux deux instances, une seule le traite. Statuts actuels : 231 `processed`, 49 `failed` (historique, rejoués par Stripe ; à examiner séparément). Le compte Stripe LIVE n'est pas accessible depuis ce connecteur (seul le compte TEST l'est) : **l'URL de l'endpoint LIVE reste à confirmer par le propriétaire**.
Les tâches de fond ont des réservations atomiques pour les rappels d'essai (`FOR UPDATE SKIP LOCKED`), l'outbox de conversion (`SKIP LOCKED`), les posts GBP et les rapports d'agence ; ce n'est pas démontré pour toutes (monitors, AI usage outbox) : l'ordre « ancien arrêté → nouveau actif » reste la protection principale.

**Variables liées au domaine** (noms lus, valeurs non lisibles) :
- `PUBLIC_BASE_URL`, `GOOGLE_REDIRECT_URI`, `CORS_ORIGIN` existent sur Main : **valeurs à confirmer = `https://app.flowpoint.pro…`** (propriétaire).
- ⚠ `CRM_OAUTH_REDIRECT_BASE`, `PUBLIC_URL` et `GOOGLE_AUTH_REDIRECT_URI` n'existent pas sur Main. Le code (`services/crm/crm-core.ts`) retombe alors sur `RENDER_EXTERNAL_URL`, variable **posée automatiquement par Render** : aujourd'hui `https://flowpoint-saas-1.onrender.com`, sur le nouveau service `https://flowpoint-main-fra.onrender.com`, et l'ancienne adresse cesse de répondre une fois l'ancien service suspendu. **Action avant bascule** : ajouter `CRM_OAUTH_REDIRECT_BASE=https://app.flowpoint.pro` au nouveau service **et** déclarer les URI `https://app.flowpoint.pro/api/crm/oauth/<fournisseur>/callback` chez chaque fournisseur CRM utilisé (HubSpot, etc.) avant la bascule. Les métadonnées HubSpot du dépôt citent encore `flowpoint-test.onrender.com`.
- Autres variables à copier à l'identique : `STRIPE_WEBHOOK_SECRET` et `STRIPE_WEBHOOK_SECRET_RENDER` (deux secrets de signature présents), clés Stripe/Resend/Supabase, `DATABASE_URL`.

**Réglages Render de Main** : auto-déploiement sur commit (branche `Flowpoint`), health check `/api/healthz`, aucun Pre-Deploy, 1 instance, Starter Oregon. Conséquences : (a) tout merge dans `Flowpoint` redéploie Main automatiquement → **ne rien fusionner dans `Flowpoint` pendant la fenêtre de bascule** ; (b) la reprise d'un service suspendu **reconstruit le dernier commit de la branche** (voir §5) ; (c) aucune migration automatique n'est lancée sur la base de production, ne pas ajouter `migrate.mjs` en Pre-Deploy.

## 5ter. Identité / santé
`/api/healthz` = 200 ne prouve ni le SHA, ni la région, ni l'absence de jobs. Contrôles obligatoires : Render `list_deploys` (commit = SHA attendu, statut `live`, déclencheur), `get_service` (région `frankfurt`, `suspended`/`not_suspended`), logs applicatifs (`[background-jobs] DISABLE_BACKGROUND_JOBS actif` présent / `Monitor cron started` absent tant que le flag est posé, **exactement une** occurrence après activation), et en-tête `rndr-id`. Aucun changement de code n'a été jugé nécessaire.

## 6. Risques résiduels
- Coupure d'au moins quelques minutes (domaine unique par service + certificat + HSTS).
- Les écritures de schéma au démarrage s'exécutent sur la base de production à chaque démarrage (comme aujourd'hui).
- Mon audit des tâches est statique : toute future tâche de fond ajoutée hors de `startBackgroundJobs` échapperait à l'interrupteur (un test d'audit statique le détecte pour `index.ts`).


## 7. Compte rendu d'exécution (2026-12-13, heures UTC)
| Jalon | Constat |
|---|---|
| 15:26 | Création de `flowpoint-main-fra` : premier déploiement en échec (`EROFS`, `npm install -g pnpm@10` impossible dans l'image Node 24 de Render, `/usr/lib` en lecture seule). Correctif : commande de build identique à `flowpoint-test-fra` (`npx --yes pnpm@10 …`) |
| 15:54-15:55 | Déploiement `dep-dcfbv8om7kps73dt1a90`, SHA `5a9d194f`, Francfort, `live` en 65 s, `DISABLE_BACKGROUND_JOBS=1` : avertissement présent, aucune tâche lancée, connexion base OK |
| ≤17:24 | CNAME `app` et `api` basculés vers `flowpoint-main-fra.onrender.com` (DNS seul) : 200 sur les deux ; corrélation de logs : 3 requêtes `/api/me` côté Francfort (app, api, directe), 1 côté Main (directe) |
| 17:36 | Dernière tick du monitor sur Main : 17:36:39 ; Main suspendu ensuite |
| 17:36:41 → 17:37:11 | Redéploiement `dep-dcfdfabl550s738po6cg` après suppression de `DISABLE_BACKGROUND_JOBS` ; jobs démarrés à 17:37:08, **une seule** ligne « Monitor cron started » ; pas de recouvrement : Main arrêté ≈30 s avant |
| 17:37-17:42 | 200 sur `app`, `api` et l'URL Render ; POST non signé sur `/api/billing/webhook` et `/api/webhooks/stripe` → 400 (les deux erreurs de signature des logs sont ces sondes) ; Google OAuth : `redirect_uri` = `https://app.flowpoint.pro/api/auth/google/callback` |

Écarts et enseignements :
1. Build : ne pas utiliser `npm install -g` sur un nouveau service Render (image en lecture seule). `render.yaml` / réglages historiques de Main utilisent encore l'ancienne commande : elle fonctionne sur l'ancien service mais **ne fonctionnera pas** sur un nouveau.
2. Le changement d'une variable d'environnement redéploie le service (≈30 s à 3 min).
3. Les logs applicatifs ne contiennent pas les paramètres d'URL : une corrélation par jeton de requête est impossible, utiliser la corrélation temporelle sur des routes peu fréquentes.
4. Les métriques Render (CPU/RAM) apparaissent environ 5 à 10 min après un déploiement ; les métriques de latence HTTP n'étaient pas disponibles.
5. L'auto-déploiement est **désactivé** sur `flowpoint-main-fra` : un merge dans `Flowpoint` ne déploie plus la production. À décider explicitement (voir ARCHITECTURE-RENDER-FRANCFORT.md).
6. `api.flowpoint.pro` était un second domaine de Main : il a été migré avec `app`.
7. Pré-existant, non traité : connexion GitHub avec `redirect_uri` relatif (`/api/auth/github/callback`) faute de `PUBLIC_URL`/`GITHUB_AUTH_REDIRECT_URI`.
