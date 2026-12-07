/**
 * Titres de rapports Market Intelligence : la base stocke une cle neutre
 * (`market_report:YYYY-MM-DD`), le libelle est genere a la lecture selon la locale.
 * Les rapports historiques (titre francais « Rapport Intelligence Marché — jj/mm/aaaa »)
 * sont reconnus et localises a partir de leur date de generation.
 */
export const MARKET_REPORT_TITLE_PREFIX = "market_report:";

const LABELS: Record<string, string> = {
  fr: "Rapport Intelligence Marché", en: "Market Intelligence Report", es: "Informe de Inteligencia de Mercado",
  de: "Marktintelligenz-Bericht", it: "Rapporto Market Intelligence", pt: "Relatório de Inteligência de Mercado",
};

export function marketReportTitleKey(date = new Date()): string {
  return `${MARKET_REPORT_TITLE_PREFIX}${date.toISOString().slice(0, 10)}`;
}

export function resolveReportLocale(queryLang: unknown, acceptLanguage: unknown): string {
  const raw = (typeof queryLang === "string" && queryLang) || (typeof acceptLanguage === "string" ? acceptLanguage : "");
  const code = raw.trim().slice(0, 2).toLowerCase();
  return LABELS[code] ? code : "fr";
}

function fmtDate(iso: string, lang: string): string {
  const d = new Date(`${iso}T00:00:00Z`);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString(lang, { timeZone: "UTC" });
}

export function localizeMarketReport<T extends Record<string, unknown>>(row: T, lang: string): T {
  const stored = String(row["title"] ?? "");
  let iso: string | null = null;
  if (stored.startsWith(MARKET_REPORT_TITLE_PREFIX)) iso = stored.slice(MARKET_REPORT_TITLE_PREFIX.length);
  else if (stored.startsWith("Rapport Intelligence Marché")) {
    const g = row["generated_at"];
    const d = g ? new Date(g as string) : null;
    iso = d && !Number.isNaN(d.getTime()) ? d.toISOString().slice(0, 10) : null;
  } else return row;
  const label = LABELS[lang] ?? LABELS["fr"]!;
  const title = iso ? `${label} — ${fmtDate(iso, lang)}` : label;
  return { ...row, title, title_key: "market_report", title_date: iso };
}
