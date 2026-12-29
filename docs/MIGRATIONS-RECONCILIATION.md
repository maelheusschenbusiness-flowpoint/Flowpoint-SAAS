# Réconciliation des migrations Test-Replit → Flowpoint

Branche `claude/mig-reconcile` (base `origin/Flowpoint`). **Aucune migration n'a été appliquée sur une base distante.**
Les lots 2 (facturation), 3 (sécurité) et 4 (inscription) dépendent de cette branche.

## 1. Comment le schéma est réellement construit (source de vérité)

| Étape | Où | Contenu |
|---|---|---|
| A | `pnpm run migrate` → `src/migrate.ts` | Séquence fermée : `init-rls-setup`, RLS, `init-data-tables`, `init-missions`, `init-automation`, `init-monitors`, **fichiers SQL nommés** (019, 020, 021, 005), `init-ai-migration`, RLS (2e passe), seeds, puis **[14] migrations de réconciliation 029+** |
| B | Démarrage de l'API (`src/index.ts`) | `init-*.ts` en `CREATE … IF NOT EXISTS` (self-healing). Ne lit **aucun** fichier SQL. |
| C | `migrations/*.sql` | Lus **uniquement** s'ils sont nommés par `migrate.ts` (005, 019-021) ou par le runner 029+. Les autres (001-004, 006-018, 024, 20260720) sont une **trace de référence**, exécutée par rien. |

**Règle durable (à respecter pour tout nouveau changement de schéma)**
1. Toute nouvelle évolution = **un nouveau fichier** `migrations/NNN_nom.sql` (NNN = numéro libre le plus élevé + 1, **jamais réutilisé**), **additif et idempotent**, déclaré dans `RECONCILE_MIGRATIONS` (`src/services/reconcile-migrations.ts`) et dans `MANIFEST.json` (`node tools/migration-manifest.mjs --add`), avec `rollback/NNN_nom.down.sql`.
2. Le code `init-*.ts` ne **crée plus** d'objet nouveau qui existe aussi dans une migration (sinon deux définitions divergent). Il peut garder son `IF NOT EXISTS` de rattrapage déjà en place ; le test `prod-schema-compat` détecte toute dérive de définition.
3. Une migration appliquée **ne se modifie jamais** (checksum au registre + manifeste figé + test CI).

Tables créées *uniquement* par un fichier SQL (et non par `init-*`) : `connectors`, `funnel_events`, `audit_trail`, `competitor_movements`, `cro_scores`, `gbp_locations`, `keyword_*`, `market_*`, `ranking_alerts`, `review_*` (005/019). Elles restent gérées par `migrate.ts` (étape [9]/[11]). Tout le reste vient de `init-*.ts` (≈140 `CREATE TABLE IF NOT EXISTS`).

## 2. Table de correspondance Test-Replit ↔ production ↔ Flowpoint

Numéros pris côté Flowpoint : 019/020/021 = `funnel_events*` (différents de Test-Replit 019-021). Test-Replit 025-028 : contenu différent → **ces numéros sont réservés et interdits** (test CI). Les migrations portées reçoivent **029+**.

| Test-Replit | Objet | État production (22/12) | Flowpoint (cette branche) |
|---|---|---|---|
| 019 `ai_usage_logs` idempotence (org_id, clé) | index `ai_usage_logs_org_idem_uidx` | **présent** | **032** : no-op en prod ; crée l'index (avec quarantaine des doublons, sans suppression) ailleurs. L'index global 016 n'est PAS supprimé (init-ai-migration le recrée : à traiter dans le lot 2) |
| 020 watermark d'événements | `organizations.last_subscription_event_at` | **absent** | **029** |
| 021 `current_period_end` + colonnes loadOrgData | colonnes | `current_period_end` présente | **029** (no-op si présentes) |
| 022 `sso_providers.provider` nullable | contrainte legacy | colonne absente du schéma prod | **033** (no-op en prod) |
| 023 `cancel_at_period_end` / `cancel_at` | colonnes | `cancel_at_period_end` présente | **029** |
| 024 `bs_monitor_ownership` | table | déjà sur Flowpoint | inchangée |
| 025 unicité e-mail propriétaire | index unique partiel | **absent**, 0 doublon | **034** (CONCURRENTLY, pré-contrôle, échec propre) |
| 026 RLS `activity_logs` | politiques `tenant_*` | 4 politiques `tenant_*` (fixture 19/12) | **non reprise** : déjà posées par `runRlsMigrationIfNeeded` ; PR RLS #636 ajoute `init-activity-logs-rls-policy.ts` → évite le doublon |
| 027 `ai_credit_refunds` | table | **absente** | **031** |
| 028 `past_due_since` | colonne + backfill | **absente** | **030** |
| diagnostics 025/026, a09 | lecture seule | — | `migrations/diagnostics/` + `tools/migration-preflight.mjs` |
| backup 025/026, down | — | — | `rollback/NNN_*.down.sql` (un par migration, garde-fous) |

