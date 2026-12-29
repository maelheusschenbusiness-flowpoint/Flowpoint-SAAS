/**
 * Executeur SQL lie a une organisation pour les outils de l'agent IA.
 *
 * Les outils s'executent pour UNE organisation, a la demande d'un utilisateur
 * authentifie (chat IA, confirmation de proposition, annulation). Chaque requete
 * passe donc par `withOrgDb(orgId, ...)` : transaction courte, `SET LOCAL
 * app.current_org_id`, puis `SET LOCAL ROLE app_user` (RLS evaluee, BYPASSRLS
 * inactif). Aucune transaction n'est conservee entre deux requetes : les outils
 * longs (crawl, PageSpeed, appel LLM) ne retiennent donc pas de connexion.
 *
 * Les filtres `org_id = $n` explicites des requetes restent en place : la RLS
 * s'ajoute (defense en profondeur), elle ne les remplace pas.
 */
import { withOrgDb, type Queryable } from "@workspace/db";
import type { QueryResult } from "pg";

export function orgQueryable(orgId: string): Queryable {
  return {
    query: ((text: string, values?: unknown[]): Promise<QueryResult> =>
      withOrgDb(orgId, (client) =>
        values !== undefined ? client.query(text, values) : client.query(text),
      )) as Queryable["query"],
  };
}
