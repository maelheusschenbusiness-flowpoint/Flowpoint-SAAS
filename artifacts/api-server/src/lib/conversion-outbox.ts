/**
 * Conversion B — file d'attente durable des jalons envoyes a AI Lab.
 *
 * POURQUOI. Le tableau Acquisition tourne sur le plan gratuit de Render : il
 * s'endort apres quinze minutes sans trafic et met pres d'une minute a se
 * reveiller, alors qu'un envoi est abandonne apres deux secondes. Sans file,
 * tout jalon emis pendant un reveil etait perdu — definitivement pour une etape
 * navigateur, et sans rejeu pour Stripe.
 *
 * LE CONTRAT. Un jalon est inscrit dans PostgreSQL AVANT tout appel, puis
 * conserve jusqu'a ce qu'AI Lab en accuse reception (`sent` ou `duplicate`).
 * Un refus definitif — contrat invalide, `fp_lid` inconnu (400, 413, 422) — le
 * clot sans nouvel essai. Tout le reste (reseau, delai, 401 d'un secret pas
 * encore pose, 404 d'un endpoint pas encore deploye, 5xx, 429) est reessaye
 * avec un delai qui double, plafonne a une heure. Rien n'expire.
 *
 * LA DEDUPLICATION. L'identifiant d'evenement est la cle primaire : un jalon
 * inscrit deux fois ne l'est qu'une, et AI Lab deduplique de son cote.
 *
 * LA CONFIDENTIALITE. Le `fp_lid` n'est garde que le temps de la livraison : il
 * est efface des que la ligne est close. Aucun email, aucune URL, aucune IP.
 *
 * NE JAMAIS NUIRE. Aucune fonction de ce module ne leve. Si la base refuse
 * l'inscription, on retombe sur l'envoi direct d'avant.
 */
import { pool } from "@workspace/db";
import { logger } from "./logger.js";
import {
  conversionConfiguree,
  emitConversionEvent,
  envoyerJalon,
  jalonValide,
  type ConversionEvent,
  type ConversionStage,
  type EmitOutcome,
} from "./conversion-events.js";

/** Le resultat d'une mise en file. `queued` : inscrit, livraison a venir. */
export type QueueOutcome = EmitOutcome | "queued";

/**
 * Le worker laisse au service endormi le temps de se reveiller. Le plan gratuit
 * de Render met jusqu'a ~50 s a demarrer une instance endormie : 10 s (l'ancienne
 * valeur) echouait a chaque reveil et ne reussissait que si un autre appel avait
 * deja reveille le service. 60 s couvre le demarrage a froid.
 */
export const DELAI_WORKER_MS = 60_000;
/** Une lettre morte garde son `fp_lid` (opaque) ce temps-la pour un rejeu manuel. */
const RETENTION_LETTRE_MORTE_JOURS = 30;
/** Au-dela, une ligne en attente est une alerte : la livraison est bloquee. */
export const ALERTE_ATTENTE_MIN = 6 * 60;
const PLAFOND_BACKOFF_MIN = 60;
const LOT = 50;
/** Les refus que rien ne corrigera : on clot la ligne. */
const REFUS_DEFINITIFS = new Set([413, 422]);
/**
 * Le 400 d'AI Lab est volontairement muet sur son motif (il ne doit pas reveler
 * si un `fp_lid` existe). Parmi ses motifs, un seul se resorbe de lui-meme :
 * `unknown_fp_lid`, quand le prospect n'a pas encore ete synchronise cote
 * acquisition. Les autres (etape, source, forme, horodatage, collision) sont
 * valides localement ou constants. Un 400 est donc reessaye UNE FOIS CHAQUE
 * fenetre, sur une duree bornee, puis clos : jamais de rejeu sans fin.
 */
const DELAIS_400_MIN = [15, 60, 180, 360];
const ESSAIS_MAX_400 = DELAIS_400_MIN.length + 1;

