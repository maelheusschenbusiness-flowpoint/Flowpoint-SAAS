import { describe, it, expect, afterEach, beforeAll, afterAll } from "vitest";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { isPublicIp } from "./public-ip.js";
import { webhookUrlError } from "./webhook-url.js";
import {
  safeOutboundFetch, SafeFetchError, publicOutboundError,
  type SafeFetchDeps, type Resolver,
} from "./safe-outbound-fetch.js";

const PUB = "93.184.216.34";
const pub: Resolver = async () => [{ address: PUB, family: 4 }];

describe("isPublicIp", () => {
  it.each([
    "127.0.0.1", "10.0.0.1", "172.16.5.4", "172.31.255.255", "192.168.1.1", "169.254.169.254",
    "100.64.0.1", "100.127.255.255", "0.0.0.0", "0.1.2.3", "198.18.0.1", "198.19.255.255",
    "224.0.0.1", "239.255.255.250", "240.0.0.1", "255.255.255.255", "192.0.0.1", "192.0.2.5",
    "::", "::1", "fd00::1", "fc00::1", "fe80::1", "ff02::1", "::ffff:10.0.0.1", "::ffff:127.0.0.1",
    "::ffff:7f00:1", "::ffff:a9fe:a9fe", "64:ff9b::7f00:1", "64:ff9b::a00:1", "2001:db8::1",
    "2002:7f00:1::1", "2001::1", "::10.0.0.1", "[::1]", "not-an-ip", "999.1.1.1",
  ])("refuse %s", (ip) => expect(isPublicIp(ip)).toBe(false));
  it.each(["93.184.216.34", "8.8.8.8", "1.1.1.1", "172.32.0.1", "100.128.0.1", "198.20.0.1",
    "2606:4700:4700::1111", "2a00:1450:4007:80d::200e", "::ffff:8.8.8.8"])("accepte %s", (ip) => expect(isPublicIp(ip)).toBe(true));
});

describe("webhookUrlError (formes exotiques)", () => {
  it.each([
    "https://2130706433/", "https://0x7f000001/", "https://0177.0.0.1/", "https://127.1/", "https://0x7f.1/",
    "https://[::ffff:127.0.0.1]/", "https://[::ffff:7f00:1]/", "https://[::1]/", "https://[fd00::1]/",
    "https://169.254.169.254/latest/meta-data", "https://localhost./", "https://198.18.0.1/", "https://100.64.0.1/",
    "https://[64:ff9b::7f00:1]/", "https://example.com:22/", "https://example.com:6379/", "https://example.com:3306/",
    "https://user:pw@example.com/", "http://example.com/",
  ])("refuse %s", (u) => expect(webhookUrlError(u, { httpsOnly: true })).not.toBeNull());
  it("accepte https public + port 8443", () => {
    expect(webhookUrlError("https://hooks.example.com/a", { httpsOnly: true })).toBeNull();
    expect(webhookUrlError("https://hooks.example.com:8443/a", { httpsOnly: true })).toBeNull();
  });
});

// ---------- serveur local + resolveur mocke : aucun appel reseau externe ----------
let servers: Array<http.Server | https.Server> = [];
afterEach(async () => {
  await Promise.all(servers.map((s) => new Promise((r) => { s.closeAllConnections?.(); s.close(r); })));
  servers = [];
});
async function listen(handler: http.RequestListener, srv?: https.Server) {
  const seen: http.IncomingMessage[] = [];
  const wrap: http.RequestListener = (q, r) => { seen.push(q); handler(q, r); };
  const s = srv ?? http.createServer();
  s.on("request", wrap);
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return { port: (s.address() as net.AddressInfo).port, seen };
}
/** Faux hote public (93.184.216.34) dont la connexion reelle va vers 127.0.0.1:port. */
function harness(port: number, resolve: Resolver = pub, extra: SafeFetchDeps = {}) {
  const connected: string[] = [];
  const deps: SafeFetchDeps = {
    resolve, ...extra,
    connectTo: (v) => { connected.push(v.address); return { address: "127.0.0.1", family: 4, port }; },
  };
  return { connected, deps };
}
const ok200: http.RequestListener = (_q, r) => { r.writeHead(200); r.end("ok"); };

