import { describe, it, expect } from "vitest";
import { localizeMarketReport, marketReportTitleKey, resolveReportLocale } from "./market-report-i18n.js";

describe("titres de rapports Market Intelligence", () => {
  it("stocke une cle neutre, localisee a la lecture", () => {
    const key = marketReportTitleKey(new Date("2026-11-05T10:00:00Z"));
    expect(key).toBe("market_report:2026-11-05");
    expect(localizeMarketReport({ title: key }, "en")["title"]).toMatch(/^Market Intelligence Report — /);
    expect(localizeMarketReport({ title: key }, "fr")["title"]).toMatch(/^Rapport Intelligence Marché — /);
  });
  it("localise un rapport historique au titre francais sans le casser", () => {
    const r: Record<string, unknown> = localizeMarketReport({ title: "Rapport Intelligence Marché — 05/11/2026", generated_at: "2026-11-05T09:00:00Z" }, "de");
    expect(r["title"]).toMatch(/^Marktintelligenz-Bericht — /);
    expect(r["title_date"]).toBe("2026-11-05");
  });
  it("laisse intact un titre inconnu et choisit la locale", () => {
    expect(localizeMarketReport({ title: "Autre" }, "en")["title"]).toBe("Autre");
    expect(resolveReportLocale(undefined, "en-US,en;q=0.9")).toBe("en");
    expect(resolveReportLocale("xx", undefined)).toBe("fr");
  });
});
