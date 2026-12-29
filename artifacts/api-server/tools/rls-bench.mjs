#!/usr/bin/env node
/**
 * rls-bench.mjs — surcout de la RLS PostgreSQL (role `app_user`) sur base LOCALE.
 *
 * Compare, sur les MEMES requetes et les memes donnees :
 *   (A) « mode GUC seul » : connexion privilegiee, BEGIN + SET LOCAL app.current_org_id
 *       (aucun changement de role : la RLS ne s'applique pas — etat de production actuel) ;
 *   (B) « RLS appliquee » : BEGIN + SET LOCAL app.current_org_id + SET LOCAL ROLE app_user.
 *
 * Usage (base deja migree par `pnpm run migrate`, roles app_user/anon/... crees,
 * GRANT ALL ... TO app_user accordes) :
 *   DATABASE_URL=postgresql://user:pass@127.0.0.1:5432/base node tools/rls-bench.mjs \
 *     [--orgs 120] [--iters 2000] [--concurrency 8] [--json sortie.json]
 *
 * SECURITE : refuse toute base non locale (127.0.0.1 / localhost / socket) et
 * n'ecrit que des lignes `bench-org-*`, supprimees en fin d'execution.
 * Les tables reelles (monitors, audits, tracked_keywords, notifications) sont
 * utilisees : index et politiques sont donc ceux du schema de production.
 */
import pg from "pg";
import { writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };
const ORGS = Number(arg("orgs", 120));
const ITERS = Number(arg("iters", 2000));
const CONC = Number(arg("concurrency", 8));
const JSON_OUT = arg("json", null);
const URL_ = process.env.DATABASE_URL;
if (!URL_) { console.error("DATABASE_URL requis"); process.exit(2); }
const host = new URL(URL_).hostname;
if (!["127.0.0.1", "localhost", "::1", ""].includes(host)) {
  console.error(`Refus : la base (${host}) n'est pas locale. Ce banc ne tourne que sur une base locale.`); process.exit(2);
}

// Volumes : >= 50 000 lignes reparties sur 4 tables (mono-organisation ~ 1/ORGS).
const ROWS = { monitors: 10_000, audits: 15_000, tracked_keywords: 15_000, notifications: 20_000 };
const orgId = (i) => `bench-org-${String(i % ORGS).padStart(3, "0")}`;

const QUERIES = {
  monitors_list: { sql: `SELECT id, name, url, status, uptime, latency FROM monitors WHERE org_id = $1 ORDER BY created_at DESC LIMIT 50`, noFilter: `SELECT id, name, url, status, uptime, latency FROM monitors ORDER BY created_at DESC LIMIT 50` },
  audits_agg: { sql: `SELECT count(*)::int AS n, avg(score)::int AS avg_score FROM audits WHERE org_id = $1 AND created_at > now() - interval '90 days'`, noFilter: `SELECT count(*)::int AS n, avg(score)::int AS avg_score FROM audits WHERE created_at > now() - interval '90 days'` },
  keywords_top: { sql: `SELECT keyword, current_position, search_volume FROM tracked_keywords WHERE org_id = $1 AND active = true ORDER BY search_volume DESC NULLS LAST LIMIT 20`, noFilter: `SELECT keyword, current_position, search_volume FROM tracked_keywords WHERE active = true ORDER BY search_volume DESC NULLS LAST LIMIT 20` },
  notifications_feed: { sql: `SELECT id, type, title, created_at FROM notifications WHERE org_id = $1 AND (recipient_id IS NULL OR recipient_id = ANY($2::text[])) ORDER BY created_at DESC LIMIT 50`, noFilter: `SELECT id, type, title, created_at FROM notifications WHERE (recipient_id IS NULL OR recipient_id = ANY($1::text[])) ORDER BY created_at DESC LIMIT 50`, extra: [["u1"]] },
};

const pct = (a, p) => a[Math.min(a.length - 1, Math.floor((p / 100) * a.length))];
const ms = (x) => Math.round(x * 1000) / 1000;
const stats = (arr) => { const s = [...arr].sort((a, b) => a - b); const sum = s.reduce((x, y) => x + y, 0);
  return { n: s.length, mean: ms(sum / s.length), p50: ms(pct(s, 50)), p95: ms(pct(s, 95)), p99: ms(pct(s, 99)), max: ms(s[s.length - 1]) }; };

