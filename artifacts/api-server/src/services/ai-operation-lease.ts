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

export interface AiOperationLease {
  readonly key: string;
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
  const renewEveryMs = Math.max(1_000, Math.floor(ttlMs / 3));
  const renewTimer = setInterval(() => {
    if (released) return;
    void withOrgDb(orgId, (c) => c.query(
      `UPDATE ai_operation_leases
       SET expires_at = NOW() + ($4::int * INTERVAL '1 millisecond')
       WHERE org_id = $1 AND lease_key = $2 AND owner_token = $3
       RETURNING 1`,
      [orgId, key, owner, ttlMs],
    )).then((r) => {
      if (r.rows.length === 0 && !released) {
        logger.warn({ orgId }, "[ai-lease] bail perdu avant la fin de l'operation (idempotence d'usage active)");
      }
    }).catch(() => { /* renouvellement tente a nouveau au prochain tick */ });
  }, renewEveryMs);
  renewTimer.unref?.();

  return {
    status: "acquired",
    lease: {
      key,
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
