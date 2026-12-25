(function () {
  const esc = value => String(value ?? "").replace(/[&<>"']/g, char => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char]);
  const t = value => typeof window.fpT === "function" ? window.fpT(value) : value;
  const num = value => Number(value).toLocaleString();
  const CATEGORY = {
    quick_win: "Gain rapide : page à améliorer",
    defend: "À entretenir : positions déjà hautes",
    new_content: "Contenu à créer",
  };

  window.FP_ADDON_RENDERERS = window.FP_ADDON_RENDERERS || {};
  window.FP_ADDON_RENDERERS.aiContentStrategist = async function renderAiContentStrategist(root) {
    if (!root) return;
    const topicHtml = topic => `<article class="fp-card" data-acs-topic>
      <h4>#${num(topic.rank)} — ${esc(topic.title)}</h4>
      <p><span class="fp-tag">${esc(t(CATEGORY[topic.metrics?.category] || ""))}</span> <span class="fp-tag">${esc(topic.intent)}</span></p>
      <p><strong>${t("Pourquoi (données) :")}</strong> ${esc(topic.justification)}</p>
      <p>${esc(topic.rationale)}</p>
      <p><strong>${t("Angle :")}</strong> ${esc(topic.angle)}</p>
      <p><strong>${t("Mots-clés :")}</strong> ${topic.keywords.map(esc).join(", ")}</p>
      <details><summary>${t("Brief")}</summary>
        <p><strong>${t("Titre de travail :")}</strong> ${esc(topic.brief?.workingTitle)}</p>
        <p><strong>${t("Lecteur cible :")}</strong> ${esc(topic.brief?.targetReader)}</p>
        <p><strong>${t("Plan :")}</strong></p><ol>${(topic.brief?.outline || []).map(o => `<li>${esc(o)}</li>`).join("")}</ol>
        <p><strong>${t("Points clés :")}</strong></p><ul>${(topic.brief?.keyPoints || []).map(o => `<li>${esc(o)}</li>`).join("")}</ul>
        ${(topic.brief?.internalLinks || []).length ? `<p><strong>${t("Maillage interne :")}</strong></p><ul>${topic.brief.internalLinks.map(l => `<li><a href="${esc(l)}" target="_blank" rel="noopener noreferrer" style="overflow-wrap:anywhere">${esc(l)}</a></li>`).join("")}</ul>` : ""}
      </details></article>`;

    const load = async () => {
      root.innerHTML = `<section class="fp-card" aria-labelledby="acs-title">
        <h2 id="acs-title" class="fp-card-title">${t("AI Content Strategist")}</h2>
        <p>${t("Sujets de contenu priorisés à partir de vos mots-clés suivis, de Google Search Console et de vos audits. Les chiffres viennent de vos données ; l'IA ne fait que regrouper et rédiger les briefs.")}</p>
        <div data-acs-state role="status" aria-live="polite">${t("Chargement…")}</div>
      </section>`;
      const state = root.querySelector("[data-acs-state]");
      try {
        const data = await window.apiAction("GET", "/api/content-strategist");
        const actions = `<p><button type="button" class="fp-btn fp-btn-primary" data-acs-generate ${data.canGenerate ? "" : "disabled"}>${t(data.strategy ? "Régénérer la stratégie" : "Générer la stratégie")}</button>
          <span class="fp-muted">${t("Consomme des crédits IA.")}</span></p><div data-acs-msg role="alert"></div>`;
        const counts = data.dataSummary || {};
        const dataLine = `<p class="fp-muted">${t("Données disponibles :")} ${num(counts.trackedKeywords || 0)} ${t("mots-clés suivis")} · ${num(counts.gscKeywords || 0)} ${t("requêtes GSC")} · ${num(counts.gscPages || 0)} ${t("pages GSC")} · ${num(counts.audits || 0)} ${t("audits")}</p>`;
        let body = "";
        if (!data.canGenerate && !data.strategy) {
          body = `<p>${esc(data.message || t("Aucune donnée exploitable."))}</p>${dataLine}
            <button type="button" class="fp-btn fp-btn-ghost" data-acs-go="keywords">${t("Suivre des mots-clés")}</button>
            <button type="button" class="fp-btn fp-btn-ghost" data-acs-go="integrations">${t(data.gscConnected ? "Ouvrir les intégrations" : "Connecter Google Search Console")}</button>`;
        } else {
          const s = data.strategy;
          body = dataLine + actions + (s ? `<p class="fp-muted">${t("Générée le")} ${esc(new Date(s.createdAt).toLocaleString())}</p>
            <p><strong>${esc(s.summary)}</strong></p><div class="fp-grid">${(s.topics || []).map(topicHtml).join("")}</div>` : `<p>${t("Aucune stratégie générée pour l'instant.")}</p>`);
        }
        state.innerHTML = body;
        state.querySelectorAll("[data-acs-go]").forEach(b => b.addEventListener("click", () => window.navigate && window.navigate(b.dataset.acsGo)));
        state.querySelector("[data-acs-generate]")?.addEventListener("click", async event => {
          const button = event.currentTarget;
          const msg = state.querySelector("[data-acs-msg]");
          button.disabled = true;
          const label = button.textContent;
          button.textContent = t("Génération IA… (jusqu'à une minute)");
          try {
            await window.apiAction("POST", "/api/content-strategist/generate", {});
            await load();
          } catch (error) {
            button.disabled = false;
            button.textContent = label;
            msg.textContent = String(error?.message || t("La génération a échoué. Réessayez."));
          }
        });
      } catch (error) {
        state.setAttribute("role", "alert");
        if (error && (error.status === 402 || error.status === 403 || error.code === "ADDON_REQUIRED")) {
          state.innerHTML = `<p><strong>${t("Add-on non activé")}</strong></p>
            <p>${t("Cette fonctionnalité nécessite l’add-on correspondant. Activez-le depuis Facturation pour accéder à ce panneau.")}</p>
            <button type="button" class="fp-btn fp-btn-primary" data-acs-addons>${t("Voir les add-ons")}</button>`;
          state.querySelector("[data-acs-addons]")?.addEventListener("click", () => window.navigate && window.navigate("addons"));
          return;
        }
        state.innerHTML = `<p>${esc(String(error?.message || t("Stratégie de contenu indisponible pour le moment.")))}</p>
          <button class="fp-btn fp-btn-ghost" type="button" data-acs-retry>${t("Réessayer")}</button>`;
        state.querySelector("[data-acs-retry]")?.addEventListener("click", load);
      }
    };
    await load();
  };
})();
