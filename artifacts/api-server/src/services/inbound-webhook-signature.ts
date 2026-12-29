/**
 * Signature et verification des webhooks ENTRANTS Slack et GitHub (anomalie A2).
 *
 * Avant : POST /api/connectors/slack/webhook et /api/connectors/github/webhook acceptaient
 * n'importe quel corps non signe (diffusion SSE et journal d'activite forges).
 *
 * Regles :
 *  - Slack  : en-tetes X-Slack-Request-Timestamp / X-Slack-Signature, HMAC-SHA256 de
 *             `v0:<timestamp>:<corps brut>` avec SLACK_SIGNING_SECRET, tolerance de 5 minutes
 *             (horodatage hors fenetre = refus : anti-rejeu) ;
 *  - GitHub : en-tete X-Hub-Signature-256 (`sha256=<hex>`), HMAC-SHA256 du corps brut avec
 *             GITHUB_WEBHOOK_SECRET ; X-GitHub-Delivery sert d'identifiant unique (rejeu = refus) ;
 *  - comparaison en temps constant ; secrets UNIQUEMENT par variable d'environnement, jamais journalises ;
 *  - rejeu : une livraison (signature Slack / X-GitHub-Delivery) n'est acceptee qu'UNE fois, la
 *    memoire etant PostgreSQL (table `inbound_webhook_deliveries`, sure en multi-instances).
 *
 * Deploiement progressif (variable, par fournisseur) :
 *   SLACK_WEBHOOK_SIGNATURE_MODE / GITHUB_WEBHOOK_SIGNATURE_MODE, a defaut WEBHOOK_SIGNATURE_MODE :
 *   - `report`  (defaut) : une livraison non conforme est JOURNALISEE ([webhook-signature] ... mode=report)
 *     mais laissee passer (les integrations existantes ne cassent pas) ;
 *   - `enforce` : echec FERME. Secret absent -> 503 ; signature absente/invalide/expiree/rejouee -> 401 ;
 *   - `off`     : controle desactive (retour arriere immediat sans redeploiement).
 * Procedure : poser le secret, deployer en `report`, relire les journaux 24 a 48 h, puis `enforce`.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { pool } from "@workspace/db";
import { logger } from "../lib/logger.js";

export type WebhookProvider = "slack" | "github";
export type SignatureMode = "report" | "enforce" | "off";
export type SignatureFailure =
  | "secret_missing"
  | "signature_missing"
  | "signature_invalid"
  | "timestamp_missing"
  | "timestamp_expired"
  | "delivery_id_missing"
  | "replayed"
  | "raw_body_missing"
  | "replay_store_unavailable";

export const SLACK_TOLERANCE_SECONDS = 5 * 60;
/** Duree de conservation d'un identifiant de livraison (>= fenetre Slack, assez longue pour GitHub). */
export const DELIVERY_TTL_MS = 24 * 60 * 60 * 1000;

type Env = Record<string, string | undefined>;

export function resolveSignatureMode(provider: WebhookProvider, env: Env = process.env): SignatureMode {
  const specific = env[`${provider.toUpperCase()}_WEBHOOK_SIGNATURE_MODE`] ?? env["WEBHOOK_SIGNATURE_MODE"] ?? "";
  const v = specific.trim().toLowerCase();
  return v === "enforce" || v === "off" ? v : "report";
}

function secretOf(provider: WebhookProvider, env: Env = process.env): string | null {
  const v = env[provider === "slack" ? "SLACK_SIGNING_SECRET" : "GITHUB_WEBHOOK_SECRET"];
  return v && v.trim() ? v : null;
}

function hmacHex(secret: string, payload: Buffer | string): string {
  return createHmac("sha256", secret).update(payload).digest("hex");
}

