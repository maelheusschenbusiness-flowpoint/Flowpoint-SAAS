(function () {
  const esc = value => String(value ?? "").replace(/[&<>"']/g, char => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char]);
  const t = value => typeof window.fpT === "function" ? window.fpT(value) : value;
  const num = value => Number(value).toLocaleString();
  const pct = (value, digits) => `${(Number(value) * 100).toFixed(digits)} %`;

  window.FP_ADDON_RENDERERS = window.FP_ADDON_RENDERERS || {};
  window.FP_ADDON_RENDERERS.seoContentDecayRadar = async function renderSeoContentDecayRadar(root) {
    if (!root) return;
    const load = async () => {
      root.innerHTML = `<section class="fp-card" aria-labelledby="scdr-title">
        <h2 id="scdr-title" class="fp-card-title">${t("SEO Content Decay Radar")}</h2>
        <p>${t("Pages qui perdent des clics ou des positions, et pages à CTR faible parmi des positions comparables — données GSC réelles.")}</p>
        <div data-scdr-state role="status" aria-live="polite">${t("Analyse des données Google Search Console…")}</div>
      </section>`;
      const state = root.querySelector("[data-scdr-state]");
      try {
        const data = await window.apiAction("GET", "/api/seo-content-decay-radar");
        if (data.state === "gsc_not_connected") {
          state.innerHTML = `<p>${esc(t(data.message || "Google Search Console n’est pas connecté."))}</p>
            <button type="button" class="fp-btn fp-btn-primary" data-scdr-connect>${t("Connecter Google Search Console")}</button>`;
          state.querySelector("[data-scdr-connect]")?.addEventListener("click", () => window.navigate && window.navigate("integrations"));
          return;
        }
        if (data.state === "no_data") {
          state.innerHTML = `<p>${esc(t(data.message || "Aucune donnée Search Console synchronisée pour le moment."))}</p>
            <p>${t("Lancez une synchronisation depuis les intégrations ; la comparaison nécessite au moins deux périodes de 28 jours de données.")}</p>
            <button type="button" class="fp-btn fp-btn-ghost" data-scdr-connect>${t("Ouvrir les intégrations")}</button>
            <button type="button" class="fp-btn fp-btn-ghost" data-scdr-retry>${t("Actualiser")}</button>`;
          state.querySelector("[data-scdr-connect]")?.addEventListener("click", () => window.navigate && window.navigate("integrations"));
          state.querySelector("[data-scdr-retry]")?.addEventListener("click", load);
          return;
        }
        const items = Array.isArray(data.opportunities) ? data.opportunities : [];
        const ctrItems = Array.isArray(data.ctrOpportunities) ? data.ctrOpportunities : [];
        if (!items.length && !ctrItems.length) {
          state.innerHTML = `<p>${t("Aucune baisse significative détectée sur les pages analysées. Une synchronisation GSC récente est nécessaire pour comparer les deux périodes de 28 jours.")}</p>`;
          return;
        }
        const decay = items.length ? `<h3>${t("Pages en recul")}</h3><div class="fp-grid">${items.map(item => `
          <article class="fp-card">
            <a href="${esc(item.page)}" target="_blank" rel="noopener noreferrer" style="overflow-wrap:anywhere">${esc(item.page)}</a>
            <p>${t("Clics :")} ${num(item.previous?.clicks)} → ${num(item.current?.clicks)}${Number(item.lostClicks) > 0 ? ` (−${num(item.lostClicks)})` : ""}
              · ${t("Impressions :")} ${num(item.previous?.impressions)} → ${num(item.current?.impressions)}${Number(item.lostImpressions) > 0 ? ` (−${num(item.lostImpressions)})` : ""}
              · ${t("CTR :")} ${pct(item.previous?.ctr, 2)} → ${pct(item.current?.ctr, 2)}
              · ${t("Position :")} ${Number(item.previous?.position).toFixed(1)} → ${Number(item.current?.position).toFixed(1)}</p>
            <p>${esc(item.recommendedAction || "")}</p>
            <button type="button" class="fp-btn fp-btn-ghost fp-btn-sm" data-scdr-strategy="${esc(item.page)}">${t("Générer les recommandations IA")}</button>
            <div data-scdr-result></div>
          </article>`).join("")}</div>` : "";
        const lowCtr = ctrItems.length ? `<h3>${t("Pages à faible CTR")}</h3><div class="fp-grid">${ctrItems.map(item => `
          <article class="fp-card">
            <a href="${esc(item.page)}" target="_blank" rel="noopener noreferrer" style="overflow-wrap:anywhere">${esc(item.page)}</a>
            <p>${t("CTR :")} ${pct(item.ctr, 2)} · ${t("Médiane des pages comparables :")} ${pct(item.comparisonCtr, 2)}
              · ${t("Position moyenne :")} ${Number(item.position).toFixed(1)} · ${num(item.impressions)} ${t("impressions")}</p>
            <p>${esc(item.recommendedAction || "")}</p>
          </article>`).join("")}</div>` : "";
        state.innerHTML = `<button type="button" class="fp-btn fp-btn-ghost fp-btn-sm" data-scdr-export>${t("Exporter en CSV")}</button>` + decay + lowCtr;
        state.querySelector("[data-scdr-export]")?.addEventListener("click", () => {
          const cell = v => `"${String(v ?? "").replace(/"/g, '""')}"`;
          const lines = [["type", "page", "clics_avant", "clics_apres", "impressions_avant", "impressions_apres", "ctr_avant", "ctr_apres", "position_avant", "position_apres", "action_recommandee"].join(",")];
          items.forEach(i => lines.push(["baisse", i.page, i.previous?.clicks, i.current?.clicks, i.previous?.impressions, i.current?.impressions, i.previous?.ctr, i.current?.ctr, i.previous?.position, i.current?.position, i.recommendedAction].map(cell).join(",")));
          ctrItems.forEach(i => lines.push(["ctr_faible", i.page, "", i.clicks, "", i.impressions, "", i.ctr, "", i.position, i.recommendedAction].map(cell).join(",")));
          const blob = new Blob(["\ufeff" + lines.join("\n")], { type: "text/csv;charset=utf-8" });
          const a = document.createElement("a");
          a.href = URL.createObjectURL(blob);
          a.download = `seo-content-decay-radar-${new Date().toISOString().slice(0, 10)}.csv`;
          document.body.appendChild(a);
          a.click();
          a.remove();
          setTimeout(() => URL.revokeObjectURL(a.href), 1000);
        });
        state.querySelectorAll("[data-scdr-strategy]").forEach(button => {
          button.addEventListener("click", async () => {
            const result = button.parentElement.querySelector("[data-scdr-result]");
            button.disabled = true;
            button.textContent = t("Génération IA…");
            try {
              const response = await window.apiAction("POST", "/api/seo-content-decay-radar/strategy", { page: button.dataset.scdrStrategy });
              const strategy = response?.strategy;
              if (!strategy || !Array.isArray(strategy.actions)) throw new Error(t("Réponse IA invalide."));
              result.innerHTML = `<p><strong>${esc(strategy.summary)}</strong></p><ol>${strategy.actions.map(action => `
                <li><strong>${esc(action.title)}</strong> — ${esc(action.reason)}
                  <div>${t("À vérifier :")} ${esc(action.validation)}</div></li>`).join("")}</ol>`;
              button.textContent = t("Recommandations générées");
            } catch (error) {
              button.disabled = false;
              button.textContent = t("Générer les recommandations IA");
              result.setAttribute("role", "alert");
              result.textContent = String(error?.message || t("La recommandation IA est indisponible. Réessayez."));
            }
          });
        });
      } catch (error) {
        state.setAttribute("role", "alert");
        if (error && (error.status === 402 || error.status === 403 || error.code === "ADDON_REQUIRED")) {
          state.innerHTML = `<p><strong>${t("Add-on non activé")}</strong></p>
            <p>${t("Cette fonctionnalité nécessite l’add-on correspondant. Activez-le depuis Facturation pour accéder à ce panneau.")}</p>
            <button type="button" class="fp-btn fp-btn-primary" data-scdr-addons>${t("Voir les add-ons")}</button>`;
          state.querySelector("[data-scdr-addons]")?.addEventListener("click", () => window.navigate && window.navigate("addons"));
          return;
        }
        state.innerHTML = `<p>${esc(String(error?.message || t("Données Search Console indisponibles ou accès à cette fonction non activé.")))}</p>
          <button class="fp-btn fp-btn-ghost" type="button" data-scdr-retry>${t("Réessayer")}</button>`;
        state.querySelector("[data-scdr-retry]")?.addEventListener("click", load);
      }
    };
    await load();
  };
})();
