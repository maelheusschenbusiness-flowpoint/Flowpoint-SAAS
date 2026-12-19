/**
 * Sonde du pool PostgreSQL.
 *
 * Une fois par minute, compare les metriques du pool a des seuils. Elle ne
 * journalise QUE lorsqu'un seuil est franchi (niveau `warn`), et au plus une
 * fois par type d'alerte et par fenetre de silence : un pool sature ne doit
 * pas devenir un deuxieme probleme de volume de logs.
 *
 * Contenu des journaux : compteurs, durees et codes d'erreur uniquement. Pas
 * de message d'erreur brut, de requete, de parametre ni de chaine de connexion.
 */
import { getPoolStats, drainPoolPeaks, type PoolStats } from "@workspace/db";
import { logger } from "../lib/logger.js";

export interface PoolThresholds {
  /** Part du pool utilisee (actifs / max) au-dela de laquelle on avertit. */
  saturationRatio: number;
  /** Attente p95 pour obtenir un client, en ms. */
  waitP95Ms: number;
  /** Plus de N demandes en file sur la periode. */
  waitingCount: number;
}

export const DEFAULT_POOL_THRESHOLDS: PoolThresholds = {
  saturationRatio: 0.8,
  waitP95Ms: 250,
  waitingCount: 1,
};

const INTERVAL_MS = 60_000;
/** Silence minimal entre deux avertissements identiques. */
const QUIET_MS = 5 * 60_000;

export interface PoolAlert { kind: string; detail: Record<string, number | string> }

/** Pur et testable : decide des alertes a partir d'un instantane. */
export function evaluatePoolStats(
  stats: PoolStats,
  peaks: { peakWaitingCount: number; peakActiveCount: number },
  previousErrorsTotal: number,
  thresholds: PoolThresholds = DEFAULT_POOL_THRESHOLDS,
): PoolAlert[] {
  const alerts: PoolAlert[] = [];
  if (stats.max > 0 && peaks.peakActiveCount / stats.max >= thresholds.saturationRatio) {
    alerts.push({
      kind: "saturation",
      detail: { peakActive: peaks.peakActiveCount, max: stats.max },
    });
  }
  if (peaks.peakWaitingCount >= thresholds.waitingCount) {
    alerts.push({ kind: "waiting", detail: { peakWaiting: peaks.peakWaitingCount, max: stats.max } });
  }
  if (stats.waitSamples >= 20 && stats.waitMsP95 >= thresholds.waitP95Ms) {
    alerts.push({ kind: "slow_acquire", detail: { waitMsP95: stats.waitMsP95, waitMsMax: stats.waitMsMax } });
  }
  if (stats.connectionErrorsTotal > previousErrorsTotal) {
    alerts.push({
      kind: "connection_errors",
      detail: {
        newErrors: stats.connectionErrorsTotal - previousErrorsTotal,
        codes: Object.keys(stats.errorsByCode).sort().join(","),
      },
    });
  }
  return alerts;
}

let timer: ReturnType<typeof setInterval> | null = null;
const lastWarnAt = new Map<string, number>();
let lastErrorsTotal = 0;

export function runPoolMonitorOnce(now = Date.now()): PoolAlert[] {
  let stats: PoolStats;
  let peaks: { peakWaitingCount: number; peakActiveCount: number };
  try {
    stats = getPoolStats();
    peaks = drainPoolPeaks();
  } catch {
    return []; // module `@workspace/db` doublure (tests) : rien a mesurer
  }
  const alerts = evaluatePoolStats(stats, peaks, lastErrorsTotal);
  lastErrorsTotal = stats.connectionErrorsTotal;
  for (const alert of alerts) {
    const last = lastWarnAt.get(alert.kind);
    if (last !== undefined && now - last < QUIET_MS) continue;
    lastWarnAt.set(alert.kind, now);
    logger.warn(
      {
        alert: alert.kind,
        ...alert.detail,
        totalCount: stats.totalCount,
        idleCount: stats.idleCount,
        waitingCount: stats.waitingCount,
        waitMsAvg: stats.waitMsAvg,
        waitMsP95: stats.waitMsP95,
        errorsTotal: stats.connectionErrorsTotal,
      },
      "[pg-pool] seuil depasse",
    );
  }
  return alerts;
}

export function startPoolMonitor(): void {
  if (timer) return;
  timer = setInterval(() => { runPoolMonitorOnce(); }, INTERVAL_MS);
  timer.unref();
}

export function stopPoolMonitor(): void {
  if (timer) clearInterval(timer);
  timer = null;
  lastWarnAt.clear();
  lastErrorsTotal = 0;
}