function safeEqualHex(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

/** Calcule la signature Slack (`v0=<hex>`) : utile aux tests et a un emetteur de verification. */
export function signSlack(secret: string, timestamp: string | number, rawBody: Buffer | string): string {
  const body = typeof rawBody === "string" ? rawBody : rawBody.toString("utf8");
  return `v0=${hmacHex(secret, `v0:${timestamp}:${body}`)}`;
}

/** Calcule la signature GitHub (`sha256=<hex>`). */
export function signGithub(secret: string, rawBody: Buffer | string): string {
  return `sha256=${hmacHex(secret, rawBody)}`;
}

function header(h: Record<string, unknown>, name: string): string | undefined {
  const v = h[name];
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

export interface VerifyInput {
  provider: WebhookProvider;
  rawBody: Buffer | undefined;
  headers: Record<string, unknown>;
  /** Injectables pour les tests. */
  env?: Env;
  nowMs?: number;
}

export interface VerifyResult {
  ok: boolean;
  failure?: SignatureFailure;
  /** Identifiant de livraison a consommer apres une signature valide (anti-rejeu). */
  deliveryId?: string;
}

/** Verification PURE (sans base) : secret, signature, horodatage. */
export function verifyInboundSignature(input: VerifyInput): VerifyResult {
  const env = input.env ?? process.env;
  const secret = secretOf(input.provider, env);
  if (!secret) return { ok: false, failure: "secret_missing" };
  if (!input.rawBody || !Buffer.isBuffer(input.rawBody)) return { ok: false, failure: "raw_body_missing" };

  if (input.provider === "slack") {
    const ts = header(input.headers, "x-slack-request-timestamp");
    const sig = header(input.headers, "x-slack-signature");
    if (!ts) return { ok: false, failure: "timestamp_missing" };
    if (!sig) return { ok: false, failure: "signature_missing" };
    const tsNum = Number(ts);
    const nowSec = Math.floor((input.nowMs ?? Date.now()) / 1000);
    if (!Number.isFinite(tsNum) || Math.abs(nowSec - tsNum) > SLACK_TOLERANCE_SECONDS) {
      return { ok: false, failure: "timestamp_expired" };
    }
    if (!safeEqualHex(sig, signSlack(secret, ts, input.rawBody))) return { ok: false, failure: "signature_invalid" };
    return { ok: true, deliveryId: `slack:${sig}` };
  }

  const sig = header(input.headers, "x-hub-signature-256");
  if (!sig) return { ok: false, failure: "signature_missing" };
  if (!safeEqualHex(sig, signGithub(secret, input.rawBody))) return { ok: false, failure: "signature_invalid" };
  const delivery = header(input.headers, "x-github-delivery");
  if (!delivery) return { ok: false, failure: "delivery_id_missing" };
  return { ok: true, deliveryId: `github:${delivery}` };
}

let schemaReady: Promise<void> | null = null;

/** Table d'anti-rejeu (additive, idempotente, sans donnee personnelle ni org_id). */
export function ensureInboundWebhookSchema(): Promise<void> {
  if (!schemaReady) {
    schemaReady = (async () => {
      // PRIVILEGIE VOLONTAIRE (classe B) : table d'infrastructure, hors contexte d'organisation (DDL).
      await pool.query(`
        CREATE TABLE IF NOT EXISTS inbound_webhook_deliveries (
          delivery_id TEXT        PRIMARY KEY,
          expires_at  TIMESTAMPTZ NOT NULL
        )`);
      // PRIVILEGIE VOLONTAIRE (classe B) : index d'infrastructure.
      await pool.query(`CREATE INDEX IF NOT EXISTS inbound_webhook_deliveries_exp_idx ON inbound_webhook_deliveries(expires_at)`);
    })().catch((err) => { schemaReady = null; throw err; });
  }
  return schemaReady;
}

let lastPurge = 0;

/** true = livraison neuve (consommee) ; false = rejeu. Lance si la base est indisponible. */
export async function consumeDelivery(deliveryId: string, nowMs = Date.now()): Promise<boolean> {
  await ensureInboundWebhookSchema();
  // PRIVILEGIE VOLONTAIRE (classe B) : webhook signe, sans contexte d'organisation ; table d'infrastructure.
  const r = await pool.query(
    `INSERT INTO inbound_webhook_deliveries (delivery_id, expires_at) VALUES ($1, $2)
     ON CONFLICT (delivery_id) DO NOTHING`,
    [deliveryId.slice(0, 256), new Date(nowMs + DELIVERY_TTL_MS)],
  );
  if (nowMs - lastPurge > 60_000) {
    lastPurge = nowMs;
    // PRIVILEGIE VOLONTAIRE (classe B) : purge d'infrastructure.
    pool.query(`DELETE FROM inbound_webhook_deliveries WHERE expires_at < NOW()`).catch(() => {});
  }
  return (r.rowCount ?? 0) === 1;
}

export interface GuardOutcome {
  /** true = la requete peut etre traitee. */
  allow: boolean;
  /** Statut HTTP a renvoyer quand allow=false. */
  status?: 401 | 503;
  failure?: SignatureFailure;
  mode: SignatureMode;
}

/**
 * Decision complete (signature + anti-rejeu + mode). Ne journalise jamais ni secret, ni signature, ni corps.
 * `consume` est injectable pour les tests.
 */
export async function guardInboundWebhook(
  input: VerifyInput & { consume?: (id: string) => Promise<boolean> },
): Promise<GuardOutcome> {
  const env = input.env ?? process.env;
  const mode = resolveSignatureMode(input.provider, env);
  if (mode === "off") return { allow: true, mode };

  let verdict = verifyInboundSignature(input);
  if (verdict.ok && verdict.deliveryId) {
    try {
      const fresh = await (input.consume ?? ((id) => consumeDelivery(id, input.nowMs)))(verdict.deliveryId);
      if (!fresh) verdict = { ok: false, failure: "replayed" };
    } catch (err) {
      logger.error({ provider: input.provider, err: err instanceof Error ? err.message : String(err) }, "[webhook-signature] magasin anti-rejeu indisponible");
      verdict = { ok: false, failure: "replay_store_unavailable" };
    }
  }
  if (verdict.ok) return { allow: true, mode };

  const failure = verdict.failure!;
  logger.warn({ provider: input.provider, failure, mode }, `[webhook-signature] livraison non conforme mode=${mode}`);
  if (mode === "report") return { allow: true, mode, failure };
  const status = failure === "secret_missing" || failure === "replay_store_unavailable" ? 503 : 401;
  return { allow: false, status, failure, mode };
}
