/**
 * Executeur de requetes lie a UNE organisation, execute sous RLS.
 *
 * Chaque `query()` ouvre `withOrgDb(orgId, ...)` : transaction courte,
 * `SET LOCAL app.current_org_id`, `SET LOCAL ROLE app_user` (quand le role est
 * utilisable). Aucune connexion n'est retenue entre deux appels, donc l'objet
 * peut etre conserve apres la reponse HTTP (taches en arriere-plan) et passe aux
 * services partages avec les workers (`db: Queryable = pool`) : un worker garde
 * `pool` par defaut (privilegie), une requete passe `orgScopedDb(orgId)`.
 *
 * Une instruction qui echoue n'invalide donc pas les suivantes (les
 * `.catch(() => {})` existants restent corrects).
 */
import { withOrgDb, type Queryable } from "@workspace/db";

export function orgScopedDb(orgId: string): Queryable {
  return {
    query: (text: unknown, values?: unknown) =>
      withOrgDb(orgId ?? "", (client) =>
        values === undefined
          ? (client.query as (t: unknown) => Promise<unknown>)(text)
          : (client.query as (t: unknown, v: unknown) => Promise<unknown>)(text, values),
      ),
  } as unknown as Queryable;
}
