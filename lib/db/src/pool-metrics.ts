/**
 * Metriques du pool PostgreSQL — sans donnee sensible.
 *
 * On n'enregistre que des compteurs, des durees et le CODE d'erreur
 * (`EMAXCONNSESSION`, `ETIMEDOUT`...). Jamais de message d'erreur brut, de
 * requete, de parametre ni de chaine de connexion : ces textes peuvent
 * contenir un hote, un utilisateur ou une valeur metier.
 *
 * L'instrumentation enveloppe `pool.connect` : `pool.query` de pg-pool passe
 * lui aussi par `this.connect(callback)`, donc les deux formes (promesse et
 * callback) sont mesurees. Le surcout est un `Date.now()` par acquisition.
 */
import type { Pool } from "pg";

const WAIT_SAMPLES = 256;

/** Codes connus, ranges pour pouvoir compter sans retenir de texte libre. */
export function classifyConnectionError(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  const message = String((err as { message?: unknown } | null)?.message ?? "");
  if (/EMAXCONNSESSION|max clients reached/i.test(message)) return "EMAXCONNSESSION";
  if (/timeout exceeded when trying to connect/i.test(message)) return "ACQUIRE_TIMEOUT";
  if (/terminating connection|Connection terminated/i.test(message)) return "CONNECTION_TERMINATED";
  if (/db_connection_closed_in_auth/i.test(message)) return "POOLER_AUTH_CLOSED";
  if (typeof code === "string" && /^[A-Z0-9_]{2,32}$/.test(code)) return code;
  return "OTHER";
}

export interface PoolStats {
  /** Taille maximale configuree. */
  max: number;
  totalCount: number;
  idleCount: number;
  /** Requetes en file d'attente d'un client. */
  waitingCount: number;
  /** Clients actuellement pretes a un appelant. */
  activeCount: number;
  /** Depuis le demarrage du processus. */
  acquireTotal: number;
  connectionErrorsTotal: number;
  errorsByCode: Record<string, number>;
  /** Fenetre glissante des dernieres acquisitions. */
  waitMsAvg: number;
  waitMsP95: number;
  waitMsMax: number;
  waitSamples: number;
  /** Plus haut `waitingCount` / `activeCount` observe depuis la derniere lecture. */
  peakWaitingCount: number;
  peakActiveCount: number;
}

export interface PoolMetrics {
  getStats(): PoolStats;
  /** Lit puis remet a zero les pics (utilise par la sonde periodique). */
  drainPeaks(): { peakWaitingCount: number; peakActiveCount: number };
}

export function instrumentPool(pool: Pool, max: number): PoolMetrics {
  const waits = new Float64Array(WAIT_SAMPLES);
  let waitIndex = 0;
  let waitFilled = 0;
  let acquireTotal = 0;
  let errorsTotal = 0;
  const errorsByCode: Record<string, number> = {};
  let peakWaiting = 0;
  let peakActive = 0;

  const notePeaks = () => {
    if (pool.waitingCount > peakWaiting) peakWaiting = pool.waitingCount;
    const active = pool.totalCount - pool.idleCount;
    if (active > peakActive) peakActive = active;
  };

  const recordWait = (ms: number) => {
    acquireTotal += 1;
    waits[waitIndex] = ms;
    waitIndex = (waitIndex + 1) % WAIT_SAMPLES;
    if (waitFilled < WAIT_SAMPLES) waitFilled += 1;
    notePeaks();
  };

  const recordError = (err: unknown) => {
    const code = classifyConnectionError(err);
    errorsTotal += 1;
    errorsByCode[code] = (errorsByCode[code] ?? 0) + 1;
    notePeaks();
  };

  // Les erreurs de clients inactifs (serveur qui coupe la connexion) sont
  // comptees sans remplacer le gestionnaire existant.
  pool.on("error", recordError);

  const original = pool.connect.bind(pool) as (...args: unknown[]) => unknown;
  (pool as unknown as { connect: (...args: unknown[]) => unknown }).connect = (...args: unknown[]) => {
    const started = Date.now();
    const cb = args[0];
    if (typeof cb === "function") {
      return original((err: unknown, client: unknown, done: unknown) => {
        if (err) recordError(err); else recordWait(Date.now() - started);
        (cb as (...a: unknown[]) => void)(err, client, done);
      });
    }
    const promise = original(...args) as Promise<unknown>;
    promise.then(() => recordWait(Date.now() - started), recordError);
    return promise;
  };

  const getStats = (): PoolStats => {
    const sample = Array.from(waits.subarray(0, waitFilled)).sort((a, b) => a - b);
    const n = sample.length;
    const sum = sample.reduce((s, v) => s + v, 0);
    return {
      max,
      totalCount: pool.totalCount,
      idleCount: pool.idleCount,
      waitingCount: pool.waitingCount,
      activeCount: Math.max(0, pool.totalCount - pool.idleCount),
      acquireTotal,
      connectionErrorsTotal: errorsTotal,
      errorsByCode: { ...errorsByCode },
      waitMsAvg: n ? Math.round((sum / n) * 10) / 10 : 0,
      waitMsP95: n ? sample[Math.min(n - 1, Math.floor(n * 0.95))]! : 0,
      waitMsMax: n ? sample[n - 1]! : 0,
      waitSamples: n,
      peakWaitingCount: peakWaiting,
      peakActiveCount: peakActive,
    };
  };

  const drainPeaks = () => {
    const out = { peakWaitingCount: peakWaiting, peakActiveCount: peakActive };
    peakWaiting = pool.waitingCount;
    peakActive = Math.max(0, pool.totalCount - pool.idleCount);
    return out;
  };

  return { getStats, drainPeaks };
}