let tablePrete = false;
async function assurerTable(): Promise<void> {
  if (tablePrete) return;
  const client = await pool.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS conversion_event_outbox (
        event_id        TEXT        PRIMARY KEY,
        stage           TEXT        NOT NULL,
        source          TEXT        NOT NULL,
        fp_lid          TEXT,
        occurred_at     TIMESTAMPTZ NOT NULL,
        status          TEXT        NOT NULL DEFAULT 'pending',
        attempts        INTEGER     NOT NULL DEFAULT 0,
        last_status     TEXT,
        next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
        closed_at       TIMESTAMPTZ
      )`);
    // Les 400 se comptent a part : un reveil Render long (echecs reseau) ne doit pas
    // consommer la fenetre de reprise reservee aux 400 `unknown_fp_lid`.
    await client.query(`ALTER TABLE conversion_event_outbox ADD COLUMN IF NOT EXISTS rejets_400 INTEGER NOT NULL DEFAULT 0`);
    await client.query(`CREATE INDEX IF NOT EXISTS conversion_event_outbox_due_idx
      ON conversion_event_outbox (next_attempt_at) WHERE status = 'pending'`);
    // Table interne au backend : RLS active, aucun acces des roles d'API.
    await client.query(`ALTER TABLE conversion_event_outbox ENABLE ROW LEVEL SECURITY`);
    await client.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
          REVOKE ALL ON conversion_event_outbox FROM anon;
        END IF;
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
          REVOKE ALL ON conversion_event_outbox FROM authenticated;
        END IF;
      END $$`);
    tablePrete = true;
  } finally {
    client.release();
  }
}

interface Ligne {
  event_id: string;
  stage: ConversionStage;
  source: ConversionEvent["source"];
  fp_lid: string | null;
  occurred_at: Date | string;
  attempts: number;
  rejets_400?: number;
}

function enJalon(l: Ligne): ConversionEvent | null {
  if (!l.fp_lid) return null;
  const at = l.occurred_at instanceof Date ? l.occurred_at.toISOString() : String(l.occurred_at);
  return { eventId: l.event_id, stage: l.stage, source: l.source, fpLid: l.fp_lid, occurredAt: at };
}

/**
 * Lettre morte : plus aucun essai automatique, mais rien n'est perdu. Le
 * `fp_lid` (opaque, sans donnee personnelle) est garde 30 jours pour un rejeu
 * manuel (`rejouerLettresMortes`), puis efface par le worker.
 */
async function mettreEnLettreMorte(l: Ligne, motif: string, essais: number, rejets: number): Promise<void> {
  await pool.query(`UPDATE conversion_event_outbox
    SET status = 'dead_letter', last_status = $2, attempts = $3, rejets_400 = $4, closed_at = now()
    WHERE event_id = $1`, [l.event_id, motif, essais, rejets]);
  logger.error({ event: "conversion_event_dead_letter", stage: l.stage, source: l.source, attempts: essais, motif },
    "[AI Lab] conversion milestone moved to dead letter (manual replay possible)");
}

/** Remet en file les lettres mortes (toutes, ou celles listees). Rend le nombre. */
export async function rejouerLettresMortes(eventIds?: string[]): Promise<number> {
  await assurerTable();
  const r = await pool.query(`UPDATE conversion_event_outbox
    SET status = 'pending', rejets_400 = 0, closed_at = NULL, next_attempt_at = now()
    WHERE status = 'dead_letter' AND fp_lid IS NOT NULL
      AND ($1::text[] IS NULL OR event_id = ANY($1::text[]))`, [eventIds ?? null]);
  return r.rowCount ?? 0;
}

