import { describe, expect, it } from "vitest";
import { parseStrategy, potentialFactor, computeTopicMetrics, hasEnoughEvidence, type Evidence, type EvidenceKeyword } from "./content-strategist.js";

const kw = (keyword: string, o: Partial<EvidenceKeyword> = {}): EvidenceKeyword => ({
  keyword, tracked: true, searchVolume: null, difficulty: null, position: null, clicks: 0, impressions: 0, url: null, ...o,
});
const evidence = (keywords: EvidenceKeyword[]): Evidence => ({
  keywords, pages: [{ page: "https://s.test/a", clicks: 1, impressions: 10, position: 5 }], audits: [],
  counts: { trackedKeywords: keywords.length, gscKeywords: 0, gscPages: 1, audits: 0 },
});
const topic = (title: string, keywords: string[]) => ({
  title, intent: "informational", keywords, angle: "a", rationale: "r",
  brief: { workingTitle: "w", targetReader: "t", outline: ["o"], keyPoints: ["k"], internalLinks: ["https://s.test/a", "https://x.test"] },
});

describe("content-strategist (validation contre les données)", () => {
  const ev = evidence([kw("a", { impressions: 100, position: 6 }), kw("b", { searchVolume: 50 }), kw("c", { impressions: 10, position: 30 })]);

  it("exige au moins 3 mots-clés", () => {
    expect(hasEnoughEvidence(evidence([kw("a"), kw("b")]))).toBe(false);
    expect(hasEnoughEvidence(ev)).toBe(true);
  });
  it("rejette un JSON invalide, un sujet sans mot-clé connu et moins de 3 sujets", () => {
    expect(parseStrategy("pas du json", ev)).toBeNull();
    expect(parseStrategy(JSON.stringify({ summary: "s", topics: [topic("t1", ["a"]), topic("t2", ["zzz"]), topic("t3", ["b"])] }), ev)).toBeNull();
  });
  it("accepte un bloc ```json, ignore les mots-clés inconnus/doublons, classe par score calculé", () => {
    const ev4 = evidence([...ev.keywords, kw("d", { impressions: 5000, position: 5 })]);
    const raw = "```json\n" + JSON.stringify({ summary: "s", topics: [topic("t1", ["B", "a", "inconnu"]), topic("t2", ["a", "c"]), topic("t3", ["d"])] }) + "\n```";
    const r = parseStrategy(raw, ev4)!;
    expect(r.topics.map(t => t.title)).toEqual(["t3", "t1", "t2"]);
    expect(r.topics.map(t => t.rank)).toEqual([1, 2, 3]);
    expect(r.topics[0]!.score).toBe(5000);
    const t1 = r.topics.find(t => t.title === "t1")!;
    expect(t1.keywords).toEqual(["b", "a"]);
    expect(t1.brief.internalLinks).toEqual(["https://s.test/a"]);
    expect(r.topics.find(t => t.title === "t2")!.keywords).toEqual(["c"]);
  });
  it("calcule les métriques et le facteur de potentiel de façon déterministe", () => {
    const m = computeTopicMetrics([kw("a", { impressions: 100, clicks: 5, position: 6 }), kw("c", { impressions: 100, position: 14 })]);
    expect(m).toMatchObject({ keywordCount: 2, impressions: 200, clicks: 5, bestPosition: 6, avgPosition: 10, category: "quick_win" });
    expect(potentialFactor(null)).toBe(0.6);
    expect(potentialFactor(2)).toBe(0.3);
    expect(potentialFactor(8)).toBe(1);
    expect(potentialFactor(15)).toBe(0.9);
    expect(potentialFactor(40)).toBe(0.6);
  });
});