## 3. Migrations 029-036 : détail

| N° | Fichier | Données modifiées | Verrous / durée estimée | Retour arrière |
|---|---|---|---|---|
| 029 | `organizations_billing_state_columns` | aucune (ADD COLUMN IF NOT EXISTS) | ACCESS EXCLUSIVE bref (ms), pas de réécriture | supprime seulement `last_subscription_event_at` (les autres colonnes préexistent en prod et sont conservées) |
| 030 | `organizations_past_due_since` | **UPDATE** : orgs `past_due` sans date → NOW() (début de grâce) ; appliquée **une seule fois** (registre) | bref ; table de quelques milliers de lignes | supprime la colonne (confirmation requise ; perd les dates) |
| 031 | `ai_credit_refunds` | aucune (nouvelle table, RLS + 4 politiques) | aucun verrou prolongé | DROP refusé si table non vide sans `allow_nonempty` |
| 032 | `ai_usage_logs_idempotency_org_scope` | aucune en prod (no-op) ; ailleurs : déplacement de clé des doublons, tracé | SHARE sur `ai_usage_logs` pendant la construction (seulement si l'index manque) | no-op par défaut (l'index préexiste) ; `confirm_drop_index=yes` sinon |
| 033 | `sso_providers_provider_nullable` | aucune (lève un NOT NULL) | ACCESS EXCLUSIVE bref | no-op volontaire |
| 034 | `organizations_owner_email_unique` (dormante) | aucune | `CREATE INDEX CONCURRENTLY` : ni lectures ni écritures bloquées, < 1 s | `DROP INDEX CONCURRENTLY` |
| 035 | `pending_signups_language` | aucune (colonne NULL) | ACCESS EXCLUSIVE bref | supprime la colonne (confirmation requise) |
| 036 | `billing_details` | aucune (2 colonnes JSONB NULL : `pending_signups`, `organizations`) | ACCESS EXCLUSIVE bref, pas de réécriture | supprime les colonnes (confirmation requise ; l'adresse et le Tax ID restent chez Stripe) |

**034 — comportement détaillé.** Index partiel `lower(owner_email)` hors `status='deleted'`, hors NULL et `''` (même nom/expression que Test-Replit 025). Casse ignorée ; les espaces de bord ne le sont pas (signalé par le préflight).
- **DORMANTE par défaut** : `migrate` ne l'applique que si `FP_RECONCILE_OWNER_EMAIL_UNIQUE=apply`. Cette activation est à demander seulement après déploiement du code qui (1) prend un verrou advisory par e-mail et réutilise l'organisation existante, (2) gère l'erreur PostgreSQL 23505 aux trois chemins d'insertion (`routes/auth.ts`, `routes/public-billing.ts` finalize-checkout, `routes/stripe-webhook.ts`) : ce code est celui de Test-Replit (commit 70c82e3f, A-06), à porter par les lots 3/4. Tant que ce code n'est pas là, ne PAS activer.
- **Doublons : aucune option pour les ignorer.** `FP_RECONCILE_OWNER_EMAIL_ON_DUPLICATE=skip` a été SUPPRIMÉE. Doublon ⇒ échec (code 1, nombre de groupes, aucun e-mail en clair), rien créé/modifié/supprimé.
- **Jamais de DROP d'un index valide.** Index existant valide : expression, prédicat et unicité sont vérifiés (`lower(owner_email)`, `WHERE owner_email IS NOT NULL AND <> '' AND status IS DISTINCT FROM 'deleted'`) ; conforme ⇒ adopté tel quel (même oid) ; différent ⇒ erreur sans suppression. Seul un index INVALIDE du nom attendu, non en cours de construction (`pg_stat_progress_create_index`) et sous le verrou des runners, est supprimé (`DROP INDEX CONCURRENTLY`) avant recréation.
- **Compatibilité avec le modèle multi-organisations / agence (étude).** Une même *personne* peut appartenir à plusieurs organisations (membre invité : `organization_members`, non concerné par l'index). En revanche le code Flowpoint traite l'e-mail propriétaire comme identifiant d'une seule organisation : au moins 10 recherches `WHERE lower(owner_email)=… LIMIT 1` (`admin.ts`, `public-billing.ts`, `stripe-webhook.ts`, `org-data.ts`), la création d'organisation à l'inscription la dérive de l'e-mail, et la réabonnement réutilise l'organisation. Les fonctions « agence » (portails clients, rapports) sont des sous-entités d'une organisation, pas des organisations propriétaires supplémentaires ; les organisations créées par l'admin sans e-mail ont `owner_email=''` (hors index). Conclusion : **compatible** avec le modèle actuel ; la suite complète (3 605 tests) passe avec l'index en place. Limite assumée : si le produit autorise un jour plusieurs organisations *possédées* par un même e-mail (consultant, agence multi-marques), remplacer l'index par une unicité `(lower(owner_email), <type/clé de marque>)` ou par une règle applicative — décision produit à prendre avant d'activer 034.

**036 `billing_details JSONB NULL`** (collecte de facturation au paiement, `docs/portage-lot4/CONTRAT-DONNEES-FACTURATION.md`) : additive, métadonnée seule, no-op si une table est absente ; remplie uniquement par l'étape de paiement (jamais par le formulaire d'inscription). Retour arrière : `rollback/036_…down.sql` (confirmation requise).

**035 `pending_signups.language TEXT NULL`** (demandée par #638) : additive, métadonnée seule, no-op si la table est absente ; NULL ⇒ le code applique la langue par défaut (anglais pour les nouveaux comptes) ; les comptes existants gardent leur langue. Retour arrière : `rollback/035_…down.sql` (confirmation requise).

## 4. Suivi versionné (registre) et mode strict

- Table `schema_migrations` (existante en prod : `id, migration_id, executed_at, checksum` ; colonne `duration_ms` ajoutée, additif) alimentée par le runner : identifiant, **checksum SHA-256**, date, durée.
- Fichier déjà appliqué ⇒ non rejoué ; fichier **modifié après application ⇒ échec** (toujours pour 029+ ; pour les migrations historiques amorcées `legacy-*` : échec si `FP_MIGRATIONS_STRICT=1` ou `CI=true`, avertissement sinon).
- **Amorçage rétro-compatible** : 005, 019, 020, 021 (déjà rejouées par `migrate.ts`) sont inscrites `legacy-*` si leur effet est constaté par une sonde SQL — jamais rejouées, jamais modifiées.
- `FP_MIGRATIONS_STRICT=1` : l'API refuse de démarrer si une migration enregistrée a changé (`src/index.ts`, inactif par défaut).
- `MANIFEST.json` fige les 31 fichiers SQL (checksum, rôle). Test CI `migrations-numbering.test.ts` : échec si fichier modifié/supprimé/renommé, non déclaré, numéro dupliqué (hors 010/014 historiques), numéro 025-028 réutilisé, retour arrière manquant. **Aucun workflow GitHub Actions ajouté** : tout est dans la suite vitest.

### Verrou des exécutions concurrentes
Verrou consultatif **transactionnel** (`pg_try_advisory_xact_lock`, clé `hashtext('flowpoint:reconcile-migrations')`) pris sur une connexion **dédiée** dont la transaction reste ouverte pendant tout le run ; le travail s'exécute sur une autre connexion. Attente max 120 s puis échec net. Pourquoi : (1) compatible avec le pooler Supabase en mode transaction (le backend est épinglé tant que la transaction est ouverte ; un verrou de *session* n'y est pas fiable et est interdit par `pg-pooler-compat`) ; (2) 034 (`CONCURRENTLY`) ne peut pas s'exécuter dans une transaction englobante, donc le verrou ne peut pas être pris sur la connexion de travail. Le verrou disparaît seul si le runner meurt ; avant chaque étape on vérifie que la connexion du verrou est vivante (coupure ou `idle_in_transaction_session_timeout` ⇒ arrêt avant toute écriture). Le runner consomme donc 2 connexions du pool.

## 5. Garde de production

`migrate.ts` n'applique 029+ **que si** `NODE_ENV !== 'production'` ou `FP_RECONCILE_MIGRATIONS=apply`. En production, par défaut : **mode report** (liste « EN ATTENTE », rien n'est écrit). `FP_RECONCILE_MIGRATIONS=off` force le report. En CI (`NODE_ENV=test`) 029-033 et 035 sont appliquées (034 reste dormante).

