import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const served = resolve(process.cwd(), "../flowpoint-export");
const read = (file: string) => readFileSync(file, "utf8");

describe("SSO Enterprise commercial honesty", () => {
  for (const path of [resolve(served, "dashboard.js"), resolve(process.cwd(), "../../src/frontend/dashboard.js")]) {
    it(`only advertises the implemented SAML flow: ${path}`, () => {
      const dashboard = read(path);
      const card = dashboard.split("\n").find(line => line.includes("{ key:'ssoEnterprise'"));
      expect(card).toBeDefined();
      expect(card).toContain("roi:'SAML 2.0'");
      expect(card).toContain("Domaine e-mail vérifié");
      expect(card).not.toMatch(/OIDC|SCIM|déprovisioning/);
      expect(dashboard).toContain("['SSO SAML (add-on)', '—', '49 €/mois', '49 €/mois']");
      expect(dashboard).toContain("['Custom domain', '—', '—', 'Bientôt']");
      expect(dashboard).not.toContain("'SLA 99.9%','SSO SAML','White-label portail'");
    });
  }
  it("does not advertise a bundled SSO or a live custom domain in app pricing", () => {
    const pricing = read(resolve(served, "pricing.html"));
    expect(pricing).not.toMatch(/SSO Enterprise \(SAML \/ OIDC\)/);
    expect(pricing).not.toContain('class="fp-feat-check">✓</span><span class="fp-feat-text">SSO SAML</span>');
    expect(pricing).toContain('SSO SAML (add-on · 49 €/mois)');
    expect(pricing).toContain('Domaine personnalisé (bientôt disponible)');
    expect(pricing).toContain('data-addon-key="ssoEnterprise" data-addon-state="beta"');
    expect(pricing).toContain('data-addon-key="customDomain" data-addon-state="coming_soon"');
    expect(read(resolve(served, "fp-locale.js"))).not.toMatch(/SAML (?:2\.0 \/ |and |et )OIDC/);
  });
});
