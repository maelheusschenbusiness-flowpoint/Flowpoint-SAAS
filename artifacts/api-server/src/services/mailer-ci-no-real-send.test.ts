/**
 * Garde CI : aucun e-mail réel ne peut partir quand NODE_ENV=test, même si des variables Resend/SMTP
 * de production sont injectées. Le transport de test est exclusif : capture disque ou faux serveur local.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const resendSend = vi.fn(async () => ({ data: { id: "x" }, error: null }));
const sendMail = vi.fn(async () => ({ messageId: "x" }));
const createTransport = vi.fn(() => ({ sendMail }));
vi.mock("resend", () => ({ Resend: class { emails = { send: resendSend }; } }));
vi.mock("nodemailer", () => ({ default: { createTransport }, createTransport }));
vi.mock("../lib/logger.js", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("@workspace/db", () => ({ pool: { query: vi.fn(async () => ({ rows: [] })), connect: vi.fn() } }));

const KEYS = ["RESEND_API_KEY", "RESEND_BASE_URL", "SMTP_HOST", "SMTP_PASS", "TEST_MAIL_DIR", "ENABLE_TEST_MAILER",
  "RENDER", "FLY_APP_NAME", "REPLIT_DEPLOYMENT", "FLOWPOINT_MAIL_TRANSPORT"];
const saved = new Map<string, string | undefined>();
const welcome = async () => (await import("./mailer.js")).mailer.sendWelcome({ to: "ci@example.test", name: "CI", language: "fr", lookupByEmail: false });

describe("e-mails en CI : aucun envoi réel", () => {
  beforeEach(() => {
    for (const k of KEYS) { saved.set(k, process.env[k]); delete process.env[k]; }
    vi.stubEnv("NODE_ENV", "test");
    resendSend.mockClear(); sendMail.mockClear(); createTransport.mockClear();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const k of KEYS) { if (saved.get(k) === undefined) delete process.env[k]; else process.env[k] = saved.get(k); }
  });

  it("clés Resend + SMTP de production injectées : refus, ni SDK Resend ni SMTP ni réseau", async () => {
    process.env["RESEND_API_KEY"] = "re_live_injectee_par_la_ci";
    process.env["SMTP_HOST"] = "smtp.fournisseur-reel.example"; process.env["SMTP_PASS"] = "secret";
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const r = await welcome();
    expect(r).toEqual({ ok: false, error: "TEST_MAIL_REAL_SEND_BLOCKED" });
    expect(resendSend).not.toHaveBeenCalled();
    expect(sendMail).not.toHaveBeenCalled();
    expect(createTransport).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it("RESEND_BASE_URL non local (ex. api.resend.com) : refus", async () => {
    process.env["RESEND_API_KEY"] = "re_live"; process.env["RESEND_BASE_URL"] = "https://api.resend.com";
    expect((await welcome()).ok).toBe(false);
    expect(resendSend).not.toHaveBeenCalled();
  });

  it("transport de test local explicite (boucle locale) : autorisé", async () => {
    process.env["RESEND_API_KEY"] = "re_test"; process.env["RESEND_BASE_URL"] = "http://127.0.0.1:4010";
    expect((await welcome()).ok).toBe(true);
    expect(resendSend).toHaveBeenCalledTimes(1);
  });

  it("FLOWPOINT_MAIL_TRANSPORT=test impose le même transport exclusif hors NODE_ENV=test", async () => {
    vi.stubEnv("NODE_ENV", "development");
    process.env["FLOWPOINT_MAIL_TRANSPORT"] = "test";
    process.env["SMTP_HOST"] = "smtp.fournisseur-reel.example"; process.env["SMTP_PASS"] = "secret";
    expect((await welcome()).error).toBe("TEST_MAIL_REAL_SEND_BLOCKED");
    expect(sendMail).not.toHaveBeenCalled();
  });

  it("environnement TEST hébergé (RENDER) : comportement inchangé", async () => {
    process.env["RENDER"] = "true"; process.env["RESEND_API_KEY"] = "re_test_hebergee";
    expect((await welcome()).ok).toBe(true);
    expect(resendSend).toHaveBeenCalledTimes(1);
  });
});