**Mode report = strictement lecture seule pour le runner 029+** (transaction `READ ONLY`, aucune création/ALTER du registre, aucun UPDATE de checksum, registre absent ou ancien toléré ; testé sous session `default_transaction_read_only=on`). **Il ne rend pas `migrate.ts` lui-même lecture seule** : les étapes historiques [2]-[13] (init-rls-setup, RLS, `init-*`, fichiers 005/019/020/021, seeds) écrivent à chaque exécution, y compris quand le runner est en report. Pour un contrôle sans aucune écriture, utiliser uniquement `tools/migration-preflight.mjs`.

## 6. Procédure pour le propriétaire (production)

1. **Pré-contrôle lecture seule** : `DATABASE_URL=<prod, rôle BYPASSRLS en lecture seule> node tools/migration-preflight.mjs --env production` (nom d'environnement obligatoire, liste blanche `production|test|local` ; la chaîne de connexion n'est jamais affichée ; lecture seule prouvée à chaque exécution ; tout BLOCK **ou WARN** ⇒ NO-GO ; rôle soumis à la RLS ⇒ BLOCK). Avant la fenêtre : `--dump-schema avant.json` sur la production ACTUELLE (métadonnées DDL, aucune donnée), puis `--schema-snapshot avant.json` juste avant d'appliquer (tout écart ⇒ NO-GO) (session `read_only`, aucun e-mail imprimé). Sortie `GO` (code 0) / `NO-GO` (code 2). Aussi disponibles : `migrations/diagnostics/034_detect_duplicate_org_owner_email.sql`, `a09_trialing_sans_souscription.sql`.
2. **Sauvegarde** : point de restauration Supabase / `pg_dump -Fc`.
3. **Fenêtre** : trafic faible (ex. nuit CET), hors batch de facturation ; aucune transaction > 1 min.
4. **Appliquer** (après autorisation) : pre-deploy `FP_RECONCILE_MIGRATIONS=apply node ./dist/migrate.mjs` (ou one-off Render). Durée attendue : quelques secondes.
5. **Contrôle** : `psql -X -f migrations/diagnostics/reconcile_postcheck.sql`, puis relancer le préflight (tout doit être « déjà appliquée »).
6. **Retour arrière** : `psql -v ON_ERROR_STOP=1 [-v confirm_…=yes] -f migrations/rollback/0NN_….down.sql` dans l'ordre inverse 034 → 029 (chaque script retire aussi sa ligne du registre). Avant tout retour arrière de 029-031, retirer le code des lots 2/3 qui lit ces objets.

