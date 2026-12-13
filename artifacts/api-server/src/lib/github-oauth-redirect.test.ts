import { describe, it, expect } from "vitest";
import { getGithubAuthRedirectUri } from "./github-oauth-redirect.js";

describe("github-oauth-redirect", () => {
  it("n'est jamais relative quand aucune variable n'est définie (cas Main)", () => {
    expect(getGithubAuthRedirectUri({})).toBe("https://app.flowpoint.pro/api/auth/github/callback");
  });
  it("la variable explicite absolue l'emporte", () => {
    const env = { GITHUB_AUTH_REDIRECT_URI: "https://x.example/cb", PUBLIC_URL: "https://y.example" };
    expect(getGithubAuthRedirectUri(env)).toBe("https://x.example/cb");
  });
  it("PUBLIC_URL (ordre historique) puis PUBLIC_BASE_URL, sans double slash", () => {
    expect(getGithubAuthRedirectUri({ PUBLIC_BASE_URL: "https://a.example/" })).toBe("https://a.example/api/auth/github/callback");
    expect(getGithubAuthRedirectUri({ PUBLIC_URL: "https://b.example" })).toBe("https://b.example/api/auth/github/callback");
  });
  it("ignore une valeur relative ou invalide", () => {
    expect(getGithubAuthRedirectUri({ GITHUB_AUTH_REDIRECT_URI: "/api/auth/github/callback", PUBLIC_URL: "pas-une-url" }))
      .toBe("https://app.flowpoint.pro/api/auth/github/callback");
  });
});