/** Sante de la file : ce que la Tour de controle ou une alerte doit lire. */
export async function etatFileConversion(): Promise<{
  configured: boolean; pending: number; oldestPendingMinutes: number | null; deadLetter: number;
}> {
  await assurerTable();
  const r = await pool.query<{ pending: string; oldest: string | null; dead: string }>(
    `SELECT count(*) FILTER (WHERE status = 'pending') AS pending,
            extract(epoch FROM now() - min(created_at) FILTER (WHERE status = 'pending')) / 60 AS oldest,
            count(*) FILTER (WHERE status = 'dead_letter') AS dead
       FROM conversion_event_outbox`);
  const row = r.rows[0];
  return {
    configured: conversionConfiguree(),
    pending: Number(row?.pending ?? 0),
    oldestPendingMinutes: row?.oldest == null ? null : Math.floor(Number(row.oldest)),
    deadLetter: Number(row?.dead ?? 0),
  };
}

/**
 * Une tentative, et la trace qu'elle laisse. `clos` : la ligne est terminee
 * (livree ou refusee definitivement) ; sinon elle reste en file.
 */
async function livrer(l: Ligne, timeoutMs?: number): Promise<{ outcome: EmitOutcome; clos: boolean }> {
  const jalon = enJalon(l);
  if (!jalon) return { outcome: "invalid-input", clos: true };
  const { outcome, status } = await envoyerJalon(jalon, timeoutMs);
  if (outcome === "not-configured") {
    // La configuration a disparu : on garde la ligne, sans compter d'essai.
    await pool.query(`UPDATE conversion_event_outbox
      SET next_attempt_at = now() + interval '10 minutes' WHERE event_id = $1`, [l.event_id]);
    return { outcome, clos: false };
  }
  if (outcome === "rejected" && status !== undefined && REFUS_DEFINITIFS.has(status)) {
    await mettreEnLettreMorte(l, `rejected:${status}`, l.attempts + 1, l.rejets_400 ?? 0);
    return { outcome, clos: true };
  }
  if (outcome === "sent" || outcome === "duplicate" || outcome === "invalid-input") {
    const clos = outcome === "sent" || outcome === "duplicate" ? "delivered" : "rejected";
    await pool.query(`UPDATE conversion_event_outbox
      SET status = $2, last_status = $3, attempts = attempts + 1,
          closed_at = now(), fp_lid = NULL
      WHERE event_id = $1`, [l.event_id, clos, `${outcome}${status ? `:${status}` : ""}`]);
    return { outcome, clos: true };
  }
  if (outcome === "rejected" && status === 400) {
    const rejets = (l.rejets_400 ?? 0) + 1;
    const essais = l.attempts + 1;
    if (rejets >= ESSAIS_MAX_400) {
      await mettreEnLettreMorte(l, "rejected:400:exhausted", essais, rejets);
      // Journal structure : l'etape, la source et le nombre d'essais — ni
      // `fp_lid`, ni identifiant, ni charge utile.
      logger.warn({ event: "conversion_event_abandoned", stage: l.stage, source: l.source, attempts: essais },
        "[AI Lab] conversion milestone abandoned after repeated 400 (non-recoverable)");
      return { outcome, clos: true };
    }
    await pool.query(`UPDATE conversion_event_outbox
      SET attempts = $3, rejets_400 = $4, last_status = 'rejected:400',
          next_attempt_at = now() + ($2 || ' minutes')::interval
      WHERE event_id = $1`, [l.event_id, String(DELAIS_400_MIN[Math.min(rejets - 1, DELAIS_400_MIN.length - 1)]), essais, rejets]);
    return { outcome, clos: false };
  }
  const backoff = Math.min(PLAFOND_BACKOFF_MIN, 2 ** Math.min(l.attempts, 6));
  await pool.query(`UPDATE conversion_event_outbox
    SET attempts = attempts + 1, last_status = $2,
        next_attempt_at = now() + ($3 || ' minutes')::interval
    WHERE event_id = $1`, [l.event_id, `${outcome}${status ? `:${status}` : ""}`, String(backoff)]);
  return { outcome, clos: false };
}

/**
 * Inscrit un jalon, puis tente de le livrer tout de suite. Ne leve jamais.
 *
 * `sent`/`duplicate` : AI Lab l'a. `queued` : il est en base et sera relivre.
 * `rejected` : refus definitif. `not-configured`/`invalid-input` : rien n'est
 * inscrit, exactement comme avant.
 */