## 7. Résultats de vérification (base locale PostgreSQL 16, CI = 17)

| Scénario | Résultat |
|---|---|
| (a) base vierge, `pnpm run migrate` | OK, 2 passages (2e : tout « déjà appliquée ») |
| (b) base simulant la prod (migrée par le code Flowpoint + 201 orgs, 1 000 journaux IA, 30 achats, 300 activités) | 029-035 appliquées ; empreinte md5 et comptes **identiques** avant/après sur colonnes d'origine ; rejeu idempotent ; `past_due_since` posé sur 50/50 orgs past_due, aucune autre |
| (c) retour arrière 034→029 puis rejeu | OK ; colonnes préexistantes conservées ; données identiques |
| (d) doublons owner_email (casse différente) | échec propre, 0 modification, 034 non enregistrée, 029-033 appliquées ; passe une fois corrigé ; index invalide récupéré |
| Schéma réel de prod (instantané 19/12, 155 tables) + chaîne complète | 0 objet perdu, 0 définition modifiée inattendue, idempotent. Ajouts : 3 tables, 34 colonnes, 9 index, 4 contraintes, 97 politiques, RLS renforcée sur ~127 tables |

**Constat à connaître (comportement existant de `migrate`, pas des migrations 029+)** : exécuter `pnpm run migrate` sur le schéma de production active `FORCE ROW LEVEL SECURITY` sur ~127 tables qui ne l'avaient pas, et `init-monitors` retire NOT NULL/DEFAULT de `monitors.uptime`. Sans effet avec le rôle de connexion BYPASSRLS de la production ; à prendre en compte avec le chantier RLS #636.
