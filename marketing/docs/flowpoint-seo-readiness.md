# Inventaire SEO avant migration Render

Photographie prise le 2 décembre 2026. Ce rapport distingue le code de la
branche `marketing-render-staging` (SHA de départ
`654194511e2ae963ff035e22ae3f3a2dfe7f3ea0`) des réponses publiques observées
sur le staging Render. Le staging ne publie pas son SHA de build : ses mesures
décrivent donc le service observé, sans prouver à quel commit il correspond.
La PR #574 est déjà fusionnée dans la branche cible. La PR #556 est toujours
ouverte; ses changements propres au cutover ne sont pas repris ici. La branche
de la PR #556 contient aussi la PR #574 fusionnée, déjà présente dans la base
de cette PR et non réimplémentée.

## Résumé des constats et corrections

| Zone | Constat mesuré | Traitement dans cette branche |
| --- | --- | --- |
| Accueil | Le HTML SSR du staging avait deux `<h1>` : celui de la nouvelle landing et celui du composant `Current` intégré plus bas. | Le second titre devient un `<h2>`. Le test SSR exige un seul `<h1>` sur chaque route publique. |
| 404 | La réponse a bien le statut HTTP 404, `noindex,follow` et aucun canonical, mais son titre et sa description étaient en français alors que le contenu de la page est en anglais. | Les métadonnées de secours sont maintenant en anglais; le test vérifie aussi l’absence de canonical trompeur. |
| 38 articles | Les URL canoniques anglaises, les anciennes URL, les liens de cluster, les breadcrumbs JSON-LD et les métadonnées étaient déjà gérés par le code de la branche cible et la correction fusionnée de la PR #574. | Aucun doublon de cette correction; les anciennes URL restent accessibles et portent le canonical anglais prévu. |
| Pages et signaux | Après correction, les 55 URL canoniques ont exactement un H1 et au moins un H2 en SSR; titres, descriptions, canonicals, `hreflang`, métadonnées sociales et JSON-LD sont cohérents. | Le validateur vérifie désormais toutes les URL du sitemap, pas seulement les articles. |

## Inventaire des URL publiques

Le sitemap public observé contient 55 URL canoniques, toutes en HTTPS sur
`flowpoint.pro` :

- Pages d’accueil, commerciales et institutionnelles (16) :
  `/`, `/features`, `/seo-audit`, `/free-seo-audit`, `/local-seo`,
  `/website-monitoring`, `/seo-reporting`, `/competitor-analysis`, `/pricing`,
  `/benefits`, `/about`, `/contact`, `/updates`, `/careers`, `/legal-notice`,
  `/legal-information`.
- Hub de ressources (1) : `/resources`.
- Articles SEO (38), publiés dans cinq clusters :
  - Audit : `/resources/how-to-perform-website-seo-audit`,
    `/resources/technical-seo-audit-checklist`,
    `/resources/interpret-seo-audit-results`,
    `/resources/seo-content-audit`,
    `/resources/small-business-seo-audit-priorities`,
    `/resources/website-seo-audit-frequency`.
  - SEO local : `/resources/local-seo-guide`,
    `/resources/optimize-google-business-profile`,
    `/resources/local-seo-audit`, `/resources/google-maps-rankings`,
    `/resources/local-seo-keywords`, `/resources/local-seo-pages`,
    `/resources/google-reviews-local-seo`,
    `/resources/local-seo-rank-tracking`.
  - Monitoring : `/resources/seo-monitoring-guide`,
    `/resources/website-monitoring-metrics`,
    `/resources/website-uptime-monitoring`,
    `/resources/website-monitoring-alerts`,
    `/resources/website-performance-tracking`,
    `/resources/automated-seo-monitoring`,
    `/resources/seo-audit-vs-monitoring`,
    `/resources/choose-seo-monitoring-tool`.
  - Reporting : `/resources/seo-reporting-guide`,
    `/resources/automated-seo-report`, `/resources/seo-kpi-dashboard`,
    `/resources/google-search-console-report`,
    `/resources/small-business-seo-reporting`,
    `/resources/monthly-seo-report`, `/resources/client-seo-reporting`,
    `/resources/choose-seo-reporting-tool`.
  - Analyse concurrentielle : `/resources/seo-competitor-analysis-guide`,
    `/resources/identify-seo-competitors`,
    `/resources/competitor-keyword-analysis`,
    `/resources/competitor-content-analysis`,
    `/resources/seo-benchmark-metrics`,
    `/resources/competitor-backlink-analysis`,
    `/resources/competitor-seo-opportunities`,
    `/resources/choose-seo-competitor-analysis-tool`.

