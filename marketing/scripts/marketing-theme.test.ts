import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import {
  normalizeMarketingThemeMode,
  readMarketingThemeCookie,
  resolveMarketingThemeMode,
} from "../shared/marketing-theme";
import { injectMetadata } from "../server/seo-metadata";

const template = readFileSync("client/index.html", "utf8");

test("theme preference accepts only system, light, or dark", () => {
  assert.equal(normalizeMarketingThemeMode(" dark "), "dark");
  assert.equal(normalizeMarketingThemeMode("LIGHT"), "light");
  assert.equal(normalizeMarketingThemeMode("system"), "system");
  assert.equal(normalizeMarketingThemeMode("contrast"), null);
  assert.equal(normalizeMarketingThemeMode(null), null);
});

test("legacy theme cookies are parsed safely but never override the system", () => {
  assert.equal(readMarketingThemeCookie("session=abc; flowpoint-theme=dark"), "dark");
  assert.equal(readMarketingThemeCookie("flowpoint-theme=%6C%69%67%68%74"), "light");
  assert.equal(readMarketingThemeCookie("flowpoint-theme=dark%ZZ"), null);
  assert.equal(resolveMarketingThemeMode(undefined), "system");
  assert.equal(resolveMarketingThemeMode("flowpoint-theme=invalid"), "system");
  assert.equal(resolveMarketingThemeMode("flowpoint-theme=dark"), "system");
  assert.equal(resolveMarketingThemeMode("flowpoint-theme=light"), "system");
});

test("SSR keeps English as the default and ignores stale theme selections", () => {
  const defaultDocument = injectMetadata(template, "/", "fr", "system");
  const savedDarkDocument = injectMetadata(template, "/pricing", "fr", resolveMarketingThemeMode("flowpoint-theme=dark"));
  const resourceDocument = injectMetadata(
    template,
    "/resources/seo-guide",
    "fr",
    resolveMarketingThemeMode("flowpoint-theme=light"),
  );

  assert.match(defaultDocument, /<html lang="en" data-theme="system">/);
  assert.match(savedDarkDocument, /<html lang="fr" data-theme="system">/);
  assert.match(resourceDocument, /<html lang="en" data-theme="system">/);
  assert.match(savedDarkDocument, /<title>SEO &amp; Digital Growth Software Pricing/);
  assert.match(savedDarkDocument, /<link rel="canonical" href="https:\/\/flowpoint\.pro\/pricing"/);
});

test("theme bootstrap runs before client hydration and resolves the landing theme", () => {
  const rootPosition = template.indexOf('<div id="root"></div>');
  const themeSyncPosition = template.indexOf('document.querySelector("#root .fp2-page")');
  const clientScriptPosition = template.indexOf('src="/src/main.tsx"');

  assert.ok(rootPosition >= 0);
  assert.ok(themeSyncPosition > rootPosition);
  assert.ok(clientScriptPosition > themeSyncPosition);
  assert.match(template, /prefers-color-scheme: dark/);
  assert.doesNotMatch(template, /data-theme-picker|flowpoint-theme=/);
});

test("first paint uses the OS scheme even when legacy data and cookies disagree", () => {
  const script = [...template.matchAll(/<script>([\s\S]*?)<\/script>/g)]
    .map(match => match[1]).find(code => code.includes("prefers-color-scheme: dark"));
  assert.ok(script);
  for (const systemDark of [false, true]) {
    const calls: unknown[][] = [];
    const root = {
      dataset: { theme: systemDark ? "light" : "dark" },
      classList: { toggle: (...args: unknown[]) => calls.push(args) },
      style: { colorScheme: "" },
    };
    runInNewContext(script, {
      document: { documentElement: root, cookie: "flowpoint-theme=dark" },
      window: { matchMedia: () => ({ matches: systemDark }), localStorage: { getItem() { throw Error("legacy theme must not be read"); } } },
    });
    assert.equal(root.dataset.theme, "system");
    assert.equal(root.style.colorScheme, systemDark ? "dark" : "light");
    assert.deepEqual(calls, [["dark", systemDark]]);
  }
});

test("marketing surfaces and navigation keep the automatic choice", () => {
  for (const path of [
    "client/src/components/Navigation.tsx",
    "client/src/components/home/flowpoint-landing/LandingV2.tsx",
    "client/src/pages/ThankYou.tsx",
    "client/src/pages/not-found.tsx",
  ]) {
    assert.doesNotMatch(readFileSync(path, "utf8"), /ThemePicker|data-theme-picker/);
  }
  const provider = readFileSync("client/src/components/ThemeProvider.tsx", "utf8");
  assert.match(provider, /addEventListener\("change", applyTheme\)/);
  assert.doesNotMatch(provider, /localStorage\.|document\.cookie\s*=/);
  const css = readFileSync("client/src/components/home/flowpoint-landing/LightTheme.css", "utf8");
  assert.match(css, /\.fp2-page\[data-theme="light"\] \{[\s\S]*?--bg: #fff/);
  assert.match(css, /\.fp2-results-feature \{[\s\S]*?background: #fff/);
});
