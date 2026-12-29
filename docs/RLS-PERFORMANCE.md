# RLS — performance (banc local rejouable)

Script : `artifacts/api-server/tools/rls-bench.mjs` (`DATABASE_URL=postgresql://... node tools/rls-bench.mjs [--orgs 120] [--iters 2000] [--concurrency 8] [--par-clients 50] [--json out.json]`). Refuse toute base non locale ; charge ≥ 100 organisations et 60 000 lignes (monitors 10 000, audits 15 000, tracked_keywords 15 000, notifications 20 000) dans les VRAIES tables (index `org_id` et politiques de production), puis supprime ses lignes `bench-org-*`.
**Limites** : base locale PostgreSQL 16.15, 4 coeurs, client et serveur sur la meme machine (latence reseau ~0,03 ms contre ~0,5-2 ms vers le pooler Supabase), 60 000 lignes (la production est plus grosse), cache chaud, connexion superuser pour le mode A. Ce n'est PAS une mesure de production.

Modes : (A) « GUC seul » = connexion privilegiee, `BEGIN; SET LOCAL guc; requete; COMMIT` ; (B) = idem + `SET LOCAL ROLE app_user` (RLS appliquee). 2 000 iterations par mode et par requete (blocs A/B alternes de 250, 300 de chauffe), 3 executions, mediane des executions.

## 1. Latence sequentielle, requete AVEC filtre `org_id` applicatif (cas reel du code), ms
| Requete | p50 A | p50 B | p95 A | p95 B | p99 A | p99 B | surcout p50 |
|---|---|---|---|---|---|---|---|
| monitors (liste 50) | 0,43 | 0,52 | 0,82 | 0,87 | 1,64 | 1,33 | +0,09 (+22 %) |
| audits (agregat 90 j) | 0,46 | 0,54 | 0,64 | 0,72 | 0,78 | 0,89 | +0,08 (+18 %) |
| tracked_keywords (top 20) | 0,45 | 0,53 | 0,64 | 0,75 | 0,89 | 0,88 | +0,08 (+17 %) |
| notifications (flux 50) | 0,66 | 0,76 | 0,96 | 1,05 | 1,25 | 1,46 | +0,09 (+14 %) |
| transaction vide `SELECT 1` | 0,155 | 0,196 | 0,21 | 0,26 | 0,25 | 0,31 | +0,04 (+26 %) |
Ordre de grandeur : **+0,04 a +0,1 ms par transaction** (cout fixe du changement de role + evaluation de la politique), p99 dans le bruit. Debit mixte (8 connexions, petites requetes) : A ≈ 6 250 tx/s, B ≈ 5 300 tx/s (−15 %), mediane de 6 mesures.

## 2. Concurrence : 50 clients, 100+ organisations, 10 000 transactions (acquisition de connexion incluse)
| Pool | Mode | tx/s | p50 | p95 | p99 | file d'attente max |
|---|---|---|---|---|---|---|
| 20 (production) | A | 3 350 / 3 638 | 14,2 / 13,0 | 21,6 / 19,5 | 27,4 / 23,4 | 30 |
| 20 | B | 3 320 / 3 623 | 13,9 / 13,1 | 23,0 / 19,8 | 29,7 / 23,5 | 30 |
| 50 | A | 3 114 / 3 180 | 15,0 / 14,7 | 23,9 / 22,7 | 32,0 / 29,1 | 0 |
| 50 | B | 2 865 / 2 831 | 16,1 / 16,6 | 24,9 / 25,4 | 34,9 / 33,9 | 0 |
(deux executions par case.) Le pool de 20 sature a 50 clients (30 en attente) : la latence est dominee par la file, **le surcout RLS y est indiscernable** ; avec un pool de 50 (CPU serveur sature) il est de 5-10 % en debit. Le pool de 20 donne un debit equivalent au pool de 50 : ne pas l'agrandir pour la RLS.

## 3. Plans EXPLAIN (ANALYZE, BUFFERS) — l'index `org_id` est-il utilise sous RLS ?
- **Avec filtre `org_id = $1` explicite** : OUI (`Bitmap Index Scan on monitors_org_id_idx`, `tracked_keywords_org_active_idx`, `audits_org_id_idx` ; 86 a 127 buffers). La politique n'est qu'un `Filter` residuel. Mais le planificateur estime **1 ligne** (contre 84-125 reelles) a cause de `COALESCE(...) = current_setting()` : risque de mauvais plans en jointure.
- **RLS seule (requete sans `org_id`)** : NON — `Seq Scan` + `Filter: COALESCE(org_id,'default') = current_setting(...)` : la politique `COALESCE` n'est pas sargable. p50 : monitors 2,1 ms, audits 3,3, keywords 3,0, notifications 4,7 (**×5 a ×8** vs filtre explicite), croissance lineaire avec la table.
- **Politique sargable (`org_id = current_setting('app.current_org_id', true)`)** : index utilise (`Index Cond: org_id = current_setting(...)`), p50 0,31 / 0,38 / 0,35 / 0,71 ms : retour au niveau du filtre explicite. Equivalent fonctionnel quand `org_id` est `NOT NULL` (cas de ces tables) ; 61 politiques de la base utilisent deja cette forme.
**Recommandation** : remplacer `COALESCE(org_id,'default')` par `org_id` sur les tables `org_id NOT NULL` (migration idempotente, a valider par la branche de couverture) AVANT de retirer les filtres applicatifs ; le banc (`--` section variante C) le rejoue et restaure les politiques d'origine.
