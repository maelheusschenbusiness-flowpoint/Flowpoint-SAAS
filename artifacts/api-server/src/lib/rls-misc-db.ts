import { withOrgDb, type Queryable } from "@workspace/db";

/**
 * Executeur de requetes lie a UNE organisation : chaque `query` s'execute dans une transaction courte
 * `BEGIN; SET LOCAL app.current_org_id; SET LOCAL ROLE app_user; ...; COMMIT` (RLS appliquee des que le role
 * restreint est utilisable). A utiliser dans les services qui connaissent deja l'organisation (verifiee par
 * la session, la cle API, ou resolue par un jeton signe) mais n'ont pas acces a `req.orgDb`.
 * Pour plusieurs instructions dependantes (verrou, lecture puis ecriture) : `withOrgDb(orgId, client => ...)`.
 */
export function orgExecutor(orgId: string): Queryable {
  return { query: ((text: unknown, values?: unknown) =>
    withOrgDb(orgId, (client) => (client.query as (t: unknown, v?: unknown) => Promise<unknown>)(text, values))) as unknown as Queryable["query"] };
}

/**
 * Executeur lie a l'organisation de la requete (`req.orgDb`). Si le middleware dbContext n'est pas monte,
 * repli SUR LA RLS (executeur lie a `req.orgId`, 'default' sinon) et jamais sur le pool privilegie.
 */
export function requestExecutor(req: { orgDb?: (sql: string, values?: unknown[]) => Promise<unknown>; orgId?: string }): Queryable {
  const orgDb = req.orgDb;
  if (!orgDb) return orgExecutor(req.orgId ?? "default");
  return { query: ((text: string, values?: unknown[]) => orgDb.call(req, text, values)) as unknown as Queryable["query"] };
}
