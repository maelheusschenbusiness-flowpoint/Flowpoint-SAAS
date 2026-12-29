import type { Request, Response, NextFunction } from "express";
import { keysEqual } from "../lib/auth-token.js";

/** Only the platform administrator can inspect platform-wide diagnostics.
 * Organisation-level owner/admin rights are not platform privileges.
 * The caller must also pass the existing router authentication.
 */
export function requirePlatformDiagnostics(req: Request, res: Response, next: NextFunction): void {
  const key = process.env["ADMIN_KEY"];
  if (!key || key.length < 32) {
    res.status(503).json({ ok: false, error: "Platform diagnostics unavailable" });
    return;
  }
  if (!keysEqual(req.headers["x-admin-key"], key)) {
    res.status(403).json({ ok: false, error: "Forbidden" });
    return;
  }
  next();
}