// SET LOCAL ne prend pas de parametre $n : on echappe le litteral comme withOrgDbClient.
async function runTx(client, mode, org, sql, params) {
  await client.query("BEGIN");
  await client.query(`SET LOCAL "app.current_org_id" = '${org.replace(/'/g, "''")}'`);
  if (mode === "B") await client.query("SET LOCAL ROLE app_user");
  const r = await client.query(sql, params);
  await client.query("COMMIT");
  return r;
}

async function main() {
  const pool = new pg.Pool({ connectionString: URL_, max: Math.max(CONC, 2) + 1 });
  const admin = await pool.connect();
  const cleanup = async () => {
    for (const t of Object.keys(ROWS)) await admin.query(`DELETE FROM ${t} WHERE org_id LIKE 'bench-org-%'`);
  };
  try {
    const sv = (await admin.query("SHOW server_version")).rows[0].server_version;
    const sup = (await admin.query("SELECT rolsuper, rolbypassrls, rolname FROM pg_roles WHERE rolname = current_user")).rows[0];
    try { await admin.query("SET ROLE app_user"); await admin.query("RESET ROLE"); } catch { console.error("`app_user` n'est pas utilisable (SET ROLE refuse)"); process.exit(2); }
    console.log(`PostgreSQL ${sv} — connexion ${sup.rolname} (superuser=${sup.rolsuper}, bypassrls=${sup.rolbypassrls})`);
    for (const t of Object.keys(ROWS)) {
      const f = (await admin.query(`SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname=$1 AND relnamespace='public'::regnamespace`, [t])).rows[0];
      if (!f?.relrowsecurity) { console.error(`RLS non activee sur ${t} : schema non migre ?`); process.exit(2); }
    }

    await cleanup();
    console.log(`Chargement : ${ORGS} organisations, ${Object.values(ROWS).reduce((a, b) => a + b, 0)} lignes…`);
    const t0 = performance.now();
    await admin.query(`INSERT INTO monitors (id, org_id, name, url, status, uptime, latency, created_at)
      SELECT 'bench-mon-'||g, 'bench-org-'||lpad((g % $1)::text,3,'0'), 'Moniteur '||g, 'https://ex'||g||'.test', (ARRAY['up','down','up'])[1+g%3], 99.9, 50+g%400, now() - (g||' minutes')::interval
      FROM generate_series(1,$2) g`, [ORGS, ROWS.monitors]);
    await admin.query(`INSERT INTO audits (id, org_id, url, score, status, speed, issues, created_at)
      SELECT 'bench-aud-'||g, 'bench-org-'||lpad((g % $1)::text,3,'0'), 'https://ex'||(g%500)||'.test', g%100, 'done', g%100, g%30, now() - (g||' minutes')::interval
      FROM generate_series(1,$2) g`, [ORGS, ROWS.audits]);
    await admin.query(`INSERT INTO tracked_keywords (id, org_id, keyword, search_volume, current_position, active, device, location, created_at)
      SELECT 'bench-kw-'||g, 'bench-org-'||lpad((g % $1)::text,3,'0'), 'mot-cle-'||g, (g*7919)%90000, 1+g%100, (g%10)<>0, 'desktop', 'France', now() - (g||' minutes')::interval
      FROM generate_series(1,$2) g`, [ORGS, ROWS.tracked_keywords]);
    await admin.query(`INSERT INTO notifications (id, org_id, type, title, message, recipient_id, created_at)
      SELECT 'bench-not-'||g, 'bench-org-'||lpad((g % $1)::text,3,'0'), 'info', 'Notification '||g, 'm', CASE WHEN g%3=0 THEN 'u1' ELSE NULL END, now() - (g||' seconds')::interval
      FROM generate_series(1,$2) g`, [ORGS, ROWS.notifications]);
    for (const t of Object.keys(ROWS)) await admin.query(`ANALYZE ${t}`);
    console.log(`Chargement termine en ${((performance.now() - t0) / 1000).toFixed(1)} s`);

    const result = { postgres: sv, orgs: ORGS, rows: ROWS, iters: ITERS, concurrency: CONC, latency: {}, throughput: {}, plans: {} };
    const paramsOf = (q, org, filtered) => filtered ? [org, ...(q.extra ?? [])] : [...(q.extra ?? [])];

    // ── Latence : une connexion, blocs A/B alternes (annule la derive thermique/cache) ──
    const c = await pool.connect();
    const BLOCK = 250;
    for (const [name, q] of Object.entries(QUERIES)) {
      for (let i = 0; i < 300; i++) { await runTx(c, i % 2 ? "A" : "B", orgId(i), q.sql, paramsOf(q, orgId(i), true)); } // chauffe
      const lat = { A: [], B: [] }; let done = 0, k = 0;
      while (done < ITERS) {
        for (const mode of ["A", "B"]) {
          for (let i = 0; i < BLOCK && lat[mode].length < ITERS; i++, k++) {
            const org = orgId(k * 7 + 3);
            const t = performance.now();
            await runTx(c, mode, org, q.sql, paramsOf(q, org, true));
            lat[mode].push(performance.now() - t);
          }
        }
        done = Math.min(lat.A.length, lat.B.length);
      }
      result.latency[name] = { A: stats(lat.A), B: stats(lat.B) };
    }
    // Sans filtre applicatif : la RLS est la SEULE protection (requete « nue »).
    for (const [name, q] of Object.entries(QUERIES)) {
      const lat = { A: [], B: [] };
      // En A il n'y a pas de RLS : la requete nue renverrait toutes les organisations (non comparable) -> B seul.
      for (let i = 0; i < 300; i++) await runTx(c, "B", orgId(i), q.noFilter, paramsOf(q, orgId(i), false));
      for (let i = 0; i < ITERS; i++) {
        const org = orgId(i * 7 + 3); const t = performance.now();
        await runTx(c, "B", org, q.noFilter, paramsOf(q, org, false));
        lat.B.push(performance.now() - t);
      }
      result.latency[`${name}__sans_filtre_org_RLS_seule`] = { B: stats(lat.B) };
    }
    // Variante C : politique `tenant_select` SARGABLE (org_id = GUC, sans COALESCE) — requete nue.
    // Remplace temporairement la politique SELECT des 4 tables puis la RESTAURE (finally).
    const saved = (await admin.query(`SELECT tablename, qual FROM pg_policies WHERE schemaname='public' AND policyname='tenant_select' AND tablename = ANY($1)`, [Object.keys(ROWS)])).rows;
    try {
      for (const { tablename } of saved) {
        await admin.query(`DROP POLICY tenant_select ON ${tablename}`);
        await admin.query(`CREATE POLICY tenant_select ON ${tablename} FOR SELECT USING (org_id = current_setting('app.current_org_id', true))`);
      }
      for (const [name, q] of Object.entries(QUERIES)) {
        const lat = { C: [] };
        for (let i = 0; i < 300; i++) await runTx(c, "B", orgId(i), q.noFilter, paramsOf(q, orgId(i), false));
        for (let i = 0; i < ITERS; i++) {
          const org = orgId(i * 7 + 3); const t = performance.now();
          await runTx(c, "B", org, q.noFilter, paramsOf(q, org, false));
          lat.C.push(performance.now() - t);
        }
        result.latency[`${name}__sans_filtre_org_RLS_seule_politique_sargable`] = { C: stats(lat.C) };
      }
      for (const name of ["monitors_list", "keywords_top"]) {
        const q = QUERIES[name];
        await c.query("BEGIN"); await c.query(`SET LOCAL "app.current_org_id" = 'bench-org-007'`); await c.query("SET LOCAL ROLE app_user");
        result.plans[`${name}:RLS_seule_politique_sargable`] = (await c.query(`EXPLAIN (ANALYZE, BUFFERS) ${q.noFilter}`, paramsOf(q, "bench-org-007", false))).rows.map((r) => r["QUERY PLAN"]);
        await c.query("COMMIT");
      }
    } finally {
      for (const { tablename, qual } of saved) {
        await admin.query(`DROP POLICY IF EXISTS tenant_select ON ${tablename}`);
        await admin.query(`CREATE POLICY tenant_select ON ${tablename} FOR SELECT USING (${qual})`);
      }
    }
    // Surcout fixe du changement de role (transaction vide).
    {
      const lat = { A: [], B: [] };
      for (let k = 0; k < ITERS * 2; k++) { const mode = k % 2 ? "B" : "A"; const t = performance.now();
        await runTx(c, mode, orgId(k), "SELECT 1", []); lat[mode].push(performance.now() - t); }
      result.latency["overhead_transaction_vide(SELECT 1)"] = { A: stats(lat.A), B: stats(lat.B) };
    }

    // ── Plans EXPLAIN (ANALYZE, BUFFERS) sous B ──
    for (const name of ["monitors_list", "keywords_top", "audits_agg"]) {
      const q = QUERIES[name];
      for (const [variant, sql, filtered] of [["avec_filtre_org", q.sql, true], ["RLS_seule", q.noFilter, false]]) {
        await c.query("BEGIN"); await c.query(`SET LOCAL "app.current_org_id" = 'bench-org-007'`); await c.query("SET LOCAL ROLE app_user");
        const rows = (await c.query(`EXPLAIN (ANALYZE, BUFFERS) ${sql}`, paramsOf(q, "bench-org-007", filtered))).rows.map((r) => r["QUERY PLAN"]);
        await c.query("COMMIT");
        result.plans[`${name}:${variant}`] = rows;
      }
      // meme requete sous A pour comparaison
      await c.query("BEGIN"); await c.query(`SET LOCAL "app.current_org_id" = 'bench-org-007'`);
      result.plans[`${name}:A_garde_privilegie`] = (await c.query(`EXPLAIN (ANALYZE, BUFFERS) ${q.sql}`, paramsOf(q, "bench-org-007", true))).rows.map((r) => r["QUERY PLAN"]);
      await c.query("COMMIT");
    }
    c.release();

    // ── Debit : charge mixte, CONC connexions concurrentes ──
    const names = Object.keys(QUERIES);
    for (const mode of ["A", "B", "A", "B"]) {
      const total = ITERS * 2; let next = 0; const clients = await Promise.all(Array.from({ length: CONC }, () => pool.connect()));
      const t = performance.now();
      await Promise.all(clients.map(async (cl) => {
        for (;;) { const k = next++; if (k >= total) return; const q = QUERIES[names[k % names.length]];
          const org = orgId(k * 13 + 1); await runTx(cl, mode, org, q.sql, paramsOf(q, org, true)); }
      }));
      const secs = (performance.now() - t) / 1000; clients.forEach((x) => x.release());
      (result.throughput[mode] ??= []).push({ tx: total, secondes: Math.round(secs * 1000) / 1000, tx_par_s: Math.round(total / secs) });
    }

    // ── Concurrence : 50 clients applicatifs simultanees, 100 organisations, pool restreint ──
    // Latence = acquisition de la connexion (file d'attente du pool) + transaction. Pool de 20 = taille de production.
    result.concurrent = {};
    const PAR_CLIENTS = Number(arg("par-clients", 50)); const PAR_TX = Number(arg("par-tx", 10000));
    for (const poolMax of [20, 50]) {
      for (const mode of ["A", "B", "A", "B"]) {
        const p2 = new pg.Pool({ connectionString: URL_, max: poolMax });
        let next = 0, peakWaiting = 0; const lat = [];
        const sampler = setInterval(() => { peakWaiting = Math.max(peakWaiting, p2.waitingCount); }, 2);
        const t = performance.now();
        await Promise.all(Array.from({ length: PAR_CLIENTS }, async () => {
          for (;;) {
            const k = next++; if (k >= PAR_TX) return;
            const q = QUERIES[names[k % names.length]]; const org = orgId(k * 31 + 5);
            const t1 = performance.now(); const cl = await p2.connect();
            try { await runTx(cl, mode, org, q.sql, paramsOf(q, org, true)); } finally { cl.release(); }
            lat.push(performance.now() - t1);
          }
        }));
        const secs = (performance.now() - t) / 1000; clearInterval(sampler); await p2.end();
        (result.concurrent[`pool${poolMax}_${mode}`] ??= []).push({ clients: PAR_CLIENTS, tx: PAR_TX, tx_par_s: Math.round(PAR_TX / secs), peakWaiting, ...stats(lat) });
      }
    }
    console.log("CONCURRENT " + JSON.stringify(result.concurrent));
    console.log(JSON.stringify(result.latency, null, 1));
    console.log(JSON.stringify(result.throughput));
    for (const [k, v] of Object.entries(result.plans)) console.log(`\n--- ${k}\n${v.join("\n")}`);
    if (JSON_OUT) writeFileSync(JSON_OUT, JSON.stringify(result, null, 2));
  } finally {
    await cleanup().catch((e) => console.error("nettoyage :", e.message));
    admin.release(); await pool.end();
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
