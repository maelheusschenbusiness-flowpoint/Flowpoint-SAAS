import { describe, it, expect } from "vitest";
import { classifyVisitor } from "../lib/bot-filter.js";

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";
const ok = { userAgent: UA, acceptLanguage: "fr", ip: "81.240.1.2", stage: "visit", interaction: true, dwellMs: 3000 };

describe("classifyVisitor (bot / humain probable / indetermine)", () => {
  it("navigateur complet = probable_human", () => expect(classifyVisitor(ok, "")).toBe("probable_human"));
  it("scanner de messagerie = bot", () => expect(classifyVisitor({ ...ok, userAgent: "Mimecast URL Protect" }, "")).toBe("bot"));
  it("headless = bot", () => expect(classifyVisitor({ ...ok, userAgent: "HeadlessChrome/120" }, "")).toBe("bot"));
  it("presence mesuree trop courte = bot", () => expect(classifyVisitor({ ...ok, dwellMs: 500 }, "")).toBe("bot"));
  it("interaction mesuree absente = bot", () => expect(classifyVisitor({ ...ok, interaction: false }, "")).toBe("bot"));
  it("IP centre de donnees = bot", () => expect(classifyVisitor({ ...ok, ip: "10.0.0.5" }, "10.0.0.0/8")).toBe("bot"));
  it.each([
    ["UA absent", { ...ok, userAgent: undefined }],
    ["Accept-Language absent", { ...ok, acceptLanguage: undefined }],
    ["interaction non mesuree", { ...ok, interaction: undefined }],
    ["duree non mesuree", { ...ok, dwellMs: undefined }],
  ])("%s = undetermined (jamais 0, jamais bot)", (_l, input) =>
    expect(classifyVisitor(input as never, "")).toBe("undetermined"));
});
