# Runbook — bascule de Flowpoint-Main vers Francfort (même forfait Starter)

Statut : **préparé, non exécuté**. Aucune étape ne s'exécute sans l'accord explicite du propriétaire.
Aucun secret dans ce document : les valeurs se copient de Render à Render.

## 0. Constats (vérifiés le 2026-12-11)
| Élément | Constat |
|---|---|
| Service actuel | `Flowpoint-Main` (`srv-d631rbonputs738jgjq0`), Oregon, Starter, branche `Flowpoint`, auto-déploiement sur commit, health check `/api/healthz` |
| Base de production | Supabase, `eu-central-1` (Francfort) |
| Domaine | `app.flowpoint.pro` répond via Cloudflare (`server: cloudflare`, `x-render-origin-server: Render`, origine Oregon). **À confirmer par le propriétaire** : enregistrement DNS réel (CNAME vers `flowpoint-saas-1.onrender.com` ?), proxy orange du compte ou CDN Render, règles Cloudflare. Ne PAS utiliser le mode Under Attack comme page de maintenance |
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
2. **Abaisser le TTL** du CNAME `app` à 60 s (≥ 24 h avant).
3. Relever (sans les exposer) : URL du webhook Stripe LIVE ; URI de redirection OAuth de production (Google Auth, GBP, GitHub, HubSpot, Apple) ; `PUBLIC_BASE_URL`, `GOOGLE_REDIRECT_URI`. Tous doivent utiliser `app.flowpoint.pro`. Sinon, ajouter les URI/endpoint correspondants **avant** la bascule.
4. Choisir une fenêtre creuse (< 15 min de coupure prévue).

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

Coupure attendue : étapes 4→5 (retrait du domaine, propagation DNS à TTL 60 s, émission du certificat) ; ordre de quelques minutes. Les webhooks Stripe reçus pendant la coupure sont rejoués par Stripe (jusqu'à 3 jours).

## 5. Retour arrière (procédure à répéter à blanc avant la bascule ; non encore testée sur Main)
Avant l'étape 6 (ancien service encore intact) :
1. Render : retirer le domaine de `flowpoint-main-fra`, le rattacher à `Flowpoint-Main` ; DNS : CNAME `app` → `flowpoint-saas-1.onrender.com`.
2. Suspendre `flowpoint-main-fra`.
Après l'étape 6 :
1. Suspendre `flowpoint-main-fra` **d'abord** (arrête ses tâches), puis reprendre `Flowpoint-Main` (nouveau déploiement de la branche `Flowpoint`, ~2 min), vérifier la santé.
2. Rattacher le domaine à `Flowpoint-Main` + CNAME de retour.
Ordre impératif : **arrêter un service avant de relancer l'autre** (jamais deux services avec jobs actifs). Conserver l'ancien service suspendu 7 jours.

## 6. Risques résiduels
- Coupure d'au moins quelques minutes (domaine unique par service + certificat + HSTS).
- Les écritures de schéma au démarrage s'exécutent sur la base de production à chaque démarrage (comme aujourd'hui).
- Mon audit des tâches est statique : toute future tâche de fond ajoutée hors de `startBackgroundJobs` échapperait à l'interrupteur (un test d'audit statique le détecte pour `index.ts`).
