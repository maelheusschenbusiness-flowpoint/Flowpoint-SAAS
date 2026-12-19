/**
 * Bail distribue pour les operations IA a un seul executant.
 *
 * Remplace `pg_advisory_lock` (verrou de SESSION). Ce dernier :
 *   - gardait une connexion du pool reservee pendant tout l'appel au
 *     fournisseur IA (plusieurs secondes), et autant de connexions bloquees que
 *     de requetes concurrentes en attente ;
 *   - ne fonctionne pas derriere le pooler Supabase en mode transaction
 *     (la session change d'une requete a l'autre) ;
 *   - restait pris si le processus mourait entre le verrou et le deverrouillage,
 *     tant que la connexion n'etait pas fermee.
 *
 * Ici le bail est une ligne `ai_operation_leases (org_id, lease_key)` :
 *   - acquisition atomique (`INSERT ... ON CONFLICT DO UPDATE ... WHERE expire`),
 *     donc un seul gagnant meme avec plusieurs instances ;
 *   - AUCUNE connexion ni transaction n'est conservee pendant l'appel externe :
 *     chaque operation (acquisition, renouvellement, liberation) est une courte
 *     transaction `withOrgDb`, isolee par organisation (RLS) ;
 *   - expiration automatique (TTL) : une instance morte libere le bail seule ;
 *   - renouvellement periodique tant que l'executant est vivant ;
 *   - les attentes interrogent la base a intervalle borne, sans connexion
 *     reservee entre deux interrogations.
 *
 * La protection contre la double consommation de credits ne repose PAS
 * uniquement sur le bail : l'enregistrement d'usage est idempotent
 * (`ai_usage_logs`, cle unique par organisation) et l'appelant relit le resultat
 * deja facture avant tout nouvel appel fournisseur. Le bail evite d'abord de
 * payer deux fois le fournisseur ; l'idempotence garantit qu'un bail expire par
 * accident ne debite jamais deux fois.
 */
import { randomUUID } from "node:crypto";
import { withOrgDb } from "@workspace/db";
import { logger } from "../lib/logger.js";

/** Levee quand le bail n'appartient plus a l'appelant (expire puis repris). */
export class AiLeaseLostError extends Error {
  constructor() { super("AI operation lease lost"); this.name = "AiLeaseLostError"; }
}

export interface AiOperationLease {
  readonly key: string;
  /**
   * Vrai des qu'une perte de propriete est CONNUE : renouvellement refuse (autre
   * proprietaire) ou aucun renouvellement reussi depuis plus d'un TTL.
   * Indicateur local, sans E/S : il ne remplace pas `lockInTransaction`.
   */
  isLost(): boolean;
  /**
   * A appeler EN PREMIER dans la courte transaction `withOrgDb` qui persiste le
   * resultat. Verrouille la ligne du bail (`FOR SHARE`) tant que le proprietaire
   * est le bon et que le bail n'a pas expire : un autre executant ne peut pas le
   * reprendre avant le COMMIT, donc aucune ecriture tardive n'est possible.
   * Leve `AiLeaseLostError` sinon — l'appelant n'ecrit alors rien.
   */
  lockInTransaction(client: { query: (sql: string, params: unknown[]) => Promise<{ rows: unknown[] }> }): Promise<void>;
  /** Verification ponctuelle (hors transaction), p. ex. avant l'appel fournisseur. */
  assertHeld(): Promise<void>;
  /** Libere le bail. Ne leve jamais. */
  release(): Promise<void>;
}

export type LeaseOutcome =
  | { status: "acquired"; lease: AiOperationLease }
  /** `onWait` a signale que le travail est deja fait par un autre executant. */
  | { status: "resolved" }
  | { status: "timeout" };

export interface AcquireOptions {
  /** Duree de vie du bail sans renouvellement. Defaut 90 s. */
  ttlMs?: number;
  /** Attente maximale avant abandon. Defaut 45 s. */
  maxWaitMs?: number;
  /** Intervalle entre deux tentatives. Defaut 750 ms. */
  pollMs?: number;
  /** Appelee apres chaque echec ; `true` = inutile d'attendre davantage. */
  onWait?: () => Promise<boolean>;
}

const DEFAULTS = { ttlMs: 90_000, maxWaitMs: 45_000, pollMs: 750 };

