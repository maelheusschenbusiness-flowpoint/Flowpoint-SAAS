/**
 * Agency Portfolio Priorities : score de priorite deterministe.
 *
 * DONNEES REELLEMENT DISPONIBLES PAR SITE
 *  - audits : score global (0-100) et NOMBRE TOTAL de problemes (colonne `audits.issues`). Le schema ne stocke
 *    AUCUNE gravite (critique/elevee/moyenne/faible) : on ne l'invente donc jamais. Le nombre de problemes ne rend
 *    jamais un site « Urgent » a lui seul ; il peut au plus le placer « A surveiller » (seuil `watchIssues`).
 *  - tendance : score du dernier audit moins celui de l'audit precedent (meme domaine).
 *  - GSC (gsc_page_data) : clics et impressions des 30 derniers jours, et clics des 30 jours precedents
 *    (tendance calculee uniquement si la periode precedente contient des donnees synchronisees).
 *  - anciennete du dernier audit, en jours.
 *
 * REGLE (ordre d'evaluation, seuils par defaut dans DEFAULT_PORTFOLIO_THRESHOLDS, modifiables par organisation)
 *  1. Les signaux d'audit ne comptent que si le dernier audit a au plus `staleAuditDays` jours.
 *  2. URGENT si au moins un signal mesure fort :
 *       - baisse du score >= urgentScoreDrop points ;
 *       - score actuel <= urgentScore ;
 *       - baisse des clics GSC >= urgentClicksDropPct % (periode precedente >= minClicksForTrend clics).
 *  3. A SURVEILLER (« focus ») sinon, si au moins un signal modere :
 *       - baisse du score >= watchScoreDrop points ; score actuel <= watchScore ;
 *       - nombre de problemes >= watchIssues ; baisse des clics >= watchClicksDropPct % ;
 *       - dernier audit plus ancien que staleAuditDays alors que GSC est disponible.
 *  4. DONNEES INSUFFISANTES si aucun audit exploitable (absent ou plus vieux que staleAuditDays) et aucun clic GSC
 *     exploitable : aucun niveau n'est invente.
 *  5. STABLE sinon.
 *  Tri : niveau (urgent > a surveiller > stable > insuffisant), puis priorityScore decroissant, puis ponderation
 *  utilisateur (1-5), puis domaine. priorityScore = 2 * points de baisse du score + (100 - score) / 2
 *  + min(problemes, 20) + baisse des clics en % / 2 (chaque terme a 0 s'il n'est pas mesure).
 */
export type PortfolioThresholds = {
  urgentScoreDrop: number;
  watchScoreDrop: number;
  urgentScore: number;
  watchScore: number;
  urgentClicksDropPct: number;
  watchClicksDropPct: number;
  minClicksForTrend: number;
  watchIssues: number;
  staleAuditDays: number;
};

export const DEFAULT_PORTFOLIO_THRESHOLDS: PortfolioThresholds = {
  urgentScoreDrop: 10,
  watchScoreDrop: 5,
  urgentScore: 40,
  watchScore: 60,
  urgentClicksDropPct: 40,
  watchClicksDropPct: 20,
  minClicksForTrend: 50,
  watchIssues: 10,
  staleAuditDays: 90,
};

const THRESHOLD_BOUNDS: Record<keyof PortfolioThresholds, [number, number]> = {
  urgentScoreDrop: [1, 100], watchScoreDrop: [1, 100],
  urgentScore: [0, 100], watchScore: [0, 100],
  urgentClicksDropPct: [1, 100], watchClicksDropPct: [1, 100],
  minClicksForTrend: [1, 1_000_000], watchIssues: [1, 10_000], staleAuditDays: [1, 365],
};

export function isConsistentThresholds(t: PortfolioThresholds): boolean {
  return t.urgentScoreDrop >= t.watchScoreDrop && t.urgentScore <= t.watchScore && t.urgentClicksDropPct >= t.watchClicksDropPct;
}

export type PortfolioSiteSnapshot = {
  siteId: string;
  domain: string;
  /** Score du dernier audit ; null si aucun audit. */
  currentScore: number | null;
  previousScore: number | null;
  /** Nombre total de problemes du dernier audit (sans gravite) ; null si aucun audit. */
  issueCount: number | null;
  /** Age du dernier audit en jours ; null si aucun audit. */
  auditAgeDays: number | null;
  /** Clics / impressions GSC des 30 derniers jours ; null si GSC absent. */
  monthlyOrganicClicks: number | null;
  monthlyImpressions?: number | null;
  /** Clics GSC des 30 jours precedents ; null si aucune donnee sur cette periode. */
  previousMonthlyOrganicClicks?: number | null;
  priorityWeight: number;
};

