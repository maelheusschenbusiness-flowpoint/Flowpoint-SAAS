import { describe, expect, it } from "vitest";
import {
  DEFAULT_PORTFOLIO_THRESHOLDS,
  normalizeAgencyPortfolioSettings,
  rankAgencyPortfolioPriorities,
  resolvePortfolioThresholds,
  validateAgencyPortfolioSettings,
  type PortfolioSiteSnapshot,
} from "./agency-portfolio-priorities.js";

/**
 * Regle (voir le commentaire de tete du service) : « Urgent » = baisse de score >= 10, score <= 40 ou baisse de
 * clics GSC >= 40 % ; « À surveiller » = baisse >= 5, score <= 60, >= 10 problemes, clics -20 % ou audit ancien
 * avec GSC ; « Données insuffisantes » = ni audit recent ni GSC ; « Stable » sinon. Un nombre de problemes seul
 * (aucune gravite en base) n'est jamais urgent.
 */
const site = (overrides: Partial<PortfolioSiteSnapshot> = {}): PortfolioSiteSnapshot => ({
  siteId: "site-1", domain: "example.com", currentScore: 80, previousScore: 80, issueCount: 0, auditAgeDays: 5,
  monthlyOrganicClicks: 2500, monthlyImpressions: 40000, previousMonthlyOrganicClicks: 2500, priorityWeight: 3,
  ...overrides,
});
const one = (o: Partial<PortfolioSiteSnapshot>, t = DEFAULT_PORTFOLIO_THRESHOLDS) => rankAgencyPortfolioPriorities([site(o)], t)[0];

describe("Agency Portfolio Priorities - règle de priorité", () => {
  it("un seul problème mineur ne rend jamais un site urgent", () => {
    const r = one({ issueCount: 1 });
    expect(r.priority).toBe("stable");
    expect(r.reasons).toEqual(["1 problème signalé par le dernier audit (aucune gravité mesurée)"]);
  });

  it("beaucoup de problèmes seuls : à surveiller, jamais urgent", () => {
    const r = one({ issueCount: 400 });
    expect(r.priority).toBe("focus");
    expect(r.reasons).toContain("400 problèmes signalés par le dernier audit");
  });

  it("score très bas = urgent, score bas = à surveiller", () => {
    expect(one({ currentScore: 35, previousScore: null }).priority).toBe("urgent");
    expect(one({ currentScore: 35, previousScore: null }).reasons[0]).toBe("Le score SEO actuel est très bas : 35/100");
    expect(one({ currentScore: 55, previousScore: null }).priority).toBe("focus");
  });

  it("tendance du score en baisse : seuils 5 (surveiller) et 10 (urgent) avec chiffres exacts", () => {
    const watch = one({ currentScore: 72, previousScore: 78 });
    expect(watch).toMatchObject({ priority: "focus", scoreChange: -6 });
    expect(watch.reasons).toContain("Le score SEO a baissé de 6 points");
    const urgent = one({ currentScore: 70, previousScore: 83 });
    expect(urgent.priority).toBe("urgent");
    expect(urgent.reasons[0]).toBe("Le score SEO a baissé de 13 points");
    expect(one({ currentScore: 79, previousScore: 80 }).priority).toBe("stable");
  });

  it("GSC présent : forte baisse de clics = urgent, baisse modérée = à surveiller", () => {
    const urgent = one({ monthlyOrganicClicks: 500, previousMonthlyOrganicClicks: 1000 });
    expect(urgent).toMatchObject({ priority: "urgent", clicksChangePct: -50 });
    expect(urgent.reasons[0]).toBe("Les clics GSC ont baissé de 50 % (1000 → 500 sur 30 jours)");
    expect(one({ monthlyOrganicClicks: 750, previousMonthlyOrganicClicks: 1000 }).priority).toBe("focus");
  });

  it("GSC trop faible ou absent : aucune tendance inventée", () => {
    expect(one({ monthlyOrganicClicks: 0, previousMonthlyOrganicClicks: 10 })).toMatchObject({ priority: "stable", clicksChangePct: null });
    const absent = one({ monthlyOrganicClicks: null, previousMonthlyOrganicClicks: null });
    expect(absent.priority).toBe("stable");
    expect(absent.reasons).toContain("Aucune donnée GSC synchronisée pour ce site");
  });

  it("aucun audit et aucun GSC, ou audit périmé sans GSC : données insuffisantes", () => {
    const none = one({ currentScore: null, previousScore: null, issueCount: null, auditAgeDays: null, monthlyOrganicClicks: null, previousMonthlyOrganicClicks: null });
    expect(none).toMatchObject({ priority: "insufficient", priorityScore: 0 });
    expect(none.reasons).toEqual(["Aucun audit ni donnée GSC disponible pour ce site"]);
    const stale = one({ auditAgeDays: 120, currentScore: 20, monthlyOrganicClicks: null, previousMonthlyOrganicClicks: null });
    expect(stale.priority).toBe("insufficient");
    expect(stale.reasons[0]).toBe("Dernier audit trop ancien (120 jours) et aucune donnée GSC");
  });

  it("audit périmé avec GSC : le vieux score n'est pas utilisé, niveau à surveiller", () => {
    const r = one({ auditAgeDays: 120, currentScore: 20 });
    expect(r.priority).toBe("focus");
    expect(r.reasons).toEqual(["Le dernier audit date de 120 jours"]);
  });

  it("GSC seul sans audit : jamais de score inventé", () => {
    const r = one({ currentScore: null, previousScore: null, issueCount: null, auditAgeDays: null });
    expect(r.priority).toBe("stable");
    expect(r.priorityScore).toBe(0);
  });

  it("trie par niveau puis score de priorité, insuffisant en dernier", () => {
    const result = rankAgencyPortfolioPriorities([
      site({ siteId: "none", domain: "a-none.test", currentScore: null, previousScore: null, issueCount: null, auditAgeDays: null, monthlyOrganicClicks: null, previousMonthlyOrganicClicks: null }),
      site({ siteId: "stable", domain: "stable.test" }),
      site({ siteId: "drop", domain: "drop.test", currentScore: 65, previousScore: 72 }),
      site({ siteId: "crit", domain: "crit.test", currentScore: 60, previousScore: 80 }),
    ]);
    expect(result.map(i => i.siteId)).toEqual(["crit", "drop", "stable", "none"]);
  });

  it("la pondération utilisateur ne départage qu'à signaux égaux", () => {
    const result = rankAgencyPortfolioPriorities([
      site({ siteId: "lower", domain: "lower.test", currentScore: 58, previousScore: null, priorityWeight: 2 }),
      site({ siteId: "higher", domain: "higher.test", currentScore: 58, previousScore: null, priorityWeight: 5 }),
    ]);
    expect(result.map(i => i.siteId)).toEqual(["higher", "lower"]);
  });

  it("seuils configurables par organisation", () => {
    const strict = resolvePortfolioThresholds({ priorityWeights: {}, thresholds: { urgentScore: 70, watchScore: 80 } });
    expect(one({ currentScore: 65, previousScore: null }, strict).priority).toBe("urgent");
    expect(one({ currentScore: 65, previousScore: null }).priority).toBe("stable");
  });

  it("rejette les métriques impossibles au lieu d'inventer un rang", () => {
    expect(() => rankAgencyPortfolioPriorities([site({ currentScore: 130 })])).toThrow(RangeError);
    expect(rankAgencyPortfolioPriorities([])).toEqual([]);
  });
});