const sleep = (ms: number) => new Promise<void>((resolve) => {
  const t = setTimeout(resolve, ms);
  t.unref?.();
});

async function tryAcquire(orgId: string, key: string, owner: string, ttlMs: number): Promise<boolean> {
  const res = await withOrgDb(orgId, (c) => c.query(
    `INSERT INTO ai_operation_leases (org_id, lease_key, owner_token, acquired_at, expires_at)
     VALUES ($1, $2, $3, NOW(), NOW() + ($4::int * INTERVAL '1 millisecond'))
     ON CONFLICT (org_id, lease_key) DO UPDATE
       SET owner_token = EXCLUDED.owner_token,
           acquired_at = EXCLUDED.acquired_at,
           expires_at  = EXCLUDED.expires_at
       WHERE ai_operation_leases.expires_at <= NOW()
     RETURNING owner_token`,
    [orgId, key, owner, ttlMs],
  ));
  return res.rows.length === 1 && res.rows[0]?.["owner_token"] === owner;
}

export async function acquireAiOperationLease(
  orgId: string,
  key: string,
  options: AcquireOptions = {},
): Promise<LeaseOutcome> {
  const ttlMs = options.ttlMs ?? DEFAULTS.ttlMs;
  const maxWaitMs = options.maxWaitMs ?? DEFAULTS.maxWaitMs;
  const pollMs = options.pollMs ?? DEFAULTS.pollMs;
  const owner = randomUUID();
  const deadline = Date.now() + maxWaitMs;

  for (;;) {
    if (await tryAcquire(orgId, key, owner, ttlMs)) break;
    if (options.onWait && (await options.onWait())) return { status: "resolved" };
    if (Date.now() + pollMs > deadline) return { status: "timeout" };
    await sleep(pollMs);
  }

  let released = false;
  let lost = false;
  let lastRenewedAt = Date.now();
  const renewEveryMs = Math.max(1_000, Math.floor(ttlMs / 3));
  const HELD_SQL = `SELECT 1 FROM ai_operation_leases
                    WHERE org_id = $1 AND lease_key = $2 AND owner_token = $3 AND expires_at > NOW()`;
  const renewTimer = setInterval(() => {
    if (released) return;
    void withOrgDb(orgId, (c) => c.query(
      `UPDATE ai_operation_leases
       SET expires_at = NOW() + ($4::int * INTERVAL '1 millisecond')
       WHERE org_id = $1 AND lease_key = $2 AND owner_token = $3
       RETURNING 1`,
      [orgId, key, owner, ttlMs],
    )).then((r) => {
      if (r.rows.length === 0) {
        if (!released && !lost) {
          lost = true;
          logger.warn({ orgId }, "[ai-lease] bail perdu avant la fin de l'operation (ecritures differees protegees, idempotence d'usage active)");
        }
        clearInterval(renewTimer);
      } else {
        lastRenewedAt = Date.now();
      }
    }).catch(() => { /* renouvellement tente a nouveau au prochain tick */ });
  }, renewEveryMs);
  renewTimer.unref?.();

  return {
    status: "acquired",
    lease: {
      key,
      isLost: () => lost || (!released && Date.now() - lastRenewedAt > ttlMs),
      async lockInTransaction(client) {
        const r = await client.query(`${HELD_SQL} FOR SHARE`, [orgId, key, owner]);
        if (r.rows.length === 0) { lost = true; throw new AiLeaseLostError(); }
      },
      async assertHeld() {
        if (lost) throw new AiLeaseLostError();
        const r = await withOrgDb(orgId, (c) => c.query(HELD_SQL, [orgId, key, owner]));
        if (r.rows.length === 0) { lost = true; throw new AiLeaseLostError(); }
      },
      async release() {
        if (released) return;
        released = true;
        clearInterval(renewTimer);
        try {
          await withOrgDb(orgId, (c) => c.query(
            `DELETE FROM ai_operation_leases WHERE org_id = $1 AND lease_key = $2 AND owner_token = $3`,
            [orgId, key, owner],
          ));
        } catch (err) {
          // Non bloquant : le TTL libere le bail.
          logger.warn({ err, orgId }, "[ai-lease] liberation echouee — expiration par TTL");
        }
      },
    },
  };
}
