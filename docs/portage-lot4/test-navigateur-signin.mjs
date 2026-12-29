/* Test navigateur du formulaire d'inscription (lot 4) : réseau intercepté, aucun appel Stripe/Google réel.
   Usage : PLAYWRIGHT_FROM=<dossier> node docs/portage-lot4/test-navigateur-signin.mjs */
import { createRequire } from "node:module";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
// Playwright doit être résolvable : PLAYWRIGHT_FROM=<dossier contenant node_modules/playwright>.
const require = createRequire((process.env.PLAYWRIGHT_FROM || process.cwd()) + "/");
const { chromium } = require("playwright");
const HERE = path.dirname(new URL(import.meta.url).pathname);
const ROOT = path.resolve(HERE, "../../artifacts/flowpoint-export");
const OUT = HERE;
const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".json": "application/json", ".webmanifest": "application/manifest+json" };
const srv = http.createServer((q, r) => {
  const p = decodeURIComponent(q.url.split("?")[0]);
  const f = path.join(ROOT, p === "/" ? "signin.html" : p);
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { r.statusCode = 404; return r.end(); }
  r.setHeader("content-type", MIME[path.extname(f)] || "application/octet-stream"); fs.createReadStream(f).pipe(r);
}).listen(0);
await new Promise(r => srv.on("listening", r));
const BASE = `http://127.0.0.1:${srv.address().port}`;
const results = []; let failed = 0;
const check = (name, ok, extra = "") => { results.push(`${ok ? "OK  " : "FAIL"} ${name} ${extra}`); if (!ok) failed++; };
const browser = await chromium.launch();
const apiCalls = [];
async function mk(opts) {
  const ctx = await browser.newContext(opts);
  await ctx.route("**/*", route => {
    const u = new URL(route.request().url());
    if (u.origin === BASE && !u.pathname.startsWith("/api/")) return route.continue();
    if (u.origin !== BASE) { apiCalls.push("EXTERNAL " + u.href); return route.abort(); }
    apiCalls.push(route.request().method() + " " + u.pathname);
    const j = (o, s = 200) => route.fulfill({ status: s, contentType: "application/json", body: JSON.stringify(o) });
    if (u.pathname === "/api/auth/pre-register") {
      const b = JSON.parse(route.request().postData() || "{}");
      ctx.__last = b;
      if (/exists/.test(b.email)) return j({ error: "Un compte existe déjà avec cette adresse email. Veuillez vous connecter.", redirectTo: "/login.html" }, 409);
      return j({ ok: true, preRegisterToken: "tok_test_123" });
    }
    if (u.pathname === "/api/team/invitations/validate") return j({ valid: true, invitation: { orgName: u.searchParams.get("token") === "leak" ? "jane@company.com" : "Acme Agency", email: "new@acme.test", role: "editor", expiresAt: "2027-01-31T00:00:00Z" } });
    if (u.pathname === "/api/team/invitations/accept") return j({ ok: true, sessionToken: "tok", email: "new@acme.test" });
    if (u.pathname === "/api/auth/login-request") return j({ ok: true, message: "neutre" });
    if (u.pathname === "/api/auth/providers") return j({ providers: [{ id: "google", configured: true }] });
    if (u.pathname === "/api/auth/session-restore") return j({ authenticated: false }, 401);
    if (u.pathname === "/api/plans/catalog") return j({ plans: [{ id: "standard", priceMinor: 2900 }, { id: "pro", priceMinor: 7900 }, { id: "ultra", priceMinor: 14900 }] });
    if (u.pathname === "/api/billing/quote") return j({ quote: { trialEligible: true, trialDays: 14, lines: [] } });
    if (u.pathname.startsWith("/api/public/funnel-event")) return j({ ok: true });
    return j({}, 404);
  });
  return ctx;
}
async function fill(page, email = "jane@company.com") {
  await page.fill("#firstName", "Jane"); await page.fill("#lastName", "Smith"); await page.fill("#email", email);
}
// 1. Desktop dark, anglais par défaut
{
  const ctx = await mk({ viewport: { width: 1280, height: 800 }, colorScheme: "dark" });
  const page = await ctx.newPage(); await page.goto(`${BASE}/signin.html`); await page.waitForLoadState("networkidle");
  check("desktop: titre anglais", (await page.textContent("h1")).trim() === "Create your account");
  check("desktop: html lang=en", (await page.getAttribute("html", "lang")) === "en");
  const ids = await page.$$eval("#signup-form input:not([type=hidden]), #signup-form select", els => els.filter(e => e.offsetParent && e.id !== "_hp").map(e => e.id));
  check("desktop: quatre champs visibles (prénom, nom, e-mail, langue) ; le honeypot reste distinct et invisible", JSON.stringify(ids) === JSON.stringify(["firstName", "lastName", "email", "language"]), JSON.stringify(ids));
  check("desktop: honeypot invisible (hors écran, opacité 0, aria-hidden)", await page.$eval("#_hp", e => { const b = e.getBoundingClientRect(); return b.right < 0 && getComputedStyle(e.parentElement).opacity === "0" && e.parentElement.getAttribute("aria-hidden") === "true"; }));
  check("desktop: langue par défaut = English", (await page.inputValue("#language")) === "en");
  for (const id of ["companyName", "country", "address", "city", "postalCode", "vat", "phone"]) check(`desktop: aucun champ ${id}`, (await page.$(`#${id}`)) === null);
  check("desktop: thème sombre", (await page.getAttribute("html", "data-theme")) === "dark");
  await page.screenshot({ path: `${OUT}/signin-desktop-dark-en.png`, type: "png" });
  // soumission → écran plan, offre d'essai
  await fill(page); await page.click("#signup-btn");
  await page.waitForSelector("#plan-screen", { state: "visible" });
  check("desktop: pre-register envoie la langue et pas les anciens champs", ctx.__last.language === "en" && ctx.__last.firstName === "Jane" && !("companyName" in ctx.__last) && !("country" in ctx.__last), JSON.stringify(ctx.__last));
  await page.waitForSelector("[data-fp-offer] .fp-trial-free", { timeout: 5000 }).catch(() => {});
  const offer = await page.$$eval("[data-fp-offer]", els => els.map(e => e.textContent.replace(/\s+/g, " ").trim()));
  check("desktop: offre essai gratuit en avant", offer.length >= 1 && offer.every(t => /14 days free/.test(t) && /\/month after trial/.test(t)), JSON.stringify(offer));
  await page.screenshot({ path: `${OUT}/signin-plan-desktop-dark-en.png`, type: "png" });
  const flush = apiCalls.filter(c => c.includes("funnel-event")).length;
  check("suivi d'étapes : aucun appel funnel-event sans consentement", flush === 0);
  await ctx.close();
}
// 2. Desktop clair + consentement : étapes de funnel
{
  const ctx = await mk({ viewport: { width: 1280, height: 800 }, colorScheme: "light" });
  await ctx.addCookies([{ name: "fp_analytics_consent", value: "accepted", url: BASE }]);
  const page = await ctx.newPage(); await page.goto(`${BASE}/signin.html`); await page.waitForLoadState("networkidle");
  check("clair: thème clair", (await page.getAttribute("html", "data-theme")) === "light");
  await page.screenshot({ path: `${OUT}/signin-desktop-light-en.png`, type: "png" });
  const n0 = apiCalls.filter(c => c.includes("funnel-event")).length;
  check("clair: signup_started émis avec consentement (funnel-tracking.js)", n0 >= 1, `appels=${n0}`);
  await ctx.close();
}
// 3. Mobile
{
  const ctx = await mk({ viewport: { width: 375, height: 740 }, isMobile: true, hasTouch: true, colorScheme: "dark" });
  const page = await ctx.newPage(); await page.goto(`${BASE}/signin.html`); await page.waitForLoadState("networkidle");
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  check("mobile: aucun débordement horizontal", !overflow);
  const h = await page.$eval("#signup-btn", e => e.getBoundingClientRect().height);
  check("mobile: bouton principal tactile (≥ 42 px)", h >= 42, `h=${h}px (identique à Test-Replit)`);
  await page.screenshot({ path: `${OUT}/signin-mobile-dark-en.jpg`, type: "jpeg", quality: 70 });
  // erreur 409 compte existant
  await fill(page, "exists@company.com"); await page.click("#signup-btn");
  await page.waitForSelector("#signup-msg.error, #signup-msg[class*=error]", { timeout: 5000 }).catch(() => {});
  const msg = (await page.textContent("#signup-msg")).replace(/\s+/g, " ");
  check("mobile: compte existant → message anglais localisé", /An account already exists with this email address/.test(msg), msg);
  await page.screenshot({ path: `${OUT}/signin-mobile-error-en.jpg`, type: "jpeg", quality: 70 });
  await ctx.close();
}
// 4. Bascule de langue : français via ?lang=fr, puis envoi de la langue
{
  const ctx = await mk({ viewport: { width: 1280, height: 800 }, colorScheme: "light" });
  const page = await ctx.newPage(); await page.goto(`${BASE}/signin.html?lang=fr`); await page.waitForLoadState("networkidle");
  const t = (await page.textContent("h1")).trim();
  check("français: titre traduit", /^Créer votre compte/.test(t), t);
  check("français: html lang=fr", (await page.getAttribute("html", "lang")) === "fr");
  await page.screenshot({ path: `${OUT}/signin-desktop-light-fr.png`, type: "png" });
  await fill(page); await page.click("#signup-btn");
  await page.waitForSelector("#plan-screen", { state: "visible" });
  check("français: pre-register envoie language=fr", ctx.__last.language === "fr");
  await ctx.close();
  const ctx2 = await mk({ viewport: { width: 1280, height: 800 } });
  { const ctx3 = await mk({ viewport: { width: 1280, height: 800 } }); const pg = await ctx3.newPage(); await pg.goto(`${BASE}/signin.html`); await pg.waitForLoadState("networkidle");
    await pg.selectOption("#language", "es"); await fill(pg); await pg.click("#signup-btn"); await pg.waitForSelector("#plan-screen", { state: "visible" });
    check("sélecteur: choix « es » envoyé et mémorisé", ctx3.__last.language === "es" && (await pg.evaluate(() => localStorage.getItem("fp:language"))) === "es");
    await pg.close(); }
  const p2 = await ctx2.newPage(); await p2.goto(`${BASE}/signin.html?lang=de`); await p2.waitForLoadState("networkidle");
  check("allemand: pages d'inscription restent en anglais", (await p2.textContent("h1")).trim() === "Create your account");
  await fill(p2); await p2.click("#signup-btn"); await p2.waitForSelector("#plan-screen", { state: "visible" });
  check("allemand: pre-register envoie language=de", ctx2.__last.language === "de");
  await ctx2.close();
}
// 5. Connexion
{
  const ctx = await mk({ viewport: { width: 1280, height: 800 }, colorScheme: "dark" });
  const page = await ctx.newPage(); await page.goto(`${BASE}/login.html`); await page.waitForLoadState("networkidle");
  check("login: anglais par défaut", /Sign in|Welcome|sign-in/i.test(await page.textContent("body")));
  await page.screenshot({ path: `${OUT}/login-desktop-dark-en.png`, type: "png" });
  await page.goto(`${BASE}/login.html?lang=fr`); await page.waitForLoadState("networkidle");
  check("login: français traduit", /Connexion|connecter/i.test(await page.textContent("body")));
  await ctx.close();
}
// 6. Invitation (page publique) et libellé d'organisation
{
  const ctx = await mk({ viewport: { width: 1280, height: 800 }, colorScheme: "dark" });
  for (const [lang, rx] of [["en", /Acme Agency/], ["fr", /Acme Agency/]]) {
    const page = await ctx.newPage(); await page.goto(`${BASE}/accept-invitation.html?token=ok&email=new%40acme.test&lang=${lang}`); await page.waitForLoadState("networkidle");
    await page.waitForSelector("#stateValid", { state: "visible" }).catch(() => {});
    check(`invitation (${lang}): organisation affichée`, rx.test(await page.textContent("#inviteInfo")));
    await page.close();
  }
  const leak = await ctx.newPage(); await leak.goto(`${BASE}/accept-invitation.html?token=leak&email=new%40acme.test`); await leak.waitForLoadState("networkidle");
  const info = await leak.textContent("#inviteInfo");
  check("invitation: une adresse e-mail n'est jamais affichée comme nom d'organisation", !/jane@company\.com/.test(info) && /FlowPoint/.test(info), info.replace(/\s+/g, " "));
  await leak.screenshot({ path: `${OUT}/accept-invitation-en.jpg`, type: "jpeg", quality: 70 });
  const lg = await ctx.newPage(); await lg.goto(`${BASE}/login.html`); await lg.waitForLoadState("networkidle");
  await lg.fill("input[type=email]", "inconnu@example.test"); await lg.click("button[type=submit]");
  await lg.waitForSelector("#fp-success", { state: "visible" });
  check("login: réponse neutre + lien « Create your account » (sans redirection automatique)", (await lg.isVisible("#fp-success a[href='/signin.html']")) && lg.url().includes("login.html"));
  await lg.screenshot({ path: `${OUT}/login-neutral-en.jpg`, type: "jpeg", quality: 70 });
  await ctx.close();
}
check("aucun appel réseau externe (Stripe/Google…)", !apiCalls.some(c => c.startsWith("EXTERNAL")), apiCalls.filter(c => c.startsWith("EXTERNAL")).join(","));
await browser.close(); srv.close();
console.log(results.join("\n")); console.log(failed ? `ECHECS: ${failed}` : "TOUT OK");
process.exit(failed ? 1 : 0);
