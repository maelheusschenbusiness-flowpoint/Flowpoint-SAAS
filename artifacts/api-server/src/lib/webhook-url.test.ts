import { describe, expect, it } from "vitest";
import { webhookUrlError } from "./webhook-url.js";

// Hote fictif sur un TLD reserve (.test) : la fonction ne fait aucune resolution DNS.
const HOTE = "hooks.exemple-fictif.test";

describe("webhookUrlError — entree manquante ou inexploitable", () => {
  it.each([
    ["absente", undefined],
    ["nulle", null],
    ["vide", ""],
    ["faite d'espaces", "   "],
    ["faite de blancs mixtes", "\t\n "],
    ["numerique", 443],
    ["objet", { url: `https://${HOTE}/hook` }],
    ["tableau", [`https://${HOTE}/hook`]],
    ["booleenne", true],
  ])("refuse une URL %s avec « URL requise »", (_cas, entree) => {
    expect(webhookUrlError(entree)).toBe("URL requise");
  });

  it.each([
    "pas-une-url",
    "://exemple-fictif.test/hook",
    "http://",
    "https://",
    `${HOTE}/hook`,
  ])("refuse la chaine non analysable %s avec « URL invalide »", (brut) => {
    expect(webhookUrlError(brut)).toBe("URL invalide");
  });

  it("ignore les espaces autour d'une URL par ailleurs valide", () => {
    expect(webhookUrlError(`  https://${HOTE}/hook  `)).toBeNull();
  });
});

describe("webhookUrlError — protocoles", () => {
  it("accepte https vers un hote public", () => {
    expect(webhookUrlError(`https://${HOTE}/hook`)).toBeNull();
    expect(webhookUrlError(`https://${HOTE}/hook`, { httpsOnly: true })).toBeNull();
  });

  it("accepte http vers un hote public sans l'option httpsOnly", () => {
    expect(webhookUrlError(`http://${HOTE}/hook`)).toBeNull();
  });

  it("refuse http avec httpsOnly", () => {
    expect(webhookUrlError(`http://${HOTE}/hook`, { httpsOnly: true })).toBe("HTTPS uniquement");
  });

  it.each([
    `ftp://${HOTE}/hook`,
    "file:///tmp/fichier-factice",
    "javascript:void 0",
    `ws://${HOTE}/hook`,
  ])("refuse le protocole non http(s) de %s", (brut) => {
    expect(webhookUrlError(brut)).toBe("Protocole non autorisé");
  });

  it("signale HTTPS uniquement plutot que le protocole quand httpsOnly est demande", () => {
    expect(webhookUrlError(`ftp://${HOTE}/hook`, { httpsOnly: true })).toBe("HTTPS uniquement");
  });
});

describe("webhookUrlError — identifiants dans l'URL", () => {
  it("refuse un identifiant seul", () => {
    const u = new URL(`https://${HOTE}/hook`);
    u.username = "identifiant-factice";
    expect(webhookUrlError(u.href)).toBe("Identifiants dans l'URL interdits");
  });

  it("refuse un mot de passe seul", () => {
    const u = new URL(`https://${HOTE}/hook`);
    u.password = "valeur-factice";
    expect(webhookUrlError(u.href)).toBe("Identifiants dans l'URL interdits");
  });

  it("refuse le couple identifiant + mot de passe", () => {
    const u = new URL(`https://${HOTE}/hook`);
    u.username = "identifiant-factice";
    u.password = "valeur-factice";
    expect(webhookUrlError(u.href)).toBe("Identifiants dans l'URL interdits");
    expect(webhookUrlError(u.href, { httpsOnly: true })).toBe("Identifiants dans l'URL interdits");
  });
});

describe("webhookUrlError — noms internes", () => {
  it.each([
    "localhost",
    "api.localhost",
    "base.local",
    "service.internal",
    "intranet",
    "serveur-sans-point",
  ])("refuse le nom interne %s", (hote) => {
    expect(webhookUrlError(`https://${hote}/hook`)).toBe("Adresse interdite");
    expect(webhookUrlError(`http://${hote}/hook`)).toBe("Adresse interdite");
  });
});

describe("webhookUrlError — IPv4 privees ou reservees", () => {
  it.each([
    ["ce reseau (0.0.0.0/8)", "0.1.2.3"],
    ["prive 10/8", "10.0.0.1"],
    ["loopback", "127.0.0.1"],
    ["link-local / metadonnees", "169.254.169.254"],
    ["prive 172.16/12 (borne basse)", "172.16.0.1"],
    ["prive 172.16/12 (borne haute)", "172.31.255.254"],
    ["prive 192.168/16", "192.168.1.1"],
    ["CGNAT 100.64/10 (borne basse)", "100.64.0.1"],
    ["CGNAT 100.64/10 (borne haute)", "100.127.255.254"],
    ["multicast", "224.0.0.1"],
    ["reserve au-dela du multicast", "240.0.0.1"],
    ["broadcast", "255.255.255.255"],
  ])("refuse l'IPv4 %s", (_cas, hote) => {
    expect(webhookUrlError(`https://${hote}/hook`)).toBe("Adresse privée interdite");
  });

  it.each([
    "192.0.2.10",
    "198.51.100.10",
    "203.0.113.10",
  ])("refuse l'IPv4 de documentation %s, non publique selon isPublicIp", (hote) => {
    expect(webhookUrlError(`https://${hote}/hook`)).toBe("Adresse privée interdite");
  });

  it.each(["172.32.0.1", "100.128.0.1"])("accepte l'IPv4 litterale publique %s", (hote) => {
    expect(webhookUrlError(`https://${hote}/hook`)).toBeNull();
  });
});

describe("webhookUrlError — IPv6", () => {
  it.each([
    ["loopback", "[::1]"],
    ["adresse non specifiee", "[::]"],
    ["unique-local fc00::/7 (fc)", "[fc00::1]"],
    ["unique-local fc00::/7 (fd)", "[fd12:3456::1]"],
    ["link-local fe80::/10", "[fe80::1]"],
    ["IPv4 mappee privee", "[::ffff:127.0.0.1]"],
    ["IPv4 mappee privee (forme hexa)", "[::ffff:a00:1]"],
  ])("refuse l'IPv6 %s", (_cas, hote) => {
    expect(webhookUrlError(`https://${hote}/hook`)).toBe("Adresse privée interdite");
  });
});

describe("webhookUrlError — formes numeriques alternatives du bouclage", () => {
  it.each([
    ["decimale", "2130706433"],
    ["hexadecimale", "0x7f000001"],
    ["abregee", "127.1"],
  ])("refuse la forme %s de 127.0.0.1", (_cas, hote) => {
    expect(webhookUrlError(`https://${hote}/hook`)).toBe("Adresse privée interdite");
  });
});

describe("webhookUrlError — ports", () => {
  it.each([443, 8443])("accepte le port %i en https", (port) => {
    expect(webhookUrlError(`https://${HOTE}:${port}/hook`)).toBeNull();
  });

  it.each([80, 8080])("accepte le port %i en http", (port) => {
    expect(webhookUrlError(`http://${HOTE}:${port}/hook`)).toBeNull();
  });

  it.each([22, 3000, 6379, 8080, 9200])("refuse le port %i en https", (port) => {
    expect(webhookUrlError(`https://${HOTE}:${port}/hook`)).toBe("Port non autorisé");
  });

  it.each([22, 3000, 8443])("refuse le port %i en http", (port) => {
    expect(webhookUrlError(`http://${HOTE}:${port}/hook`)).toBe("Port non autorisé");
  });
});