export async function queueConversionEvent(event: ConversionEvent): Promise<QueueOutcome> {
  if (!jalonValide(event)) return "invalid-input";
  // Sans URL ni secret, le jalon etait jete AVANT toute inscription : en
  // production, c'est exactement ce qui laisse le moteur a `never_called` sans
  // aucune trace. Il est desormais inscrit et attend la configuration ; le
  // worker le livrera des qu'elle sera posee. Aucune tentative reseau ici.
  const configure = conversionConfiguree();
  let ligne: Ligne | undefined;
  try {
    await assurerTable();
    const r = await pool.query<Ligne & { status: string }>(
      `INSERT INTO conversion_event_outbox (event_id, stage, source, fp_lid, occurred_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (event_id) DO NOTHING
       RETURNING event_id, stage, source, fp_lid, occurred_at, attempts, rejets_400, status`,
      [event.eventId, event.stage, event.source, event.fpLid, event.occurredAt]);
    ligne = r.rows[0];
    if (!ligne) return "duplicate";
  } catch (err) {
    if (!configure) return "not-configured";
    logger.warn({ err: (err as Error)?.name, stage: event.stage },
      "[AI Lab] conversion outbox unavailable — direct emission (non-fatal)");
    return emitConversionEvent(event);
  }
  if (!configure) {
    signalerNonConfigure();
    return "queued";
  }
  try {
    // La ligne vient d'etre creee par cet appel : personne d'autre ne la tient.
    await pool.query(`UPDATE conversion_event_outbox
      SET next_attempt_at = now() + interval '2 minutes' WHERE event_id = $1`, [ligne.event_id]);
    const { outcome, clos } = await livrer(ligne);
    // Un refus passager laisse la ligne en file : c'est `queued`, pas un echec.
    return clos ? outcome : "queued";
  } catch (err) {
    logger.warn({ err: (err as Error)?.name, stage: event.stage },
      "[AI Lab] conversion outbox delivery deferred (non-fatal)");
    return "queued";
  }
}

/**
 * Les jalons Stripe dont l'intention est inscrite dans `billing_events` mais qui
 * n'ont jamais atteint la file : un processus arrete entre la marque
 * `processed` et l'emission. Ils sont inscrits ici, et marques comme confies.
 */
async function rattraperStripe(): Promise<number> {
  const r = await pool.query<{ stripe_event_id: string; stages: string[]; at: string; fp_lid: string | null }>(
    `SELECT be.stripe_event_id,
            ARRAY(SELECT jsonb_array_elements_text(be.metadata->'aiLabStages')) AS stages,
            be.metadata->>'aiLabOccurredAt' AS at, o.fp_lid
       FROM billing_events be JOIN organizations o ON o.id::text = be.org_id
      WHERE be.metadata ? 'aiLabStages'
        AND coalesce(be.metadata->>'aiLabEmitted', 'false') <> 'true'
        AND be.created_at < now() - interval '2 minutes'
        AND be.stripe_event_id IS NOT NULL
      LIMIT $1`, [LOT]);
  let n = 0;
  for (const row of r.rows) {
    if (!row.fp_lid || !row.at) continue;
    let tous = true;
    for (const stage of row.stages) {
      const outcome = await queueConversionEvent({
        eventId: `stripe:${row.stripe_event_id}:${stage}`,
        stage: stage as ConversionStage, source: "stripe", fpLid: row.fp_lid, occurredAt: row.at,
      });
      if (outcome === "not-configured" || outcome === "invalid-input" || outcome === "unreachable") tous = false;
    }
    if (tous) {
      await pool.query(`UPDATE billing_events
        SET metadata = COALESCE(metadata, '{}'::jsonb) || '{"aiLabEmitted": true, "aiLabQueued": true}'::jsonb
        WHERE stripe_event_id = $1`, [row.stripe_event_id]);
      n++;
    }
  }
  return n;
}

