/**
 * gsc_page_data est absente de la production (le bloc v3 y est deja enregistre comme applique).
 * Verrouille : creation hors du bloc v3, idempotence, RLS ; et la fenetre de synchro de 56 jours
 * necessaire au SEO Content Decay Radar (deux fenetres de 28 jours).
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (f: string) => readFileSync(new URL(f, import.meta.url), "utf8");

describe("gsc_page_data : migration de demarrage", () => {
  const src = read("./init-data-tables.ts");
  it("creation additive et idempotente avant le bloc conditionnel v3", () => {
    const first = src.indexOf("CREATE TABLE IF NOT EXISTS gsc_page_data");
    const v3 = src.indexOf('hasMigration("missing-production-tables-v3")');
    expect(first).toBeGreaterThan(0);
    expect(first).toBeLessThan(v3);
    expect(src).not.toMatch(/DROP TABLE[^;]*gsc_page_data/i);
    expect(src).toContain("CREATE UNIQUE INDEX IF NOT EXISTS gsc_page_data_org_page_date_idx");
    expect(src.slice(first, v3)).toContain('applyTenantRls("gsc_page_data")');
  });
});

describe("syncGSCData : donnees pages pour le Radar", () => {
  it("synchronise les pages sur 56 jours", () => {
    const src = read("./gsc-service.ts");
    expect(src).toContain("56 * 86400 * 1000");
    expect(src).toMatch(/fetchSearchAnalyticsRows\(token, siteUrl, pageStartDate, endDate, "page"\)/);
    expect(src).toContain("INSERT INTO gsc_page_data");
  });
});
