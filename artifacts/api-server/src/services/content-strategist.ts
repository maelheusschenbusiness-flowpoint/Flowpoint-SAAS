/**
 * AI Content Strategist : collecte des donnees REELLES de l'organisation, validation de la
 * reponse IA contre ces donnees, et calcul deterministe des chiffres de chaque sujet.
 *
 * Regles :
 *  - l'IA ne produit que le regroupement (clusters), l'angle et le brief ; elle ne peut citer que
 *    des mots-cles / pages presents dans les donnees fournies (tout le reste est rejete) ;
 *  - tous les chiffres (volume, impressions, clics, position, score) sont calcules ICI a partir des
 *    donnees, jamais recopies depuis la reponse de l'IA ;
 *  - sans donnee exploitable, aucune generation (le service appelant repond 422).
 */

export const EVIDENCE_WINDOW_DAYS = 28;
export const MIN_KEYWORDS = 3;
const MAX_KEYWORDS = 80;
const MAX_PAGES = 15;
const MAX_TOPICS = 8;
const MIN_TOPICS = 3;

export type EvidenceKeyword = {
  keyword: string;
  tracked: boolean;
  searchVolume: number | null;
  difficulty: number | null;
  /** Position de suivi (tracked_keywords) ou, a defaut, position moyenne GSC. */
  position: number | null;
  clicks: number;
  impressions: number;
  url: string | null;
};
export type EvidencePage = { page: string; clicks: number; impressions: number; position: number };
export type EvidenceAudit = { url: string; score: number; issues: number };
export type Evidence = {
  keywords: EvidenceKeyword[];
  pages: EvidencePage[];
  audits: EvidenceAudit[];
  counts: { trackedKeywords: number; gscKeywords: number; gscPages: number; audits: number };
};