describe("Agency Portfolio Priorities - réglages enregistrés (rétro-compatibilité)", () => {
  it("les réglages existants (priorityWeights seul) restent identiques, sans seuils ajoutés", () => {
    expect(normalizeAgencyPortfolioSettings({ priorityWeights: { "HTTPS://Example.com/path": 5, bad: 8 } }))
      .toEqual({ priorityWeights: { "example.com": 5 } });
    expect(validateAgencyPortfolioSettings({ priorityWeights: { "example.com": 4 } }))
      .toEqual({ priorityWeights: { "example.com": 4 } });
    expect(validateAgencyPortfolioSettings({ priorityWeights: { "example.com": 8 } })).toBeNull();
    expect(resolvePortfolioThresholds({ priorityWeights: { "example.com": 4 } })).toEqual(DEFAULT_PORTFOLIO_THRESHOLDS);
    expect(resolvePortfolioThresholds(null)).toEqual(DEFAULT_PORTFOLIO_THRESHOLDS);
  });

  it("seuils optionnels : validés strictement en écriture, tolérants à la lecture", () => {
    expect(validateAgencyPortfolioSettings({ priorityWeights: {}, thresholds: { urgentScore: 30 } }))
      .toEqual({ priorityWeights: {}, thresholds: { urgentScore: 30 } });
    expect(validateAgencyPortfolioSettings({ priorityWeights: {}, thresholds: { urgentScore: 999 } })).toBeNull();
    expect(validateAgencyPortfolioSettings({ priorityWeights: {}, thresholds: { urgentScore: 70, watchScore: 50 } })).toBeNull();
    expect(normalizeAgencyPortfolioSettings({ priorityWeights: {}, thresholds: { urgentScore: 999, watchScore: 55 } }))
      .toEqual({ priorityWeights: {}, thresholds: { watchScore: 55 } });
    expect(resolvePortfolioThresholds({ priorityWeights: {}, thresholds: { urgentScore: 70, watchScore: 50 } })).toEqual(DEFAULT_PORTFOLIO_THRESHOLDS);
  });
});
