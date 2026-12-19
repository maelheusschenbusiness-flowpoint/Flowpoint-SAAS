/**
 * Planificateur d'interval a garde de chevauchement et a depart decale.
 *
 * Pourquoi : avec `setInterval(() => void job(), 60_000)`, (1) deux executions
 * d'une meme tache se chevauchent des qu'une execution depasse l'intervalle,
 * (2) toutes les taches demarrent a la meme seconde et, a chaque minute,
 * reclament en meme temps une connexion chacune — sur un pool de 6 partage avec
 * le trafic web, c'est la rafale observee sur Supabase TEST.
 *
 * Garanties :
 *  - au plus UNE execution en cours par tache dans un processus ; un declenchement
 *    qui tombe pendant une execution est ignore (et compte), pas mis en file ;
 *  - premier declenchement decale (`initialDelayMs`), puis cadence fixe
 *    `intervalMs` — la frequence fonctionnelle est inchangee ;
 *  - JAMAIS de nouvelle execution tant que la precedente n'est pas terminee,
 *    meme au-dela de `maxRunMs` : une promesse ne pouvant pas etre tuee de
 *    l'exterieur, relancer = chevaucher. A `maxRunMs`, le `AbortSignal` passe a
 *    `run` est annule (annulation cooperative : les corps de tache l'observent
 *    entre deux unites de travail) et un avertissement est journalise ; la tache
 *    reprend des que l'execution en cours se termine ;
 *  - une exception n'arrete jamais la tache ;
 *  - les timers sont `unref` : ils ne retiennent pas l'arret du processus.
 *
 * Ce garde ne protege QUE contre le chevauchement dans un meme processus. Entre
 * deux instances (deploiement sans coupure), la protection est dans la base :
 * chaque tache reclame ses lignes de facon atomique (voir les `UPDATE ... WHERE`
 * de monitor-cron, audit-schedule-cron, workflow-schedule-cron).
 */
import { logger } from "./logger.js";

export interface GuardedJobOptions {
  name: string;
  intervalMs: number;
  initialDelayMs: number;
  /** `signal` est annule apres `maxRunMs` : le corps doit s'arreter proprement. */
  run: (signal: AbortSignal) => Promise<unknown>;
  /** Duree apres laquelle l'annulation cooperative est demandee. Defaut : 15 min. */
  maxRunMs?: number;
}

export interface GuardedJob {
  readonly name: string;
  stop(): void;
  /** Declenchement immediat (tests). Renvoie false s'il est ignore. */
  trigger(): Promise<boolean>;
  stats(): { runs: number; skippedOverlaps: number; failures: number; aborted: number; running: boolean };
}

const SKIP_LOG_QUIET_MS = 10 * 60_000;

export function startGuardedJob(opts: GuardedJobOptions): GuardedJob {
  const maxRunMs = opts.maxRunMs ?? 15 * 60_000;
  let running = false;
  let runs = 0;
  let skipped = 0;
  let failures = 0;
  let aborted = 0;
  let lastSkipLog = 0;
  let stopped = false;
  let interval: ReturnType<typeof setInterval> | null = null;
  let first: ReturnType<typeof setTimeout> | null = null;

  const trigger = async (): Promise<boolean> => {
    if (stopped) return false;
    if (running) {
      skipped += 1;
      const now = Date.now();
      if (now - lastSkipLog > SKIP_LOG_QUIET_MS) {
        lastSkipLog = now;
        logger.warn({ job: opts.name, skippedOverlaps: skipped }, "[cron] execution precedente en cours — declenchement ignore");
      }
      return false;
    }
    running = true;
    runs += 1;
    const controller = new AbortController();
    const watchdog = setTimeout(() => {
      aborted += 1;
      controller.abort();
      logger.warn({ job: opts.name, maxRunMs }, "[cron] delai depasse — annulation demandee (aucune nouvelle execution avant la fin de celle-ci)");
    }, maxRunMs);
    watchdog.unref();
    try {
      await opts.run(controller.signal);
    } catch {
      // Le corps de chaque tache journalise deja ses erreurs ; on ne repete pas
      // le message (potentiellement sensible) ici.
      failures += 1;
    } finally {
      clearTimeout(watchdog);
      running = false;
    }
    return true;
  };

  first = setTimeout(() => {
    void trigger();
    interval = setInterval(() => { void trigger(); }, opts.intervalMs);
    interval.unref();
  }, opts.initialDelayMs);
  first.unref();

  return {
    name: opts.name,
    stop() {
      stopped = true;
      if (first) clearTimeout(first);
      if (interval) clearInterval(interval);
    },
    trigger,
    stats: () => ({ runs, skippedOverlaps: skipped, failures, aborted, running }),
  };
}
