# Latence dashboard TEST — Render (Oregon) ↔ Supabase (Francfort)

Mesures du 08/12/2026 sur `flowpoint-test.onrender.com` (aucune migration effectuée).

## Constat
- Service Render `flowpoint-test` : région **oregon** (`0.5c-512mb`, 1 instance).
- Base Supabase `Flowpoint test` : région **eu-central-1** (Francfort). Écart réseau estimé à ~140–160 ms par aller-retour SQL.
- Endpoints sans base (`/api/health`, `/api/plans/catalog`) : ~0,2 s. Endpoints authentifiés avec base : 1,2–3,5 s.
- `/api/me` : ~5,0 s avant correctifs, 2,3–2,9 s après (`ae25024e`).

## Chronologie du chargement dashboard (compte connecté, Playwright, secondes depuis la navigation)
| Étape | Ultra | Pro | Standard |
|---|---|---|---|
| Squelette de navigation prêt | 2,5 | 2,4 | 2,6 |
| `/api/auth/session-restore` | 2,7 | 2,7 | 2,8 |
| 1re réponse `/api/me` | 10,1 | 10,0 | 10,0 |
| Catalogue `/api/plans/catalog` | 11,1 | 10,8 | 10,7 |
| Page Add-ons rendue (32 cartes) | 18,5 | 18,0 | 18,2 |

Le dashboard émet des dizaines de requêtes en parallèle au démarrage ; chacune ouvre une transaction (`BEGIN`, `SET LOCAL app.current_org_id`, `SET LOCAL ROLE`, requête, `COMMIT`) et occupe une connexion du pool (max 15 côté pooler Supabase). Le coût dominant est donc **nombre de requêtes × latence réseau**, aggravé par la file d'attente sur le pool.

## Déjà fait (sans changer la sécurité)
- `withOrgDb` : `BEGIN` + `SET LOCAL` (+ `SET ROLE`) en un seul aller-retour (mêmes instructions, même ordre, mêmes garanties RLS).
- `/api/me` : une seule lecture de `user_prefs` (au lieu de 3), quota DataForSEO en parallèle.

## Gains possibles en rapprochant les régions (non appliqué)
Option A — déplacer le service Render en **Frankfurt** (même région que la base) : RTT SQL ~1–5 ms au lieu de ~150 ms. Estimation : `/api/me` ≈ 0,15–0,4 s, 1re réponse `/api/me` ≈ 3 s, page Add-ons rendue ≈ 4–6 s (contre ~18 s). Sur Render, la région d'un service existant ne se change pas : il faut recréer le service (nouvelles variables, domaine, webhook Stripe inchangé tant que l'URL reste la même).
Option B — déplacer la base de test vers `us-west-1` (Oregon) : même gain, mais nécessite un nouveau projet Supabase et une restauration des données, plus lourd.
Option C — garder les régions, réduire encore les allers-retours : supprimer le `SET LOCAL ROLE` (inutile quand `app_user` n'est pas utilisable sur Supabase, déjà le cas), regrouper les lectures de `/api/me` et du démarrage dashboard en un endpoint unique. Gain estimé : −30 à −50 %.

Recommandation : option A pour TEST (et vérifier la région de Main avant toute décision de production, dont la base est un projet distinct).