Sur le staging, 142 chemins attendus ont été sondés : URL du sitemap, routes
publiques définies dans le serveur et anciennes URL d’articles. Ils ont tous
répondu HTTP 200. Les routes d’articles historiques (76 variantes sous
`/resources/` et `/ressources/`) sont volontairement conservées en 200 avec le
canonical anglais; les alias français des pages principales ont également un
canonical vers leur page anglaise. Ce choix préserve les URL déjà partagées
plutôt que de les supprimer ou de les rediriger sans preuve de bénéfice.

Les contrôles complets vérifient, pour chaque URL canonique du sitemap, le
statut, le HTML SSR sans navigateur, le titre, la description, les H1/H2, le
canonical, les deux liens `hreflang` (`en` et `x-default`), Open Graph,
Twitter, les JSON-LD et les liens internes. Les titres et descriptions des
pages canoniques sont uniques. Chaque article est lié depuis le hub, vers au
moins un article de son cluster et vers sa page produit parent. Les 57
destinations internes découvertes par le validateur répondent par un statut
autorisé.

Les pages de confirmation `/thank-you` et `/merci` ne figurent pas dans le
sitemap et restent `noindex`; elles servent le parcours de conversion. Les
routes de brouillon/test répondent 404. Une URL inconnue répond également 404,
porte `noindex` et n’a pas de canonical : aucune soft 404 n’a été observée.
`/favicon.ico` effectue une redirection 302 vers `/favicon.png?v=3`; aucune
redirection n’a été observée pour les URL publiques ni leurs alias.

## Sitemap, robots et découvrabilité IA

- Le sitemap source liste les pages principales et le hub; le serveur y ajoute
  les 38 articles publiés. Le sitemap rendu contient 55 URL uniques, toutes
  canoniques sur `https://flowpoint.pro`, sans URL Render, Replit ou de staging.
- `/robots.txt` répond HTTP 200 et autorise l’exploration générale, avec une
  directive vers `https://flowpoint.pro/sitemap.xml`.
- Le staging observé renvoie `X-Robots-Tag: noindex, nofollow`, y compris sur
  les pages, ressources et fichiers de découverte. Cela laisse les crawlers
  consulter la directive noindex sans rendre le staging indexable.
- `llms.txt` répond HTTP 200 et ne contient que des URL de production. Il
  fournit déjà une présentation concise des pages produit, ressources et
  informations légales. Les robots IA suivent actuellement la règle générale
  `User-agent: *`; aucun choix explicite d’exclusion de modèles n’a été fourni.
  Le fichier existant est pertinent; pas de `llms-full.txt` ni de pages
  génériques ajoutés.

## Intention commerciale et risque de cannibalisation

Les trois pages liées à l’audit ont des intentions distinctes et sont
conservées :

- `/seo-audit` présente le logiciel d’audit et ses fonctions;
- `/free-seo-audit` décrit le contrôle gratuit d’une seule page, avec ses
  limites;
- `/resources/how-to-perform-website-seo-audit` explique une méthode
  éditoriale d’audit.

Le maillage actuel relie l’outil gratuit, le produit et les guides techniques.
Les ressources sont regroupées dans cinq clusters, et chaque article relie son
parent commercial. La stratégie existante exclut déjà les pages génériques
redondantes telles que `/website-seo-checker` et `/technical-seo-audit`.
Aucune affirmation, statistique, note client, remise ou prix nouveau n’a été
introduit.

## Mesures de performance disponibles

Mesures de laboratoire HTTP, cinq lectures par URL, le 2 décembre 2026. Les
temps sont des durées totales de `curl`/`urllib` depuis cet environnement, pas
des Core Web Vitals. Le staging distant et le serveur local ne sont pas des
environnements comparables.

| URL | Staging avant (médiane, ms / octets HTML) | Build candidat local après (médiane, ms / octets HTML) |
| --- | ---: | ---: |
| `/` | 247,1 / 84 799 | 9,38 / 84 799 |
| `/seo-audit` | 245,3 / 50 690 | 4,08 / 50 690 |
| `/resources/how-to-perform-website-seo-audit` | 222,7 / 43 654 | 2,06 / 43 654 |
| 404 inconnue | 11448 octets | 11433 octets |