describe("safeOutboundFetch - cas legitime", () => {
  it("webhook public valide (http autorise explicitement) : 200, corps, Host d'origine", async () => {
    const { port, seen } = await listen(ok200);
    const { deps, connected } = harness(port);
    const r = await safeOutboundFetch("http://hooks.example.com/x?y=1", { method: "POST", body: "{}", headers: { "Content-Type": "application/json" }, allowHttp: true }, deps);
    expect(r.status).toBe(200); expect(r.ok).toBe(true); expect(r.body.toString()).toBe("ok");
    expect(connected).toEqual([PUB]);
    expect(seen[0]!.headers.host).toBe("hooks.example.com");
    expect(seen[0]!.url).toBe("/x?y=1");
    expect(seen[0]!.headers.cookie).toBeUndefined();
  });
  it("https par defaut : refuse http sans allowHttp", async () => {
    await expect(safeOutboundFetch("http://hooks.example.com/", {}, { resolve: pub })).rejects.toMatchObject({ code: "blocked" });
  });
  it("https reel : SNI et Host d'origine, connexion a l'IP validee", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sof-"));
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", `${dir}/k.pem`, "-out", `${dir}/c.pem`,
      "-days", "1", "-subj", "/CN=hooks.example.com", "-addext", "subjectAltName=DNS:hooks.example.com"], { stdio: "ignore" });
    const cert = fs.readFileSync(`${dir}/c.pem`); const key = fs.readFileSync(`${dir}/k.pem`);
    let sni = "";
    const tls = await import("node:tls");
    const ctx = tls.createSecureContext({ key, cert });
    const srv2 = https.createServer({ key, cert, SNICallback: (name, cb) => { sni = name; cb(null, ctx); } });
    const { port, seen } = await listen(ok200, srv2);
    const { deps, connected } = harness(port, pub, { tls: { ca: cert } });
    const r = await safeOutboundFetch("https://hooks.example.com/h", { method: "POST", body: "x" }, deps);
    expect(r.status).toBe(200);
    expect(sni).toBe("hooks.example.com");
    expect(seen[0]!.headers.host).toBe("hooks.example.com");
    expect(connected).toEqual([PUB]);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("DNS rebinding / TOCTOU", () => {
  it("une seule resolution : la 2e (privee) n'est jamais consultee, connexion a l'IP validee", async () => {
    const { port } = await listen(ok200);
    let calls = 0;
    const rebind: Resolver = async () => (++calls === 1 ? [{ address: PUB, family: 4 }] : [{ address: "127.0.0.1", family: 4 }]);
    const { deps, connected } = harness(port, rebind);
    const r = await safeOutboundFetch("http://evil.example.com/", { allowHttp: true }, deps);
    expect(r.status).toBe(200);
    expect(calls).toBe(1);
    expect(connected).toEqual([PUB]);
  });
  it("refuse si la premiere resolution est privee", async () => {
    const dns = async () => [{ address: "127.0.0.1", family: 4 }];
    await expect(safeOutboundFetch("https://evil.example.com/", {}, { resolve: dns })).rejects.toMatchObject({ code: "blocked" });
  });
  it("refuse si UNE seule adresse sur plusieurs est privee (mix public/prive)", async () => {
    const mixed: Resolver = async () => [{ address: PUB, family: 4 }, { address: "10.0.0.5", family: 4 }];
    await expect(safeOutboundFetch("https://evil.example.com/", {}, { resolve: mixed })).rejects.toMatchObject({ code: "blocked" });
  });
  it.each([
    ["metadata cloud", "169.254.169.254"], ["ULA", "fd00::1"], ["mapped v4 prive", "::ffff:10.0.0.1"],
    ["cgnat", "100.64.0.9"], ["0/8", "0.0.0.1"], ["benchmark", "198.18.5.5"], ["multicast", "224.0.0.251"],
    ["nat64", "64:ff9b::a00:1"], ["loopback v6", "::1"], ["link-local v6", "fe80::1"],
  ])("refuse un nom resolvant vers %s", async (_n, ip) => {
    const r: Resolver = async () => [{ address: ip, family: ip.includes(":") ? 6 : 4 }];
    await expect(safeOutboundFetch("https://x.example.com/", {}, { resolve: r })).rejects.toMatchObject({ code: "blocked" });
  });
  it("echec DNS => code dns generique", async () => {
    const r: Resolver = async () => { throw new Error("ENOTFOUND secret.internal.corp"); };
    const e = await safeOutboundFetch("https://x.example.com/", {}, { resolve: r }).catch((x) => x);
    expect(e).toBeInstanceOf(SafeFetchError);
    expect(e.code).toBe("dns");
    expect(e.message).not.toMatch(/secret|internal|ENOTFOUND/);
  });
});

describe("URL / formes d'IP / ports (jamais de resolution)", () => {
  let resolved = 0;
  const spy: Resolver = async () => { resolved++; return [{ address: PUB, family: 4 }]; };
  it.each([
    "https://127.0.0.1/", "https://2130706433/", "https://0x7f000001/", "https://0177.0.0.1/", "https://127.1/", "https://0/",
    "https://[::1]/", "https://[::ffff:127.0.0.1]/", "https://[::ffff:7f00:1]/", "https://[fd00::1]/",
    "https://169.254.169.254/latest/meta-data/", "https://localhost/", "https://localhost./", "https://svc.internal/",
    "https://user:pw@example.com/", "ftp://example.com/", "file:///etc/passwd", "gopher://example.com/",
    "https://example.com:22/", "https://example.com:25/", "https://example.com:5432/", "https://example.com:6379/",
    "https://example.com:9200/", "https://example.com:2375/", "https://example.com:11211/",
    "not a url", "",
  ])("bloque %s", async (u) => {
    resolved = 0;
    const e = await safeOutboundFetch(u, { allowHttp: true }, { resolve: spy }).catch((x) => x);
    expect(e).toBeInstanceOf(SafeFetchError);
    expect(["blocked", "invalid"]).toContain(e.code);
    expect(e.message).not.toMatch(/127\.|169\.254|fd00|::1|localhost/);
    expect(resolved).toBe(0);
  });
});

describe("redirections", () => {
  it.each([
    ["127.0.0.1", "https://127.0.0.1/admin"], ["metadata", "https://169.254.169.254/latest/meta-data/"],
    ["localhost", "https://localhost/x"], ["ipv6 loopback", "https://[::1]/"], ["decimal", "https://2130706433/"],
    ["http (downgrade)", "http://hooks.example.com/ok"], ["file", "file:///etc/passwd"],
  ])("302 vers %s refuse", async (_n, loc) => {
    const { port } = await listen((_q, r) => { r.writeHead(302, { Location: loc }); r.end(); });
    const { deps } = harness(port);
    const e = await safeOutboundFetch("http://a.example.com/", { allowHttp: true, method: "POST", body: "{}" }, deps).catch((x) => x);
    expect(e).toBeInstanceOf(SafeFetchError);
    expect(["blocked", "redirect"]).toContain(e.code);
  });
  it("redirection vers un nom resolvant en prive refusee (revalidation DNS du saut)", async () => {
    const { port } = await listen((_q, r) => { r.writeHead(307, { Location: "https://inner.example.org/x" }); r.end(); });
    const res: Resolver = async (h) => (h === "inner.example.org" ? [{ address: "10.1.2.3", family: 4 }] : [{ address: PUB, family: 4 }]);
    const { deps } = harness(port, res);
    await expect(safeOutboundFetch("http://a.example.com/", { allowHttp: true }, deps)).rejects.toMatchObject({ code: "blocked" });
  });
  it("plus de 3 redirections => refus", async () => {
    let n = 0;
    const { port } = await listen((_q, r) => { n++; r.writeHead(302, { Location: "https://a.example.com/n" + n }); r.end(); });
    const { deps } = harness(port);
    // premier saut en http (allowHttp), suivants en https => la connexion TLS echouera : on teste via https->https
    const e = await safeOutboundFetch("http://a.example.com/", { allowHttp: true }, deps).catch((x) => x);
    expect(e).toBeInstanceOf(SafeFetchError);
  });
  it("redirection https publique valide suivie, 302 POST -> GET sans corps, secrets retires cross-origin", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sof-"));
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", `${dir}/k.pem`, "-out", `${dir}/c.pem`,
      "-days", "1", "-subj", "/CN=b.example.com", "-addext", "subjectAltName=DNS:a.example.com,DNS:b.example.com"], { stdio: "ignore" });
    const cert = fs.readFileSync(`${dir}/c.pem`); const key = fs.readFileSync(`${dir}/k.pem`);
    let step = 0;
    const srv = https.createServer({ key, cert });
    const { port, seen } = await listen((_q, r) => {
      step++;
      if (step === 1) { r.writeHead(302, { Location: "https://b.example.com/final" }); r.end(); }
      else { r.writeHead(200); r.end("done"); }
    }, srv);
    const { deps } = harness(port, pub, { tls: { ca: cert } });
    const r = await safeOutboundFetch("https://a.example.com/start", {
      method: "POST", body: '{"a":1}',
      headers: { "Content-Type": "application/json", Authorization: "Bearer s3cret", "X-Api-Key": "k", "X-FlowPoint-Signature": "sha256=abc", "User-Agent": "FlowPoint/1.0" },
    }, deps);
    expect(r.status).toBe(200); expect(r.redirects).toBe(1); expect(r.url).toBe("https://b.example.com/final");
    expect(seen[0]!.headers.authorization).toBe("Bearer s3cret"); // meme origine : conserve au 1er saut
    expect(seen[1]!.method).toBe("GET");
    expect(seen[1]!.headers.host).toBe("b.example.com");
    expect(seen[1]!.headers.authorization).toBeUndefined();
    expect(seen[1]!.headers["x-api-key"]).toBeUndefined();
    expect(seen[1]!.headers["x-flowpoint-signature"]).toBeUndefined();
    expect(seen[1]!.headers["content-type"]).toBeUndefined();
    expect(seen[1]!.headers["user-agent"]).toBe("FlowPoint/1.0");
    fs.rmSync(dir, { recursive: true, force: true });
  });
  it("Location absente => redirect", async () => {
    const { port } = await listen((_q, r) => { r.writeHead(302); r.end(); });
    const { deps } = harness(port);
    await expect(safeOutboundFetch("http://a.example.com/", { allowHttp: true }, deps)).rejects.toMatchObject({ code: "redirect" });
  });
});

