# Stratégie durable de promotion `Test-Replit` -> `Flowpoint` (version courte)

Proposition au propriétaire, 25/12/2026. Aucune protection GitHub n'est modifiée : tout ce qui suit est à décider et à activer par vous.

## 1. Pourquoi la divergence s'est produite (faits relevés)

1. **Deux lignes de développement sans retour périodique.** Test-Replit a été réinitialisé sur Flowpoint en septembre (#39, #44, #47) ; la base commune actuelle date du 01/10 (#115). Depuis, Test-Replit a reçu 327 PR fusionnées et Flowpoint 88. Les « 3 588 contre 306 commits » sont gonflés par l'historique des branches et les commits automatiques : le vrai écart est de **841 fichiers** (476 absents de Flowpoint, 253 modifiés des deux côtés, 112 propres à Flowpoint).
2. **Test-Replit est à la fois recette et source de vérité.** Les correctifs y ont été écrits d'abord, puis réécrits à la main pour Flowpoint (mêmes correctifs en double : #402/#407, #511/#515, #278/#280, #274/#275, #496/#545). Chaque double est une chance de divergence.
3. **Promotion par gros lots, abandonnés ou arrêtés.** Portages d'add-ons ouverts en brouillon « NE PAS FUSIONNER » (#507, #517), pages publiques en anglais (#476), lot de sécurité intégré à Test-Replit par une PR « INTÉGRATION — NE PAS FUSIONNER » (#390) mais jamais promu ; intégration GitHub arrêtée (#610).
4. **Fonctionnalités développées des deux côtés.** Flowpoint a ajouté AI Content Strategist, SAML, CRM, GBP, Market Intelligence, Behavioral CRO que Test-Replit n'a pas : une fusion globale les supprimerait.
5. **Aucun registre ni définition de « validé ».** Le statut d'une fonctionnalité n'existait que dans des documents datés (matrices, certifications). La CI n'a existé qu'à partir du 18/10 (#165) et ne regarde pas l'écart entre branches.

## 2. Règles proposées (simples)

- **R1. Flowpoint est le tronc.** Toute fonctionnalité naît d'une branche courte (5 jours ouvrés maximum) créée depuis `Flowpoint`, une fonctionnalité = une PR, migrations dans leur propre PR.
- **R2. Test-Replit = recette reconstructible.** Elle ne reçoit jamais de travail en premier : on y déploie la branche de fonctionnalité (fusion non écrasante) pour certifier, puis **la même branche, au même commit certifié**, est promue par PR vers Flowpoint. Jamais de PR « portage depuis Test-Replit ».
- **R3. Retour hebdomadaire.** Chaque lundi, Flowpoint est fusionné dans Test-Replit (l'écart de base reste inférieur à 7 jours) ; en cas de dérive, Test-Replit est remise à zéro depuis Flowpoint + branches en cours (opération décidée par vous, hors périmètre de ce document).
- **R4. Correctifs urgents sur Flowpoint d'abord**, puis redescendus par R3.
- **R5. « Validé » = quatre preuves** : CI verte ; fiche de portage remplie ; certification adaptée (Stripe TEST pour la facturation, navigateur pour le tunnel, tests d'isolation pour la sécurité) notée avec le SHA exact ; votre accord. « Promu » = fusionné dans Flowpoint, date inscrite au registre.
- **R6. Cadence.** Fenêtre de promotion hebdomadaire (un jour fixe) ; au plus 5 fonctionnalités « validées non promues » à tout moment ; rien de « validé » ne dépasse 14 jours sans promotion ou abandon.
- **R7. Registre versionné** `docs/REGISTRE-PROMOTION.json` : id, PR, statut (`en_recette`, `valide`, `promu`, `abandonne`, `experimental`), SHA certifié, date de validation, date de promotion, dépendances, migrations. Il est initialisé à partir de `docs/BETA2-ECARTS-FONCTIONNELS.json` (57 fonctionnalités).

## 3. Contrôles intégrés à la CI existante (aucun nouveau job)

Tous s'ajoutent comme étapes courtes du job `verification` de `.github/workflows/ci.yml`, ou comme fichiers de test dans la liste `include` de `vitest.config.ts` (déjà exécutée).

| # | Contrôle | Mise en oeuvre | Effet |
|---|---|---|---|
| C1 | Migrations : numéro unique, migrations historiques gelées | test vitest : unicité des préfixes numériques (les doublons historiques 010 et 014 sont listés en exception), toute nouvelle migration > numéro maximal, empreintes SHA-256 des fichiers déjà appliqués comparées à un manifeste versionné | Fait échouer toute réécriture ou renumérotation d'une migration appliquée |
| C2 | Compatibilité avec le schéma réel de production | test vitest : après `pnpm run migrate` (déjà dans la CI), vérifie la présence des colonnes/tables/index d'un instantané `schema-production.json` (relevé en lecture seule) et que chaque migration est rejouable | Détecte un écart entre dépôt et production |
| C3 | Écart de chemins sensibles entre branches | étape de 10 s : `git fetch --depth=1 origin Flowpoint Test-Replit` puis `git diff --name-only origin/Flowpoint origin/Test-Replit -- <chemins sensibles>` (webhook Stripe, public-billing, auth, plans, middlewares, migrations, pages du tunnel) ; annotation `::warning::` au-delà de 30 fichiers, échec au-delà d'un seuil que vous fixez (aujourd'hui **65**) | Rend l'écart visible à chaque PR sans le bloquer au départ |
| C4 | Registre cohérent | test vitest : JSON valide, ids uniques, dépendances existantes, aucun « valide » de plus de 14 jours (par date inscrite, déterministe sur `Date.now()` injecté) | Empêche les lots oubliés |
| C5 | Fiche de portage dans toute PR | `.github/pull_request_template.md` (gratuit) avec « Fiche : ID du registre / état : recette / validé / promu / dépendances / migrations » ; étape de 1 s qui échoue si le corps de PR ne contient pas `Fiche :` | Rend l'état de promotion obligatoire |
| C6 | Fichiers propres à Flowpoint préservés | test vitest : liste de garde (les 112 fichiers du JSON) doit exister | Bloque une fusion globale accidentelle |

Propositions de protection (à décider par vous, rien n'est appliqué) : exiger le contrôle `Types, build, tests` sur `Flowpoint` ; interdire la fusion d'une PR dont la base est `Test-Replit` vers `Flowpoint`.

## 4. Impact sur les minutes GitHub Actions

Une exécution de CI dure aujourd'hui 150 à 200 s (maximum observé 442 s), facturée 3 à 8 minutes. Les contrôles ajoutent environ 10 s (C3) + 5 s de tests (C1, C2, C4, C6) + 1 s (C5), soit **moins de 20 s par exécution**, absorbées par l'arrondi à la minute dans la plupart des cas : **surcoût attendu nul à inférieur à 0,3 min par exécution, aucun nouveau workflow, aucun déclencheur supplémentaire** (le `concurrency` existant continue d'annuler les exécutions obsolètes). Les suites de certification Playwright restent hors CI (rejeu manuel local ou sur Render Test).

## 5. Mise en place

Étape 1 (avec le lot de migrations) : C1, C2, C6 et le registre initial. Étape 2 : C3 en mode alerte et le gabarit de PR (C5). Étape 3 : C4 et seuil bloquant de C3 une fois l'écart ramené sous 15 fichiers sensibles. Estimation : 3 jours-agent, à inclure dans le total de l'inventaire.