export type PortfolioLevel = "urgent" | "focus" | "stable" | "insufficient";
export type PortfolioPriority = PortfolioSiteSnapshot & {
  scoreChange: number | null;
  clicksChangePct: number | null;
  priority: PortfolioLevel;
  priorityScore: number;
  reasons: string[];
};

const plural = (n: number, one: string, many: string) => (n > 1 ? many : one);

export function rankAgencyPortfolioPriorities(
  sites: PortfolioSiteSnapshot[],
  thresholds: PortfolioThresholds = DEFAULT_PORTFOLIO_THRESHOLDS,
): PortfolioPriority[] {
  const T = thresholds;
  const priorities = sites.map((site): PortfolioPriority => {
    const nn = (v: number | null | undefined) => v === null || v === undefined;
    if (
      !site.siteId.trim() || !site.domain.trim()
      || (!nn(site.currentScore) && (!Number.isFinite(site.currentScore) || site.currentScore! < 0 || site.currentScore! > 100))
      || (!nn(site.previousScore) && (!Number.isFinite(site.previousScore) || site.previousScore! < 0 || site.previousScore! > 100))
      || (!nn(site.issueCount) && (!Number.isInteger(site.issueCount) || site.issueCount! < 0))
      || (!nn(site.auditAgeDays) && (!Number.isFinite(site.auditAgeDays) || site.auditAgeDays! < 0))
      || (!nn(site.monthlyOrganicClicks) && (!Number.isFinite(site.monthlyOrganicClicks) || site.monthlyOrganicClicks! < 0))
      || (!nn(site.previousMonthlyOrganicClicks) && (!Number.isFinite(site.previousMonthlyOrganicClicks) || site.previousMonthlyOrganicClicks! < 0))
      || !Number.isFinite(site.priorityWeight) || site.priorityWeight < 1 || site.priorityWeight > 5
    ) {
      throw new RangeError(`Invalid portfolio metrics for ${site.domain || site.siteId || "site"}`);
    }

    const hasAudit = site.currentScore !== null && site.currentScore !== undefined;
    const stale = hasAudit && site.auditAgeDays !== null && site.auditAgeDays !== undefined && site.auditAgeDays > T.staleAuditDays;
    const auditUsable = hasAudit && !stale;
    const hasGsc = site.monthlyOrganicClicks !== null && site.monthlyOrganicClicks !== undefined;
    const score = site.currentScore as number;

    const scoreChange = auditUsable && site.previousScore !== null ? score - site.previousScore : null;
    const prevClicks = site.previousMonthlyOrganicClicks;
    const clicksTrend = hasGsc && prevClicks !== null && prevClicks !== undefined && prevClicks >= T.minClicksForTrend;
    const clicksChangePct = clicksTrend
      ? Math.round(((site.monthlyOrganicClicks! - prevClicks!) / prevClicks!) * 100)
      : null;
    const clicksDrop = clicksChangePct !== null && clicksChangePct < 0 ? -clicksChangePct : 0;
    const scoreDrop = scoreChange !== null && scoreChange < 0 ? -scoreChange : 0;

    const urgent: string[] = [];
    const watch: string[] = [];
    if (auditUsable) {
      if (scoreDrop >= T.urgentScoreDrop) urgent.push(`Le score SEO a baissé de ${scoreDrop} points`);
      else if (scoreDrop >= T.watchScoreDrop) watch.push(`Le score SEO a baissé de ${scoreDrop} points`);
      if (score <= T.urgentScore) urgent.push(`Le score SEO actuel est très bas : ${score}/100`);
      else if (score <= T.watchScore) watch.push(`Le score SEO actuel est de ${score}/100`);
      const n = site.issueCount ?? 0;
      if (n >= T.watchIssues) watch.push(`${n} problèmes signalés par le dernier audit`);
    }
    if (clicksChangePct !== null) {
      const text = `Les clics GSC ont baissé de ${clicksDrop} % (${prevClicks} → ${site.monthlyOrganicClicks} sur 30 jours)`;
      if (clicksDrop >= T.urgentClicksDropPct) urgent.push(text);
      else if (clicksDrop >= T.watchClicksDropPct) watch.push(text);
    }
    if (stale && hasGsc) watch.push(`Le dernier audit date de ${Math.round(site.auditAgeDays!)} jours`);

    let priority: PortfolioLevel;
    let reasons: string[];
    if (!auditUsable && !hasGsc) {
      priority = "insufficient";
      reasons = [hasAudit
        ? `Dernier audit trop ancien (${Math.round(site.auditAgeDays!)} jours) et aucune donnée GSC`
        : "Aucun audit ni donnée GSC disponible pour ce site"];
    } else if (urgent.length) {
      priority = "urgent";
      reasons = [...urgent, ...watch];
    } else if (watch.length) {
      priority = "focus";
      reasons = watch;
    } else {
      priority = "stable";
      reasons = [];
    }
    // Information factuelle, sans effet sur le niveau : 1 a (watchIssues - 1) problemes.
    const n = site.issueCount ?? 0;
    if (auditUsable && n > 0 && n < T.watchIssues && priority !== "insufficient") {
      reasons.push(`${n} ${plural(n, "problème signalé", "problèmes signalés")} par le dernier audit (aucune gravité mesurée)`);
    }
    if (auditUsable && !hasGsc && priority !== "insufficient") reasons.push("Aucune donnée GSC synchronisée pour ce site");

    const priorityScore = priority === "insufficient" ? 0 : Math.round(
      2 * scoreDrop + (auditUsable ? (100 - score) / 2 + Math.min(site.issueCount ?? 0, 20) : 0) + clicksDrop / 2,
    );
    return { ...site, scoreChange, clicksChangePct, priority, priorityScore, reasons };
  });

  const rank = { urgent: 0, focus: 1, stable: 2, insufficient: 3 } as const;
  return priorities.sort((a, b) =>
    rank[a.priority] - rank[b.priority]
    || b.priorityScore - a.priorityScore
    || b.priorityWeight - a.priorityWeight
    || a.domain.localeCompare(b.domain),
  );
}