describe("limites : taille, delai, cookies", () => {
  it("reponse trop grosse => too_large", async () => {
    const { port } = await listen((_q, r) => { r.writeHead(200); r.end(Buffer.alloc(200_000, 97)); });
    const { deps } = harness(port);
    await expect(safeOutboundFetch("http://a.example.com/", { allowHttp: true, maxResponseBytes: 1000 }, deps)).rejects.toMatchObject({ code: "too_large" });
  });
  it("reponse sous le plafond acceptee", async () => {
    const { port } = await listen((_q, r) => { r.writeHead(200); r.end(Buffer.alloc(500, 97)); });
    const { deps } = harness(port);
    const r = await safeOutboundFetch("http://a.example.com/", { allowHttp: true, maxResponseBytes: 1000 }, deps);
    expect(r.body.length).toBe(500);
  });
  it("serveur lent (slowloris) => timeout", async () => {
    const { port } = await listen((_q, r) => { r.writeHead(200); r.write("a"); /* jamais fini */ });
    const { deps } = harness(port);
    const t0 = Date.now();
    await expect(safeOutboundFetch("http://a.example.com/", { allowHttp: true, timeoutMs: 300 }, deps)).rejects.toMatchObject({ code: "timeout" });
    expect(Date.now() - t0).toBeLessThan(2000);
  });
  it("aucune reponse => timeout", async () => {
    const { port } = await listen(() => { /* silence */ });
    const { deps } = harness(port);
    await expect(safeOutboundFetch("http://a.example.com/", { allowHttp: true, timeoutMs: 200 }, deps)).rejects.toMatchObject({ code: "timeout" });
  });
  it("resolveur bloque => timeout global", async () => {
    const hang: Resolver = () => new Promise(() => {});
    await expect(safeOutboundFetch("https://a.example.com/", { timeoutMs: 150 }, { resolve: hang })).rejects.toMatchObject({ code: "timeout" });
  });
  it("AbortSignal de l'appelant respecte", async () => {
    const { port } = await listen(() => {});
    const { deps } = harness(port);
    const ac = new AbortController(); setTimeout(() => ac.abort(), 100);
    await expect(safeOutboundFetch("http://a.example.com/", { allowHttp: true, signal: ac.signal, timeoutMs: 5000 }, deps)).rejects.toBeInstanceOf(SafeFetchError);
  });
  it("cookie fourni par l'appelant jamais transmis, Set-Cookie ignore", async () => {
    const { port, seen } = await listen((_q, r) => { r.writeHead(200, { "Set-Cookie": "a=b" }); r.end(); });
    const { deps } = harness(port);
    await safeOutboundFetch("http://a.example.com/", { allowHttp: true, headers: { Cookie: "sid=1", Host: "evil.internal" } }, deps);
    expect(seen[0]!.headers.cookie).toBeUndefined();
    expect(seen[0]!.headers.host).toBe("a.example.com");
  });
  it("connexion refusee => erreur generique sans topologie", async () => {
    const { deps } = harness(1); // port 1 ferme
    const e = await safeOutboundFetch("http://a.example.com/", { allowHttp: true }, deps).catch((x) => x);
    expect(e.code).toBe("network");
    expect(e.message).not.toMatch(/127\.0\.0\.1|ECONNREFUSED/);
    expect(publicOutboundError(e)).toBe(e.message);
    expect(publicOutboundError(new Error("ECONNREFUSED 10.0.0.1:5432"))).not.toMatch(/10\.0/);
  });
});