/** Une passe : les jalons dus, puis le rattrapage Stripe. Rend le nombre livre. */
let derniereAlerte = 0;
/** Alerte (au plus une par heure) si la plus vieille ligne attend trop. */
async function surveillerFile(): Promise<void> {
  const etat = await etatFileConversion();
  if ((etat.oldestPendingMinutes ?? 0) >= ALERTE_ATTENTE_MIN || etat.deadLetter > 0) {
    if (Date.now() - derniereAlerte < 3_600_000) return;
    derniereAlerte = Date.now();
    logger.error({ event: "conversion_outbox_alert", ...etat },
      "[AI Lab] conversion outbox: stale pending milestones or dead letters");
  }
}

export async function processConversionOutboxOnce(limit = LOT): Promise<number> {
  await assurerTable();
  // Purge de confidentialite, configuree ou non : le jeton d'une lettre morte
  // ne survit pas a sa fenetre de rejeu manuel.
  await pool.query(`UPDATE conversion_event_outbox SET fp_lid = NULL
    WHERE status = 'dead_letter' AND fp_lid IS NOT NULL
      AND closed_at < now() - make_interval(days => $1)`, [RETENTION_LETTRE_MORTE_JOURS]);
  await surveillerFile().catch(() => undefined);
  if (!conversionConfiguree()) return 0;
  // Le bail : une ligne prise par une instance ne l'est pas par l'autre pendant
  // un deploiement sans coupure. Un double envoi resterait sans effet chez AI
  // Lab, mais il n'a aucune raison d'exister.
  const dues = await pool.query<Ligne>(
    `UPDATE conversion_event_outbox SET next_attempt_at = now() + interval '5 minutes'
      WHERE event_id IN (
        SELECT event_id FROM conversion_event_outbox
         WHERE status = 'pending' AND next_attempt_at <= now()
         ORDER BY next_attempt_at LIMIT $1 FOR UPDATE SKIP LOCKED)
      RETURNING event_id, stage, source, fp_lid, occurred_at, attempts, rejets_400`, [limit]);
  let livres = 0;
  for (const l of dues.rows) {
    const { outcome } = await livrer(l, DELAI_WORKER_MS);
    if (outcome === "sent" || outcome === "duplicate") livres++;
  }
  await rattraperStripe().catch((err) =>
    logger.warn({ err: (err as Error)?.name }, "[AI Lab] stripe milestone catch-up skipped (non-fatal)"));
  return livres;
}

let nonConfigureSignale = false;
/**
 * Une seule ligne d'erreur par processus, sans valeur : la mesure est debranchee
 * et les jalons s'accumulent en file. C'est le signal qui manquait pour
 * diagnostiquer `never_called` cote moteur.
 */
export function signalerNonConfigure(): void {
  if (nonConfigureSignale) return;
  nonConfigureSignale = true;
  logger.error({ urlSet: !!String(process.env["AI_LAB_CONVERSION_URL"] ?? "").trim(),
    secretLongEnough: String(process.env["CONVERSION_EVENT_SECRET"] ?? "").length >= 32 },
    "[AI Lab] conversion emission NOT configured — milestones are queued, none delivered");
}

let workerDemarre = false;
let passeEnCours = false;
/** Le worker periodique, demarre une fois au lancement du serveur. */
export function startConversionOutboxWorker(intervalMs = 60_000): void {
  if (workerDemarre) return;
  workerDemarre = true;
  if (!conversionConfiguree()) signalerNonConfigure();
  const t = setInterval(() => {
    if (passeEnCours) return;
    passeEnCours = true;
    processConversionOutboxOnce()
      .then((n) => { if (n > 0) logger.info({ delivered: n }, "[AI Lab] conversion outbox: delivered pending milestones"); })
      .catch((err) => logger.warn({ err: (err as Error)?.name }, "[AI Lab] conversion outbox tick failed (non-fatal)"))
      .finally(() => { passeEnCours = false; });
  }, intervalMs);
  (t as { unref?: () => void }).unref?.();
}
