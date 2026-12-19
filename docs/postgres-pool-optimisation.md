# Optimisation des connexions PostgreSQL (Supabase)

Origine : `EMAXCONNSESSION` sur Supabase TEST (pooler en mode session, `pool_size: 15`).
Aucun changement de variable Render, de réglage Supabase ni d'abonnement.

## Causes établies
1. Deux instances coexistent pendant un déploiement sans coupure (2 × `PG_POOL_MAX` ≤ 15 requis).
2. Les tâches de fond partaient toutes à la même seconde, puis à chaque minute.
3. `checkAllMonitorsDue` retenait **un client pendant toute la boucle de sondes HTTP** (+ une 2e connexion par moniteur dans `saveCheckResult`), et deux instances contrôlaient chacune les mêmes moniteurs.
4. `ai.ts` retenait une connexion + un verrou de **session** (`pg_advisory_lock`) pendant l'appel au fournisseur IA ; chaque requête concurrente en attente bloquait une connexion de plus.
5. `checkCalendarReminders` lisait tous les événements avec rappel de toutes les organisations à chaque minute.

## Changements
| Zone | Avant | Après |
|---|---|---|
| Planification | 6 `setInterval` simultanés | `startGuardedJob` : départ décalé (5/20/35/50 s ; 65/80 s pour les tâches 6 h), une seule exécution à la fois par tâche, cadences inchangées. **Jamais de chevauchement, même après `maxRunMs` (15 min)** : l'`AbortSignal` passé au corps est annulé (annulation coopérative, observée par les moniteurs, J-3 et e-mails) et la tâche ne reprend qu'après la fin de l'exécution en cours |
| Moniteurs | client retenu pendant les sondes, double contrôle entre instances | `pool.query`, réclamation atomique (`UPDATE … WHERE last_check = valeur lue`) |
| Rappels calendrier | lecture complète + filtre JS | requête ciblée (fenêtre ouverte), INSERT unique `unnest`, `ON CONFLICT DO NOTHING`, lignes mal formées ignorées ; **identifiants de notification identiques** |
| E-mails J-3 / bienvenue | client retenu pendant l'envoi d'e-mail | `pool.query` |
| Verrou IA | `pg_advisory_lock` de session + connexion retenue | bail distribué `ai_operation_leases` (TTL 90 s, renouvelé, RLS), aucune connexion ni transaction pendant l'appel IA ; idempotence d'usage inchangée |
| `generateClusters` | connexion retenue pendant l'appel IA | connexion prise uniquement pour la transaction d'écriture |
| 14 transactions `tool-executor` / `undo` | `ROLLBACK` pouvait lever avant `release()` → client perdu | `ROLLBACK … .catch`, `release()` dans `finally` |
| Observabilité | — | `getPoolStats()` (total/idle/waiting/actifs, attente moy./p95/max, erreurs par code) ; sonde 60 s, **avertissement seulement** si seuil franchi, silence 5 min par type ; exposé dans `GET /admin/db-check` |

## Protection contre la double exécution (deux instances)
- Moniteurs : réclamation atomique avant la sonde. Audits planifiés, workflows, J-3, e-mails de bienvenue : réclamations atomiques déjà existantes (vérifiées). Rappels : `ON CONFLICT (id) DO NOTHING`.
- Moniteurs : la réservation recule `last_check` pour que le moniteur redevienne échu **3 min** plus tard (`MONITOR_CLAIM_RETRY_MS`) : échec exceptionnel ou arrêt du processus juste après la réservation → nouvelle tentative sous 3 min (pas toute la fréquence) ; l'état précédent est relu en base sous `FOR UPDATE` dans `saveCheckResult`, donc deux exécutions du même contrôle produisent un seul incident et une seule alerte.
- Bail IA : perte de propriété gérée explicitement — `lockInTransaction` (SELECT … FOR SHARE dans la courte transaction d'écriture) refuse toute écriture tardive et empêche une reprise avant le COMMIT ; `assertHeld` avant l'appel fournisseur ; `isLost()` via le renouvellement. Facturation enregistrée (idempotente) avant la persistance ; le nouvel exécutant relit l'usage déjà facturé, sans second appel fournisseur. Aucune transaction longue autour du fournisseur.
- Verrou IA : un seul gagnant par (organisation, clé) ; bail expiré repris ; la double consommation de crédits reste impossible via la clé d'idempotence `ai_usage_logs` (organisation, clé) même si un bail expire.

## Mesures locales (PostgreSQL 16 réel, avant → après)
- Rappels, 20 000 événements avec rappel, 25 dus : **54,9 ms → 7,5 ms** (même 25 notifications).
- Moniteurs, 20 moniteurs, sonde 100 ms, 2 instances simultanées : **40 vérifications (doublons) → 20** ; durée 2 111 ms → 1 060 ms ; connexions retenues pendant la sonde de l'instance : ≥ 1 en continu → 0.
- Pool plafonné à 4, six tâches + 60 requêtes web : aucune erreur, attente max < 4 s, 0 connexion restante, plafond jamais dépassé (test `pg-pool-concurrency-db.test.ts`).

## Compatibilité future avec le pooler en mode transaction (port 6543) — NON basculé
Garde-fou : `src/tests/pg-pooler-compat.test.ts` (aucun verrou de session, LISTEN/NOTIFY, requête préparée nommée, `SET` hors `LOCAL`, table TEMP dans le code d'exécution).

Incompatibilités restantes (code de **démarrage** uniquement) : `services/init-rls-setup.ts` (`SET ROLE`/`RESET ROLE` de sonde), `services/init-data-tables.ts` (table TEMP de session d'une migration), `rls-enforcement.ts` / `probeAppUserRole`, `migrate.ts`. Ces étapes doivent garder une connexion directe ou en mode session ; le trafic applicatif pourra alors passer en mode transaction.

Autres points à vérifier avant la bascule : transactions longues `pending-signup-stripe-customer.ts` et `ensure-stripe-customer.ts` (transaction + verrou de transaction maintenus pendant un appel Stripe — conservé volontairement : protège contre les doublons de clients Stripe ; à repenser avec une réclamation durable avant toute montée en charge).

Étape de bascule suggérée (hors périmètre) : deux URL (`DATABASE_URL` runtime en 6543, URL session/directe pour `migrate` et le démarrage), puis augmenter `PG_POOL_MAX` seulement si `waitingCount`/p95 le justifie.

## Portage vers Flowpoint (production) — écarts volontaires
- **Taille du pool inchangée** (`max: 20`, aucune variable `PG_POOL_MAX` en production) : le portage n'ajoute que les compteurs du pool et ne modifie aucune configuration d'infrastructure. Réduire le pool est une décision séparée, à prendre après lecture de `pool` dans `/admin/db-check`.
- **Tâches à la minute : 3** (5 s, 20 s, 35 s) et 2 tâches à 6 h (65 s, 80 s). La tâche « workflows planifiés » n'existe pas dans Flowpoint.
- **Démarrage** : `startPoolMonitor()` + `startBackgroundJobs()` (`DISABLE_BACKGROUND_JOBS` toujours respecté pour les tâches de fond).
- **Seule migration** : table `ai_operation_leases` (vide, RLS + 4 politiques, créée au démarrage). Aucune table existante modifiée. Retour arrière : redéployer l'ancien commit ; la table reste, inoffensive.
- **Billing** : `ensure-stripe-customer` ne retient plus de connexion pendant les appels Stripe (écriture courte sous verrou advisory, convergence vers un seul Customer) ; `checkout-session` ne garde plus de transaction pendant les `retrieve` Stripe. Clés d'idempotence Stripe inchangées.
