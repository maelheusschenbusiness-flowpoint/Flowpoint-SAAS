import { describe, it, expect } from "vitest";
import { classifyBot, ipInCidrs } from "../lib/bot-filter.js";

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";
const ok = { userAgent: UA, acceptLanguage: "fr", ip: "81.240.1.2", stage: "visit", interaction: true, dwellMs: 3000 };

describe("classifyBot", () => {
  it("un navigateur humain passe", () => expect(classifyBot(ok, "")).toBeNull());
  it.each([
    ["Mozilla/5.0 (compatible; Proofpoint)", "email_scanner"],
    ["Mimecast URL Protect", "email_scanner"],
    ["Barracuda Sentinel", "email_scanner"],
    ["Mozilla/5.0 SafeLinks", "email_scanner"],
    ["Mozilla/5.0 (compatible; GoogleImageProxy)", "email_scanner"],
    ["Mozilla/5.0 HeadlessChrome/120", "headless"],
    ["Mozilla/5.0 Playwright", "headless"],
    ["Googlebot/2.1", "bot_user_agent"],
    ["curl/8.4.0", "bot_user_agent"],
    ["python-requests/2.31", "bot_user_agent"],
    ["", "no_user_agent"],
  ])("%s -> %s", (ua, motif) => expect(classifyBot({ ...ok, userAgent: ua }, "")).toBe(motif));
  it("plage de centre de donnees declaree", () => {
    expect(classifyBot({ ...ok, ip: "::ffff:40.94.3.7" }, "40.92.0.0/14,52.100.0.0/14")).toBe("datacenter_ip");
    expect(ipInCidrs("10.0.0.1", "garbage,10.0.0.0/8")).toBe(true);
    expect(ipInCidrs("2001:db8::1", "10.0.0.0/8")).toBe(false);
  });
  it("visit et pricing_view exigent interaction et 2 s ; cta_click non", () => {
    expect(classifyBot({ ...ok, interaction: false }, "")).toBe("no_interaction");
    expect(classifyBot({ ...ok, interaction: "true" }, "")).toBe("no_interaction");
    expect(classifyBot({ ...ok, dwellMs: 1999 }, "")).toBe("too_fast");
    expect(classifyBot({ ...ok, stage: "pricing_view", dwellMs: 10 }, "")).toBe("too_fast");
    expect(classifyBot({ ...ok, stage: "cta_click", interaction: undefined, dwellMs: undefined }, "")).toBeNull();
  });
  it("sans Accept-Language", () => expect(classifyBot({ ...ok, acceptLanguage: "" }, "")).toBe("no_accept_language"));
});
