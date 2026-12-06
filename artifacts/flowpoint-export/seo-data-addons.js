/* Panneaux des add-ons SEO data : Keyword Domination Engine, Advanced SEO Lab, Backlink Intelligence.
 * Chaque panneau lit uniquement les routes serveur protegees par requireAddon ; aucune valeur n'est inventee.
 * Les donnees externes (DataForSEO) restent fail-closed : l'etat « non configure / indisponible » est affiche tel quel. */
(function () {
  const esc = value => String(value ?? "").replace(/[&<>"']/g, char => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char]);
  const t = value => typeof window.fpT === "function" ? window.fpT(value) : value;
  const num = value => (value === null || value === undefined || !Number.isFinite(Number(value))) ? "—" : Number(value).toLocaleString("fr-FR");

  window.FP_ADDON_RENDERERS = window.FP_ADDON_RENDERERS || {};

  const call = (method, path, body) => window.apiAction(method, path, body, { retries: 0 });

  /** Etat d'erreur honnete : acces refuse (add-on), limite, fournisseur indisponible ou erreur generique. */
  function lockedPrice(addonKey) {
    const def = window.STATE && window.STATE.billingCatalog && window.STATE.billingCatalog.addonsByKey && window.STATE.billingCatalog.addonsByKey[addonKey];
    if (!def || !(Number(def.priceMinor) > 0)) return "";
    const eur = Number(def.priceMinor) / 100;
    const plans = Array.isArray(def.allowedPlans) ? def.allowedPlans.map(p => p.charAt(0).toUpperCase() + p.slice(1)).join(" / ") : "";
    const current = String((window.STATE && window.STATE.me && window.STATE.me.plan) || "").toLowerCase();
    const blocked = Array.isArray(def.allowedPlans) && current && !def.allowedPlans.includes(current);
    return " " + (blocked ? t("Disponible avec les forfaits") + " " + plans + " : " : "") + (eur % 1 === 0 ? String(eur) : eur.toFixed(2).replace(".", ",")) + " €/" + t("mois") + ".";
  }

  function errorHtml(error, retryAttr, addonKey) {
    const status = Number(error && error.status) || 0;
    const code = String((error && error.code) || "");
    if (status === 402 || status === 403 || code === "ADDON_REQUIRED") {
      return `<div role="alert" data-fp-state="locked"><p><strong>${t("Add-on non activé")}</strong></p>
        <p>${t("Cette fonctionnalité nécessite l’add-on correspondant. Activez-le depuis Facturation pour accéder à ce panneau.")}${esc(lockedPrice(addonKey))}</p>
        <button type="button" class="fp-btn fp-btn-primary" data-fp-goto-addons>${t("Voir les add-ons")}</button></div>`;
    }
    let message;
    if (status === 429) message = t("Une analyse récente est déjà en cours de refroidissement. Patientez quelques instants avant de relancer.");
    else if (status === 503 || status === 502) message = t("Le fournisseur de données est indisponible ou non configuré. Aucune donnée n’est affichée tant qu’il ne répond pas.");
    else message = (error && error.message) ? String(error.message) : t("Données indisponibles. Réessayez.");
    return `<div role="alert" data-fp-state="error"><p>${esc(message)}</p>
      <button type="button" class="fp-btn fp-btn-ghost" ${retryAttr}>${t("Réessayer")}</button></div>`;
  }

  function bindCommon(box, retry) {
    box.querySelector("[data-fp-goto-addons]")?.addEventListener("click", () => window.navigate && window.navigate("addons"));
    box.querySelector("[data-fp-retry]")?.addEventListener("click", retry);
  }

  function defaultDomain() {
    try {
      const audit = window.STATE && window.STATE.audits && window.STATE.audits[0];
      if (audit && audit.url) return new URL(audit.url).hostname;
    } catch (_) { /* pas d'audit exploitable */ }
    try {
      const site = window.STATE && window.STATE.me && window.STATE.me.org && window.STATE.me.org.website;
      if (site) return new URL(/^https?:\/\//.test(site) ? site : "https://" + site).hostname;
    } catch (_) { /* site non renseigne */ }
    return "";
  }

  function shell(root, id, title, intro) {
    root.innerHTML = `<div class="fp-section-header"><div><h1 id="${id}-title">${esc(t(title))}</h1>
      <div class="fp-section-sub">${esc(t(intro))}</div></div></div>
      <section class="fp-card" aria-labelledby="${id}-title" style="padding:16px">
      <div data-fp-body role="status" aria-live="polite"></div>
    </section>`;
    return root.querySelector("[data-fp-body]");
  }

  /* ─────────── Keyword Domination Engine ─────────── */
  window.FP_ADDON_RENDERERS.keywordDomination = async function renderKeywordDomination(root) {
    if (!root) return;
    const body = shell(root, "fp-kde", "Keyword Domination Engine",
      "Priorisation de vos mots-clés suivis : mots-clés en distance de frappe (positions 4 à 20), pertes de position et top 3. Le score de priorité est une aide au tri, pas une prévision de trafic.");
    const load = async () => {
      body.innerHTML = t("Chargement des mots-clés suivis…");
      try {
        const data = await call("GET", "/api/keywords/domination");
        const s = data.summary || {};
        if (!Number(s.tracked)) {
          body.innerHTML = `<p>${t("Aucun mot-clé suivi pour le moment. Ajoutez des mots-clés dans Croissance > Mots-clés pour obtenir une priorisation.")}</p>
            <button type="button" class="fp-btn fp-btn-primary" data-fp-goto-keywords>${t("Ajouter des mots-clés")}</button>`;
          body.querySelector("[data-fp-goto-keywords]")?.addEventListener("click", () => { window.navigate("keywords"); });
          return;
        }
        const opp = Array.isArray(data.opportunities) ? data.opportunities : [];
        const risk = Array.isArray(data.atRisk) ? data.atRisk : [];
        const row = (item, withScore) => `<tr>
          <td style="overflow-wrap:anywhere">${esc(item.keyword)}</td>
          <td>${num(item.position)}</td>
          <td>${item.change === null || item.change === undefined ? "—" : (item.change > 0 ? "+" : "") + num(item.change)}</td>
          <td>${num(item.searchVolume)}</td>
          <td>${item.difficultyKnown ? num(item.difficulty) : "—"}</td>
          ${withScore ? `<td>${num(item.priorityScore)}</td>` : ""}
          <td><button type="button" class="fp-btn fp-btn-ghost fp-btn-sm" data-fp-mission="${esc(item.keyword)}">${t("Créer une mission")}</button></td>
        </tr>`;
        const head = withScore => `<thead><tr><th>${t("Mot-clé")}</th><th>${t("Position")}</th><th>${t("Évolution")}</th><th>${t("Volume")}</th><th>${t("Difficulté")}</th>${withScore ? `<th>${t("Score de priorité")}</th>` : ""}<th></th></tr></thead>`;
        body.innerHTML = `<div class="fp-stat-row">
            <div class="fp-stat-card"><div class="fp-stat-card-label">${t("Mots-clés suivis")}</div><div class="fp-stat-card-value">${num(s.tracked)}</div></div>
            <div class="fp-stat-card"><div class="fp-stat-card-label">${t("Top 3")}</div><div class="fp-stat-card-value">${num(s.top3)}</div></div>
            <div class="fp-stat-card"><div class="fp-stat-card-label">${t("Distance de frappe")}</div><div class="fp-stat-card-value">${num(s.strikingDistance)}</div></div>
            <div class="fp-stat-card"><div class="fp-stat-card-label">${t("En perte de position")}</div><div class="fp-stat-card-value">${num(s.atRisk)}</div></div>
          </div>
          <h3>${t("Opportunités prioritaires")}</h3>
          ${opp.length ? `<div style="overflow-x:auto"><table class="fp-data-table">${head(true)}<tbody>${opp.map(i => row(i, true)).join("")}</tbody></table></div>`
            : `<p>${t("Aucun mot-clé entre les positions 4 et 20 pour le moment.")}</p>`}
          <h3>${t("Mots-clés en perte de position")}</h3>
          ${risk.length ? `<div style="overflow-x:auto"><table class="fp-data-table">${head(false)}<tbody>${risk.map(i => row(i, false)).join("")}</tbody></table></div>`
            : `<p>${t("Aucune perte de position de 3 rangs ou plus détectée.")}</p>`}`;
        body.querySelectorAll("[data-fp-mission]").forEach(btn => btn.addEventListener("click", () => {
          if (typeof window._fpMQ === "function") window._fpMQ(t("Optimiser le mot-clé : ") + btn.dataset.fpMission, "Keywords", "high");
        }));
      } catch (error) {
        body.innerHTML = errorHtml(error, "data-fp-retry", "keywordDomination");
        bindCommon(body, load);
      }
    };
    await load();
  };

  /* ─────────── Advanced SEO Lab ─────────── */
  window.FP_ADDON_RENDERERS.advancedSeoLab = async function renderAdvancedSeoLab(root) {
    if (!root) return;
    const body = shell(root, "fp-asl", "Advanced SEO Lab",
      "Génère des missions SEO à partir de vos mots-clés Google Search Console récents, avec la difficulté et le volume mesurés par DataForSEO. Aucune mission n’est générée sans données réelles.");
    body.setAttribute("role", "region");
    body.innerHTML = `<label for="fp-asl-domain">${t("Domaine à analyser")}</label>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin:8px 0">
        <input id="fp-asl-domain" class="fp-input" type="text" maxlength="253" placeholder="exemple.fr" value="${esc(defaultDomain())}" style="min-width:240px">
        <button type="button" class="fp-btn fp-btn-primary" data-fp-generate>${t("Générer les missions")}</button>
      </div>
      <div data-fp-result role="status" aria-live="polite"></div>`;
    const result = body.querySelector("[data-fp-result]");
    const button = body.querySelector("[data-fp-generate]");
    const generate = async () => {
      const domain = String(body.querySelector("#fp-asl-domain").value || "").trim().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
      if (!domain) { result.setAttribute("role", "alert"); result.textContent = t("Saisissez un domaine à analyser."); return; }
      button.disabled = true;
      result.setAttribute("role", "status");
      result.textContent = t("Analyse en cours…");
      try {
        const data = await call("POST", "/api/seo/generate-missions", { domain });
        const missions = Array.isArray(data.missions) ? data.missions : [];
        if (!missions.length) { result.textContent = t("Aucune mission générée : le fournisseur n’a renvoyé aucune donnée exploitable."); return; }
        result.innerHTML = `<div style="overflow-x:auto"><table class="fp-data-table"><thead><tr>
          <th>${t("Mot-clé")}</th><th>${t("Difficulté")}</th><th>${t("Volume")}</th><th>${t("Actions proposées")}</th><th></th></tr></thead><tbody>
          ${missions.map(m => `<tr><td style="overflow-wrap:anywhere">${esc(m.keyword)}</td><td>${num(m.difficulty)}</td><td>${num(m.volume)}</td>
            <td>${(Array.isArray(m.actionPlan) ? m.actionPlan : []).map(a => esc(a)).join(" · ")}</td>
            <td><button type="button" class="fp-btn fp-btn-ghost fp-btn-sm" data-fp-mission="${esc(m.keyword)}">${t("Créer une mission")}</button></td></tr>`).join("")}
          </tbody></table></div>`;
        result.querySelectorAll("[data-fp-mission]").forEach(btn => btn.addEventListener("click", () => {
          if (typeof window._fpMQ === "function") window._fpMQ(t("Optimiser le mot-clé : ") + btn.dataset.fpMission, "Keywords", "high");
        }));
      } catch (error) {
        const status = Number(error && error.status) || 0;
        const code = String((error && error.code) || "");
        if (status === 422 || code === "SEO_KEYWORDS_UNAVAILABLE") {
          result.setAttribute("role", "alert");
          result.innerHTML = `<p>${t("Aucun mot-clé Google Search Console récent n’est disponible. Connectez Google Search Console et lancez une synchronisation.")}</p>
            <button type="button" class="fp-btn fp-btn-ghost" data-fp-goto-integrations>${t("Ouvrir les intégrations")}</button>`;
          result.querySelector("[data-fp-goto-integrations]")?.addEventListener("click", () => window.navigate("integrations"));
        } else {
          result.innerHTML = errorHtml(error, "data-fp-retry", "advancedSeoLab");
          bindCommon(result, generate);
        }
      } finally { button.disabled = false; }
    };
    button.addEventListener("click", generate);
  };

  /* ─────────── Backlink Intelligence ─────────── */
  window.FP_ADDON_RENDERERS.backlinkIntelligence = async function renderBacklinkIntelligence(root) {
    if (!root) return;
    const body = shell(root, "fp-bli", "Backlink Intelligence",
      "Synthèse du profil de liens d’un domaine fournie par DataForSEO. Sans fournisseur configuré, aucune valeur n’est affichée ni estimée.");
    body.setAttribute("role", "region");
    body.innerHTML = `<label for="fp-bli-domain">${t("Domaine à analyser")}</label>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin:8px 0">
        <input id="fp-bli-domain" class="fp-input" type="text" maxlength="253" placeholder="exemple.fr" value="${esc(defaultDomain())}" style="min-width:240px">
        <button type="button" class="fp-btn fp-btn-primary" data-fp-analyze>${t("Analyser les backlinks")}</button>
      </div>
      <div data-fp-result role="status" aria-live="polite"></div>`;
    const result = body.querySelector("[data-fp-result]");
    const button = body.querySelector("[data-fp-analyze]");
    const analyze = async () => {
      const domain = String(body.querySelector("#fp-bli-domain").value || "").trim().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
      if (!domain) { result.setAttribute("role", "alert"); result.textContent = t("Saisissez un domaine à analyser."); return; }
      button.disabled = true;
      result.setAttribute("role", "status");
      result.textContent = t("Analyse en cours…");
      try {
        const data = await call("GET", "/api/seo/backlinks?domain=" + encodeURIComponent(domain));
        if (data.available === false) {
          const reasons = {
            not_configured: t("Le fournisseur de données de backlinks (DataForSEO) n’est pas configuré pour cette organisation."),
            provider_error: t("Le fournisseur de données de backlinks est momentanément indisponible. Réessayez plus tard."),
            no_result: t("Le fournisseur n’a renvoyé aucune donnée de backlinks pour ce domaine."),
          };
          result.setAttribute("role", "alert");
          result.innerHTML = `<p>${esc(reasons[data.reason] || t("Données de backlinks indisponibles."))}</p>
            <button type="button" class="fp-btn fp-btn-ghost" data-fp-retry>${t("Réessayer")}</button>`;
          bindCommon(result, analyze);
          return;
        }
        const cell = (label, value) => `<div class="fp-stat-card"><div class="fp-stat-card-label">${t(label)}</div><div class="fp-stat-card-value">${num(value)}</div></div>`;
        result.innerHTML = `<div class="fp-stat-row">
          ${cell("Backlinks", data.totalBacklinks ?? data.backlinks)}
          ${cell("Domaines référents", data.totalDomains ?? data.referring_domains)}
          ${cell("Domain rank", data.domainRating ?? data.domain_rank)}
          ${cell("Liens dofollow", data.dofollow)}
        </div><p>${t("Source : DataForSEO — domaine")} ${esc(data.domain || domain)}</p>`;
      } catch (error) {
        result.innerHTML = errorHtml(error, "data-fp-retry", "backlinkIntelligence");
        bindCommon(result, analyze);
      } finally { button.disabled = false; }
    };
    button.addEventListener("click", analyze);
  };
})();
