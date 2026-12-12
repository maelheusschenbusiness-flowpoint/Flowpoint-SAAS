# Artefact CI `vitest-resultats-<sha>` (schéma stable)

Publié par le job « Types, build, tests » de `.github/workflows/ci.yml`, **même en cas d'échec** (`if: always()`), conservé **90 jours**.

- Nom : `vitest-resultats-<sha>`, où `<sha>` est le SHA de tête de la PR (`pull_request.head.sha`) ou, hors PR, `GITHUB_SHA` (40 caractères).
- Contenu (à la racine de l'artefact) :
  - `resultats-ci.json` : rapport natif du rapporteur `json` de vitest 4 (format Jest) :
    `numTotalTestSuites, numPassedTests, numFailedTests, numPendingTests, numTodoTests, numTotalTests, success, startTime, testResults[]` ;
    `testResults[i] = { name: <chemin absolu du fichier>, status: "passed"|"failed", message, startTime, endTime, assertionResults[] }` ;
    `assertionResults[j] = { ancestorTitles[], title, fullName, status: "passed"|"failed"|"pending"|"skipped"|"todo", duration, failureMessages[] }`.
    Chemin relatif d'un fichier : partie après `/artifacts/api-server/` (le paquet voisin apparaît en `.../lib/db/src/...`).
  - `resultats-ci.meta.json` (schéma `flowpoint.vitest-ci-meta/1`) :
    `{ schema, sha, github_sha, ref, run_id, run_attempt, repository, rapport_present, succes, fichiers, tests: { total, reussis, echoues, ignores, todo }, genere_le }`.
    `sha` = SHA testé (tête de PR) ; `github_sha` = commit de fusion synthétique d'une PR.

Récupération :
```bash
gh run download <run_id> -R maelheusschenbusiness-flowpoint/Flowpoint-SAAS -n vitest-resultats-<sha> -D out
gh api repos/maelheusschenbusiness-flowpoint/Flowpoint-SAAS/actions/runs/<run_id>/artifacts
```