L’écart de temps provient du réseau et du lieu d’exécution; il ne démontre pas
un gain de performance. Le H1→H2 ne change pas la taille du HTML d’accueil; le
corps de la même route 404 mesurée sur les deux versions passe de 11 448 à
11 433 octets. Le build
rapporte un bundle JavaScript principal de 631,26 kB (168,25 kB gzip) et affiche
un avertissement de chunk supérieur à 500 kB; aucune dépendance ni séparation
de bundle n’a été ajoutée dans ce travail SEO.

Aucune donnée terrain CrUX, Search Console ou Bing Webmaster Tools n’était
disponible dans ce workspace. Aucune mesure de trafic ou de classement n’est
déduite des mesures HTTP.

## Validations

Exécutées depuis `marketing/` sur le build candidat local :

- `corepack pnpm run build` — réussi; le build avertit d’un chunk JavaScript
  supérieur à 500 kB.
- `corepack pnpm run check` — réussi.
- `corepack pnpm exec tsx --test scripts/seo-metadata.test.ts` — 18 tests
  réussis.
- `corepack pnpm exec tsx --test scripts/public-content-rendering.test.tsx`
  — 26 tests réussis, avec contrôle d’un seul H1 et d’une 404 anglaise.
- `python3 scripts/validate-seo.py --base-url http://127.0.0.1:5188
  --timeout 10` — réussi : 55/55 URL du sitemap, 57 destinations internes,
  JSON-LD valide, liens, robots, sitemap, `llms.txt` et 404 contrôlés.
- `python3 -m py_compile scripts/validate-seo.py` et `git diff --check` —
  réussis.

Le même validateur appliqué au staging avant intégration confirme 55/55 URL,
les 57 liens et le sitemap, mais relève encore les deux défauts corrigés dans
le build candidat : le H1 dupliqué de l’accueil et le titre de 404 français.
Comme aucun déploiement n’a été autorisé, le staging n’a pas été modifié et
doit être revalidé après intégration/déploiement approuvé.

## Checklist après migration — Google et Bing

À réaliser après la bascule autorisée, sans soumettre les URL de staging :

1. Vérifier que `https://flowpoint.pro/` répond en HTTPS, que le canonical est
   `https://flowpoint.pro/`, que le HTML est indexable et que la réponse
   production ne porte plus `X-Robots-Tag: noindex`.
2. Vérifier la redirection `www` vers l’apex et tester `/robots.txt`,
   `/sitemap.xml`, `/llms.txt`, une page commerciale, `/resources`, un article,
   une ancienne URL d’article et une URL inconnue.
3. Dans Google Search Console et Bing Webmaster Tools, conserver/valider la
   propriété du domaine et soumettre `https://flowpoint.pro/sitemap.xml`.
4. Inspecter une page produit, `/free-seo-audit`, le hub, un article et une
   ancienne URL : confirmer l’indexation du canonical anglais et l’exclusion
   correcte de `/thank-you` et `/merci`.
5. Contrôler les rapports de pages indexées, doublons/canonicals alternatifs,
   redirections, 404 et soft 404 après le premier recrawl; comparer ensuite
   impressions et clics avec la période précédant la migration.
6. Refaire le relevé de performance mobile depuis les données terrain
   disponibles (CrUX/Search Console) après leur délai de collecte; ne pas
   assimiler les mesures HTTP de laboratoire à des Core Web Vitals.

## Fichiers de cette PR et limites

Fichiers modifiés : `client/src/components/home/flowpoint-landing/Current.tsx`,
`server/seo-metadata.ts`, `scripts/seo-metadata.test.ts`,
`scripts/public-content-rendering.test.tsx` et `scripts/validate-seo.py`, ainsi
que ce rapport.

Blocage restant : la PR #556 est toujours ouverte et le staging observé n’a
pas été redéployé. Après intégration de la présente PR, un déploiement de
staging approuvé devra confirmer le nouveau H1, les métadonnées 404 et le
maintien de `noindex`. Aucune action DNS, Cloudflare, production, publication
ou fusion n’a été exécutée.
