import { describe, expect, it } from "vitest";
import { resolveDashboardLanguage } from "./default-language.js";

describe("resolveDashboardLanguage", () => {
  it("compte historique sans langue stockée : français inchangé", () => {
    expect(resolveDashboardLanguage(null, null)).toBe("fr");
    expect(resolveDashboardLanguage("", "  ")).toBe("fr");
  });
  it("la langue stockée de l'organisation (y compris fr) est conservée", () => {
    expect(resolveDashboardLanguage(null, "fr")).toBe("fr");
    expect(resolveDashboardLanguage(null, "de")).toBe("de");
  });
  it("un choix explicite est préservé", () => {
    expect(resolveDashboardLanguage("en", "fr")).toBe("en");
    expect(resolveDashboardLanguage("nl", "fr")).toBe("nl");
  });
});
