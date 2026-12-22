import { describe, expect, it } from "vitest";
import { sessionCookieSameSite } from "./session-cookie.js";

describe("sessionCookieSameSite", () => {
  it("renvoie \"lax\"", () => {
    expect(sessionCookieSameSite()).toBe("lax");
  });

  it("n'emet jamais SameSite=None (surface CSRF)", () => {
    expect(sessionCookieSameSite()).not.toBe("none");
  });

  it("donne la meme valeur a chaque appel", () => {
    expect(sessionCookieSameSite()).toBe(sessionCookieSameSite());
  });
});
