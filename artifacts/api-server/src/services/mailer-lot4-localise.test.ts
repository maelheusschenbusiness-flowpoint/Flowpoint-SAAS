/**
 * Lot 4 — e-mails de connexion et synthèse exécutive rendus dans chaque langue (capture disque,
 * aucun envoi réel). La langue explicite l'emporte ; sans langue, l'anglais.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("../lib/logger.js", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("@workspace/db", () => ({ pool: { query: vi.fn(async () => ({ rows: [] })), connect: vi.fn() } }));

const DIR = mkdtempSync(join(tmpdir(), "lot4-loc-"));
const LANGS = ["en", "fr", "es", "de", "it", "pt", "pt-br", "nl", "pl", "sv", "ro", "cs"];

// Le transport de capture nomme les fichiers à la milliseconde : un léger intervalle évite les collisions.
const gap = () => new Promise((r) => setTimeout(r, 3));

function captured(tag: string): Array<{ to: string; subject: string }> {
  return readdirSync(DIR).filter(f => f.includes(tag)).map(f => JSON.parse(readFileSync(join(DIR, f), "utf8")));
}

describe("e-mails localisés (lot 4)", () => {
  beforeAll(() => { process.env["TEST_MAIL_DIR"] = DIR; process.env["ENABLE_TEST_MAILER"] = "true"; });
  afterAll(() => rmSync(DIR, { recursive: true, force: true }));

  it("lien de connexion : un sujet par langue, anglais par défaut", async () => {
    const { mailer } = await import("./mailer.js");
    for (const language of LANGS) {
      const r = await mailer.sendLoginLink({ to: `${language}@x.test`, magicLinkUrl: "https://app.flowpoint.pro/login-verify.html?token=" + "a".repeat(64), expiresMinutes: 15, language, lookupByEmail: false });
      expect(r.ok).toBe(true);
      await gap();
    }
    const none = await mailer.sendLoginLink({ to: "none@x.test", magicLinkUrl: "https://app.flowpoint.pro/x", expiresMinutes: 15, lookupByEmail: false });
    expect(none.ok).toBe(true);
    const subj = new Map(captured("login_link").map(m => [m.to, m.subject]));
    expect(new Set(LANGS.map(l => subj.get(`${l}@x.test`))).size).toBeGreaterThanOrEqual(11);
    expect(subj.get("none@x.test")).toBe(subj.get("en@x.test"));
    expect(subj.get("fr@x.test")).not.toBe(subj.get("en@x.test"));
  });

  it("synthèse exécutive : sujet = nom du rapport, libellés localisés, jamais d'exception", async () => {
    const { mailer } = await import("./mailer.js");
    for (const language of LANGS) {
      const r = await mailer.sendExecutiveSummary({ to: `ex-${language}@x.test`, reportName: "Rapport T", headline: "Titre", summary: "Résumé", priorities: ["P1", "P2"], language, lookupByEmail: false });
      expect(r.ok).toBe(true);
      await gap();
    }
    expect(captured("executive_summary")).toHaveLength(LANGS.length);
    expect(captured("executive_summary").every(m => m.subject.includes("Rapport T"))).toBe(true);
  });
});