export type AgencyPortfolioSettings = {
  priorityWeights: Record<string, number>;
  /** Optionnel et additif : absent = seuils par defaut (reglages existants inchanges). */
  thresholds?: Partial<PortfolioThresholds>;
};

export function resolvePortfolioThresholds(settings: AgencyPortfolioSettings | null | undefined): PortfolioThresholds {
  const merged = { ...DEFAULT_PORTFOLIO_THRESHOLDS, ...(settings?.thresholds ?? {}) };
  return isConsistentThresholds(merged) ? merged : DEFAULT_PORTFOLIO_THRESHOLDS;
}

function parseThresholds(raw: unknown, strict: boolean): Partial<PortfolioThresholds> | null | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return strict ? null : undefined;
  const out: Partial<PortfolioThresholds> = {};
  for (const [key, value] of Object.entries(raw)) {
    const bounds = THRESHOLD_BOUNDS[key as keyof PortfolioThresholds];
    const ok = bounds && typeof value === "number" && Number.isFinite(value) && Number.isInteger(value) && value >= bounds[0] && value <= bounds[1];
    if (!ok) { if (strict) return null; continue; }
    out[key as keyof PortfolioThresholds] = value as number;
  }
  if (!isConsistentThresholds({ ...DEFAULT_PORTFOLIO_THRESHOLDS, ...out })) return strict ? null : undefined;
  return out;
}

export const DEFAULT_AGENCY_PORTFOLIO_SETTINGS: AgencyPortfolioSettings = {
  priorityWeights: {},
};

const normalizedDomain = (value: string): string => {
  try {
    return new URL(value.includes("://") ? value : `https://${value}`).hostname.toLowerCase();
  } catch {
    return "";
  }
};

export function normalizeAgencyPortfolioSettings(value: unknown): AgencyPortfolioSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) return DEFAULT_AGENCY_PORTFOLIO_SETTINGS;
  const raw = (value as Record<string, unknown>).priorityWeights;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return DEFAULT_AGENCY_PORTFOLIO_SETTINGS;
  const priorityWeights: Record<string, number> = {};
  for (const [domain, weight] of Object.entries(raw).slice(0, 100)) {
    const normalized = normalizedDomain(domain);
    if (normalized && Number.isInteger(weight) && Number(weight) >= 1 && Number(weight) <= 5) {
      priorityWeights[normalized] = Number(weight);
    }
  }
  const thresholds = parseThresholds((value as Record<string, unknown>).thresholds, false);
  return thresholds ? { priorityWeights, thresholds } : { priorityWeights };
}

export function validateAgencyPortfolioSettings(value: unknown): AgencyPortfolioSettings | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = (value as Record<string, unknown>).priorityWeights;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const entries = Object.entries(raw);
  if (entries.length > 100) return null;
  const priorityWeights: Record<string, number> = {};
  for (const [domain, weight] of entries) {
    const normalized = normalizedDomain(domain);
    if (!normalized || !Number.isInteger(weight) || Number(weight) < 1 || Number(weight) > 5) return null;
    priorityWeights[normalized] = Number(weight);
  }
  const thresholds = parseThresholds((value as Record<string, unknown>).thresholds, true);
  if (thresholds === null) return null;
  return thresholds ? { priorityWeights, thresholds } : { priorityWeights };
}