export type OrgQuery = (sql: string, values?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>;

const isMissingTable = (e: unknown) => (e as { code?: string })?.code === "42P01";
const num = (v: unknown): number => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const numOrNull = (v: unknown): number | null => { if (v === null || v === undefined) return null; const n = Number(v); return Number.isFinite(n) ? n : null; };

async function safe(query: OrgQuery, sql: string, values: unknown[]): Promise<Array<Record<string, unknown>>> {
  try {
    return (await query(sql, values)).rows;
  } catch (err) {
    if (isMissingTable(err)) return [];
    throw err;
  }
}

export async function collectEvidence(query: OrgQuery, orgId: string, now = new Date()): Promise<Evidence> {
  const start = new Date(now.getTime() - EVIDENCE_WINDOW_DAYS * 86_400_000).toISOString().slice(0, 10);
  const tracked = await safe(query,
    `SELECT keyword, url, current_position, search_volume, difficulty
       FROM tracked_keywords
      WHERE org_id = $1 AND active = true AND COALESCE(keyword,'') <> ''
      ORDER BY COALESCE(search_volume,0) DESC, keyword
      LIMIT 200`, [orgId]);
  const gscKw = await safe(query,
    `SELECT keyword, SUM(clicks)::bigint AS clicks, SUM(impressions)::bigint AS impressions,
            CASE WHEN SUM(impressions) > 0 THEN SUM(position * impressions) / SUM(impressions) ELSE AVG(position) END AS position
       FROM gsc_keyword_data
      WHERE org_id = $1 AND date >= $2 AND COALESCE(keyword,'') <> ''
      GROUP BY keyword
      ORDER BY SUM(impressions) DESC, keyword
      LIMIT 200`, [orgId, start]);
  const gscPages = await safe(query,
    `SELECT page, SUM(clicks)::bigint AS clicks, SUM(impressions)::bigint AS impressions,
            CASE WHEN SUM(impressions) > 0 THEN SUM(position * impressions) / SUM(impressions) ELSE AVG(position) END AS position
       FROM gsc_page_data
      WHERE org_id = $1 AND date >= $2 AND COALESCE(page,'') <> ''
      GROUP BY page
      ORDER BY SUM(impressions) DESC, page
      LIMIT ${MAX_PAGES}`, [orgId, start]);
  const audits = await safe(query,
    `SELECT url, score, issues FROM audits
      WHERE org_id = $1 AND status <> 'processing'
      ORDER BY created_at DESC LIMIT 5`, [orgId]);

  const merged = new Map<string, EvidenceKeyword>();
  for (const r of tracked) {
    const keyword = String(r["keyword"]).trim();
    if (!keyword) continue;
    merged.set(keyword.toLowerCase(), {
      keyword, tracked: true,
      searchVolume: numOrNull(r["search_volume"]) || null,
      difficulty: numOrNull(r["difficulty"]) || null,
      position: numOrNull(r["current_position"]) || null,
      clicks: 0, impressions: 0,
      url: typeof r["url"] === "string" && r["url"] ? String(r["url"]) : null,
    });
  }
  for (const r of gscKw) {
    const keyword = String(r["keyword"]).trim();
    if (!keyword) continue;
    const key = keyword.toLowerCase();
    const prev = merged.get(key);
    const gscPos = numOrNull(r["position"]);
    merged.set(key, {
      keyword: prev?.keyword ?? keyword,
      tracked: prev?.tracked ?? false,
      searchVolume: prev?.searchVolume ?? null,
      difficulty: prev?.difficulty ?? null,
      position: prev?.position ?? (gscPos && gscPos > 0 ? Math.round(gscPos * 10) / 10 : null),
      clicks: num(r["clicks"]), impressions: num(r["impressions"]),
      url: prev?.url ?? null,
    });
  }
  const strength = (k: EvidenceKeyword) => Math.max(k.impressions, k.searchVolume ?? 0);
  const keywords = [...merged.values()].sort((a, b) => strength(b) - strength(a) || a.keyword.localeCompare(b.keyword)).slice(0, MAX_KEYWORDS);
  return {
    keywords,
    pages: gscPages.map(r => ({ page: String(r["page"]), clicks: num(r["clicks"]), impressions: num(r["impressions"]), position: Math.round(num(r["position"]) * 10) / 10 })),
    audits: audits.map(r => ({ url: String(r["url"]), score: num(r["score"]), issues: num(r["issues"]) })),
    counts: { trackedKeywords: tracked.length, gscKeywords: gscKw.length, gscPages: gscPages.length, audits: audits.length },
  };
}

export const hasEnoughEvidence = (e: Evidence) => e.keywords.length >= MIN_KEYWORDS;

export const STRATEGIST_SYSTEM_PROMPT =
  "Tu es un stratège de contenu SEO. Tu travailles UNIQUEMENT à partir des données fournies (mots-clés suivis, requêtes et pages Google Search Console, audits). " +
  "N'invente aucun mot-clé, aucune URL, aucun chiffre : chaque mot-clé que tu cites doit figurer à l'identique dans la liste fournie. " +
  "Regroupe les mots-clés en sujets de contenu cohérents (clusters) et rédige un brief par sujet. Ne promets aucun résultat. Réponds uniquement par un JSON valide, en français.";

export function buildStrategyPrompt(evidence: Evidence): string {
  const kw = evidence.keywords.map(k => ({
    k: k.keyword, vol: k.searchVolume, pos: k.position, imp28j: k.impressions, clk28j: k.clicks, page: k.url,
  }));
  return [
    `Données de l'organisation (fenêtre GSC : ${EVIDENCE_WINDOW_DAYS} jours).`,
    `MOTS-CLÉS: ${JSON.stringify(kw)}`,
    `PAGES GSC: ${JSON.stringify(evidence.pages)}`,
    `AUDITS: ${JSON.stringify(evidence.audits)}`,
    `Produis entre ${MIN_TOPICS} et ${MAX_TOPICS} sujets de contenu. Chaque mot-clé ne peut apparaître que dans un seul sujet.`,
    `Format exact: {"summary":"...","topics":[{"title":"...","intent":"informational|commercial|transactional|navigational","keywords":["mot-clé exact de la liste"],"angle":"...","rationale":"pourquoi ce sujet, d'après les données","brief":{"workingTitle":"...","targetReader":"...","outline":["H2 ..."],"keyPoints":["..."],"internalLinks":["URL exacte de PAGES GSC, si pertinent"]}}]}`,
  ].join("\n");
}

export type TopicMetrics = {
  keywordCount: number;
  totalSearchVolume: number;
  impressions: number;
  clicks: number;
  bestPosition: number | null;
  avgPosition: number | null;
  category: "quick_win" | "defend" | "new_content";
};
export type StrategyTopic = {
  rank: number;
  title: string;
  intent: string;
  keywords: string[];
  angle: string;
  rationale: string;
  metrics: TopicMetrics;
  score: number;
  justification: string;
  brief: { workingTitle: string; targetReader: string; outline: string[]; keyPoints: string[]; internalLinks: string[] };
};
export type ParsedStrategy = { summary: string; topics: StrategyTopic[] };

const INTENTS = new Set(["informational", "commercial", "transactional", "navigational"]);
const str = (v: unknown, max: number): string | null => {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t.length > 0 && t.length <= max ? t : null;
};
const strList = (v: unknown, maxItems: number, maxLen: number): string[] | null => {
  if (!Array.isArray(v)) return null;
  const out: string[] = [];
  for (const x of v) { const s = str(x, maxLen); if (!s) return null; out.push(s); }
  return out.length > 0 && out.length <= maxItems ? out : null;
};
const CODE_BLOCK = /^```[ \t]*(?:json)?[ \t]*\r?\n?([\s\S]*?)\r?\n?[ \t]*```$/i;

/** Formule documentee : demande observee x facteur de potentiel selon la position moyenne. */
export function potentialFactor(avgPosition: number | null): number {
  if (avgPosition === null) return 0.6;
  if (avgPosition <= 3) return 0.3;
  if (avgPosition <= 10) return 1;
  if (avgPosition <= 20) return 0.9;
  return 0.6;
}

export function computeTopicMetrics(keywords: EvidenceKeyword[]): TopicMetrics {
  const impressions = keywords.reduce((s, k) => s + k.impressions, 0);
  const clicks = keywords.reduce((s, k) => s + k.clicks, 0);
  const totalSearchVolume = keywords.reduce((s, k) => s + (k.searchVolume ?? 0), 0);
  const positioned = keywords.filter(k => k.position !== null && k.position > 0);
  const bestPosition = positioned.length ? Math.min(...positioned.map(k => k.position as number)) : null;
  // Moyenne ponderee par les impressions quand elles existent, sinon moyenne simple.
  const weight = positioned.reduce((s, k) => s + k.impressions, 0);
  const avgPosition = positioned.length
    ? Math.round((weight > 0
        ? positioned.reduce((s, k) => s + (k.position as number) * k.impressions, 0) / weight
        : positioned.reduce((s, k) => s + (k.position as number), 0) / positioned.length) * 10) / 10
    : null;
  const category: TopicMetrics["category"] = avgPosition === null || avgPosition > 20 ? "new_content" : avgPosition <= 3 ? "defend" : "quick_win";
  return { keywordCount: keywords.length, totalSearchVolume, impressions, clicks, bestPosition, avgPosition, category };
}

export function buildJustification(m: TopicMetrics): string {
  const parts = [`${m.keywordCount} mot${m.keywordCount > 1 ? "s" : ""}-clé${m.keywordCount > 1 ? "s" : ""}`];
  if (m.totalSearchVolume > 0) parts.push(`${m.totalSearchVolume.toLocaleString("fr-FR")} recherches/mois (suivi)`);
  if (m.impressions > 0) parts.push(`${m.impressions.toLocaleString("fr-FR")} impressions et ${m.clicks.toLocaleString("fr-FR")} clics GSC sur ${EVIDENCE_WINDOW_DAYS} jours`);
  if (m.avgPosition !== null) parts.push(`position moyenne ${m.avgPosition.toString().replace(".", ",")}`);
  const verdict = m.category === "quick_win" ? "page à améliorer : position atteignable"
    : m.category === "defend" ? "positions déjà hautes : contenu à entretenir"
    : "peu ou pas de position : contenu à créer";
  return `${parts.join(" · ")} — ${verdict}`;
}

/**
 * Valide la reponse IA contre les donnees. Renvoie null si inexploitable (jamais de repli invente).
 * Mots-cles hors donnees : retires ; un sujet sans mot-cle valide est ecarte ; < MIN_TOPICS sujets => null.
 */
export function parseStrategy(raw: string, evidence: Evidence): ParsedStrategy | null {
  let parsed: unknown;
  try {
    const t = raw.trim();
    const m = CODE_BLOCK.exec(t);
    parsed = JSON.parse(m ? (m[1] ?? "") : t);
  } catch { return null; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const root = parsed as Record<string, unknown>;
  const summary = str(root["summary"], 800);
  if (!summary || !Array.isArray(root["topics"])) return null;

  const byKey = new Map(evidence.keywords.map(k => [k.keyword.toLowerCase(), k]));
  const pageSet = new Set(evidence.pages.map(p => p.page));
  const used = new Set<string>();
  const topics: Omit<StrategyTopic, "rank">[] = [];

  for (const item of root["topics"] as unknown[]) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const t = item as Record<string, unknown>;
    const title = str(t["title"], 160);
    const angle = str(t["angle"], 400);
    const rationale = str(t["rationale"], 500);
    const intentRaw = typeof t["intent"] === "string" ? t["intent"].trim().toLowerCase() : "";
    const brief = t["brief"] && typeof t["brief"] === "object" && !Array.isArray(t["brief"]) ? t["brief"] as Record<string, unknown> : null;
    if (!title || !angle || !rationale || !INTENTS.has(intentRaw) || !brief || !Array.isArray(t["keywords"])) continue;
    const workingTitle = str(brief["workingTitle"], 200);
    const targetReader = str(brief["targetReader"], 300);
    const outline = strList(brief["outline"], 12, 200);
    const keyPoints = strList(brief["keyPoints"], 10, 300);
    if (!workingTitle || !targetReader || !outline || !keyPoints) continue;

    const matched: EvidenceKeyword[] = [];
    for (const kwRaw of t["keywords"] as unknown[]) {
      if (typeof kwRaw !== "string") continue;
      const key = kwRaw.trim().toLowerCase();
      const found = byKey.get(key);
      if (!found || used.has(key) || matched.includes(found)) continue;
      matched.push(found);
    }
    if (matched.length === 0) continue;
    matched.forEach(k => used.add(k.keyword.toLowerCase()));

    const links = Array.isArray(brief["internalLinks"])
      ? (brief["internalLinks"] as unknown[]).filter((l): l is string => typeof l === "string" && pageSet.has(l.trim())).map(l => l.trim())
      : [];
    const metrics = computeTopicMetrics(matched);
    const demand = Math.max(metrics.impressions, metrics.totalSearchVolume);
    topics.push({
      title, intent: intentRaw, keywords: matched.map(k => k.keyword), angle, rationale,
      metrics,
      score: Math.round(demand * potentialFactor(metrics.avgPosition)),
      justification: buildJustification(metrics),
      brief: { workingTitle, targetReader, outline, keyPoints, internalLinks: [...new Set(links)].slice(0, 8) },
    });
    if (topics.length >= MAX_TOPICS) break;
  }
  if (topics.length < MIN_TOPICS) return null;
  topics.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title));
  return { summary, topics: topics.map((t, i) => ({ rank: i + 1, ...t })) };
}
