/**
 * Filtrage serveur des robots avant tout jalon navigateur (visit, pricing_view,
 * cta_click), sans defi JavaScript.
 *
 * Les liens Smartlead sont suivis par les passerelles de securite de messagerie
 * (Proofpoint, Mimecast, Barracuda, Microsoft Safe Links, Google) quelques
 * millisecondes apres l'envoi ou le clic : sans filtre, chaque scanner devient
 * une « visite ». Ce module dit seulement POURQUOI une requete est ecartee ; il
 * ne conserve ni l'IP ni le user-agent. Les ecarts sont comptes par motif
 * (`conversion_bot_filter_counts`) pour l'audit.
 *
 * Signaux, du plus sur au moins sur :
 *  1. user-agent absent, robot connu, navigateur headless, scanner de messagerie ;
 *  2. IP dans une plage de centre de donnees declaree (`BOT_FILTER_DATACENTER_CIDRS`,
 *     IPv4 CIDR separes par des virgules — vide par defaut : aucune liste n'est
 *     inventee ici) ;
 *  3. en-tetes qu'un vrai navigateur envoie toujours (Accept-Language) ;
 *  4. pour `visit`/`pricing_view` : un signal d'interaction humaine (defilement,
 *     pointeur, clavier) et au moins 2 s de presence sur la page.
 */

export type BotReason =
  | "no_user_agent" | "bot_user_agent" | "headless" | "email_scanner"
  | "datacenter_ip" | "no_accept_language" | "no_interaction" | "too_fast";

const EMAIL_SCANNERS = /proofpoint|ppops|mimecast|barracuda|safelinks|safe ?links|microsoft office|ms-office|microsoftpreview|bingpreview|google-?(?:safety|read-aloud|inspectiontool)|googleimageproxy|forcepoint|symantec|messagelabs|trendmicro|sophos|fortiguard|zscaler|cisco ?(?:ironport|esa)|hornetsecurity|vadesecure|libraesva|agari|abnormal/i;
const HEADLESS = /headlesschrome|phantomjs|slimerjs|puppeteer|playwright|selenium|webdriver|electron\/|lighthouse|chrome-lighthouse|cypress/i;
const BOTS = /bot\b|bot\/|crawler|spider|crawl|slurp|facebookexternalhit|embedly|preview|scanner|monitor|uptime|pingdom|curl\/|wget\/|python-requests|python-urllib|aiohttp|httpx|go-http-client|java\/|okhttp|axios\/|node-fetch|undici|libwww|scrapy|http_request|postman|insomnia/i;

/** Duree minimale de presence avant de compter une visite (ms). */
export const MIN_DWELL_MS = 2000;

function ipv4ToInt(ip: string): number | null {
  const m = /^(?:::ffff:)?(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip.trim());
  if (!m) return null;
  const p = m.slice(1).map(Number);
  if (p.some((x) => x > 255)) return null;
  return ((p[0] << 24) >>> 0) + (p[1] << 16) + (p[2] << 8) + p[3];
}

export function ipInCidrs(ip: string | undefined, cidrs: string): boolean {
  if (!ip || !cidrs) return false;
  const n = ipv4ToInt(ip);
  if (n === null) return false;
  for (const raw of cidrs.split(",")) {
    const [base, bitsRaw] = raw.trim().split("/");
    const b = ipv4ToInt(base ?? "");
    const bits = Number(bitsRaw ?? 32);
    if (b === null || !Number.isInteger(bits) || bits < 0 || bits > 32) continue;
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    if (((n & mask) >>> 0) === ((b & mask) >>> 0)) return true;
  }
  return false;
}

export interface BotInput {
  userAgent?: string;
  acceptLanguage?: string;
  ip?: string;
  /** L'etape Conversion B visee. */
  stage: string;
  /** Declare par le navigateur : une interaction humaine a eu lieu. */
  interaction?: unknown;
  /** Declare par le navigateur : ms passees sur la page avant l'envoi. */
  dwellMs?: unknown;
}

/** `null` : humain plausible. Sinon le motif d'exclusion. */
export function classifyBot(i: BotInput, cidrs = String(process.env["BOT_FILTER_DATACENTER_CIDRS"] ?? "")): BotReason | null {
  const ua = String(i.userAgent ?? "").trim();
  if (!ua) return "no_user_agent";
  if (EMAIL_SCANNERS.test(ua)) return "email_scanner";
  if (HEADLESS.test(ua)) return "headless";
  if (BOTS.test(ua)) return "bot_user_agent";
  if (ipInCidrs(i.ip, cidrs)) return "datacenter_ip";
  if (!String(i.acceptLanguage ?? "").trim()) return "no_accept_language";
  if (i.stage === "visit" || i.stage === "pricing_view") {
    if (i.interaction !== true) return "no_interaction";
    const dwell = Number(i.dwellMs);
    if (!Number.isFinite(dwell) || dwell < MIN_DWELL_MS) return "too_fast";
  }
  return null;
}

/**
 * Verdict en trois etats pour l'attribution (distinct du filtre ci-dessus, qui
 * reste conservateur et n'admet au funnel que `probable_human`) :
 *  - `bot` : signal positif d'automate (scanner, headless, robot, IP centre de
 *    donnees, ou presence MESUREE < MIN_DWELL_MS) ;
 *  - `probable_human` : aucune donnee manquante et aucun signal d'automate ;
 *  - `undetermined` : donnee absente (UA, Accept-Language, interaction, duree)
 *    — « non mesure », jamais compte comme robot ni comme humain.
 */
export type VisitorVerdict = "bot" | "probable_human" | "undetermined";

export function classifyVisitor(i: BotInput, cidrs = String(process.env["BOT_FILTER_DATACENTER_CIDRS"] ?? "")): VisitorVerdict {
  const reason = classifyBot(i, cidrs);
  if (reason === null) return "probable_human";
  if (reason === "no_user_agent" || reason === "no_accept_language") return "undetermined";
  if (reason === "no_interaction") return i.interaction === false ? "bot" : "undetermined";
  if (reason === "too_fast") return Number.isFinite(Number(i.dwellMs)) && i.dwellMs !== null && i.dwellMs !== undefined ? "bot" : "undetermined";
  return "bot";
}
