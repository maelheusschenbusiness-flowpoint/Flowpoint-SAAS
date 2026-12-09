/**
 * safe-error.test.ts
 *
 * `safeErrMsg` / `safeErrDetail` are the only thing standing between an
 * internal exception and an HTTP body. Their behaviour hinges entirely on
 * NODE_ENV, so each test here states the environment it measures and restores
 * the original value afterwards — a leaked stub would silently change what
 * every other suite in this package observes.
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import { safeErrMsg, safeErrDetail } from "./safe-error.js";

const originalNodeEnv = process.env["NODE_ENV"];

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("safeErrMsg in production", () => {
  it("returns the generic message whatever the error is", () => {
    vi.stubEnv("NODE_ENV", "production");

    expect(safeErrMsg(new Error("detail interne a ne pas divulguer"))).toBe(
      "Internal server error",
    );
    expect(safeErrMsg("echec brut en chaine")).toBe("Internal server error");
    expect(safeErrMsg({ code: "FP-INTERNE-42" })).toBe("Internal server error");
    expect(safeErrMsg(null)).toBe("Internal server error");
    expect(safeErrMsg(undefined)).toBe("Internal server error");
  });

  it("never echoes anything the error carried", () => {
    vi.stubEnv("NODE_ENV", "production");

    const message = safeErrMsg(
      new Error("table interne absente pour l-organisation org-factice"),
    );

    expect(message).not.toContain("table interne");
    expect(message).not.toContain("org-factice");
  });
});

describe("safeErrDetail in production", () => {
  it("returns undefined whatever the error is", () => {
    vi.stubEnv("NODE_ENV", "production");

    const erreur = new Error("detail interne a ne pas divulguer");
    erreur.stack = "Error: detail interne\n    at interne (module-interne.ts:1:1)";

    expect(safeErrDetail(erreur)).toBeUndefined();
    expect(safeErrDetail("echec brut en chaine")).toBeUndefined();
    expect(safeErrDetail({ code: "FP-INTERNE-42" })).toBeUndefined();
    expect(safeErrDetail(null)).toBeUndefined();
    expect(safeErrDetail(undefined)).toBeUndefined();
  });
});

describe("safeErrMsg outside production", () => {
  it("returns the message of an Error", () => {
    vi.stubEnv("NODE_ENV", "development");

    expect(safeErrMsg(new Error("echec factice de lecture"))).toBe(
      "echec factice de lecture",
    );
  });

  it("stringifies a value that is not an Error", () => {
    vi.stubEnv("NODE_ENV", "development");

    expect(safeErrMsg("echec brut en chaine")).toBe("echec brut en chaine");
    expect(safeErrMsg(404)).toBe("404");
    expect(safeErrMsg(null)).toBe("null");
    expect(safeErrMsg(undefined)).toBe("undefined");
  });

  it("applies outside production for any environment name, not just development", () => {
    vi.stubEnv("NODE_ENV", "test");
    expect(safeErrMsg(new Error("echec factice de lecture"))).toBe(
      "echec factice de lecture",
    );

    vi.stubEnv("NODE_ENV", "staging");
    expect(safeErrMsg(new Error("echec factice de lecture"))).toBe(
      "echec factice de lecture",
    );
  });
});

describe("safeErrDetail outside production", () => {
  it("returns the detail and at most 4 stack lines for an Error", () => {
    vi.stubEnv("NODE_ENV", "development");

    const erreur = new Error("echec factice de lecture");
    erreur.stack = [
      "Error: echec factice de lecture",
      "    at niveau1 (module-factice.ts:1:1)",
      "    at niveau2 (module-factice.ts:2:1)",
      "    at niveau3 (module-factice.ts:3:1)",
      "    at niveau4 (module-factice.ts:4:1)",
      "    at niveau5 (module-factice.ts:5:1)",
    ].join("\n");

    expect(safeErrDetail(erreur)).toEqual({
      detail: "echec factice de lecture",
      stack: [
        "Error: echec factice de lecture",
        "    at niveau1 (module-factice.ts:1:1)",
        "    at niveau2 (module-factice.ts:2:1)",
        "    at niveau3 (module-factice.ts:3:1)",
      ],
    });
  });

  it("keeps a stack shorter than 4 lines as it is", () => {
    vi.stubEnv("NODE_ENV", "development");

    const erreur = new Error("echec factice de lecture");
    erreur.stack = "Error: echec factice de lecture\n    at niveau1 (module-factice.ts:1:1)";

    expect(safeErrDetail(erreur)).toEqual({
      detail: "echec factice de lecture",
      stack: [
        "Error: echec factice de lecture",
        "    at niveau1 (module-factice.ts:1:1)",
      ],
    });
  });

  it("caps a real, unmodified stack at 4 lines", () => {
    vi.stubEnv("NODE_ENV", "development");

    const detail = safeErrDetail(new Error("echec factice de lecture"));

    expect(detail?.["detail"]).toBe("echec factice de lecture");
    expect(Array.isArray(detail?.["stack"])).toBe(true);
    expect((detail?.["stack"] as string[]).length).toBeLessThanOrEqual(4);
  });

  it("omits the stack for a value that is not an Error", () => {
    vi.stubEnv("NODE_ENV", "development");

    expect(safeErrDetail("echec brut en chaine")).toEqual({
      detail: "echec brut en chaine",
    });
    expect(safeErrDetail({ code: "FP-INTERNE-42" })).toEqual({
      detail: "[object Object]",
    });
    expect(safeErrDetail(null)).toEqual({ detail: "null" });
  });

  it("omits the stack for an Error whose stack is empty", () => {
    vi.stubEnv("NODE_ENV", "development");

    const erreur = new Error("echec factice de lecture");
    erreur.stack = "";

    expect(safeErrDetail(erreur)).toEqual({ detail: "echec factice de lecture" });
  });
});

describe("NODE_ENV isolation", () => {
  it("restores the original NODE_ENV once the stub is removed", () => {
    vi.stubEnv("NODE_ENV", "production");
    expect(process.env["NODE_ENV"]).toBe("production");

    vi.unstubAllEnvs();

    expect(process.env["NODE_ENV"]).toBe(originalNodeEnv);
  });
});
