import { Router, type Request, type Response } from "express";
import { createRateLimit } from "../middlewares/rateLimiter.js";
import { createStripeClient, getStripeKey } from "../services/stripe-factory.js";
import { AddonReconciliationError } from "../services/standalone-addon-reconciliation.js";
import { recoveryEnabled, inspectRadarRecovery, startRadarRecovery, completeRadarRecovery, RECOVERY_BASE } from "../services/test-addon-recovery.js";

const router = Router();
const limit = createRateLimit("billingCheckoutPerMinute");

function handle(operation: "inspect" | "setup" | "complete") {
  return async (req: Request, res: Response): Promise<void> => {
    res.setHeader("Cache-Control", "no-store");
    const stripeKey = getStripeKey();
    if (!recoveryEnabled(process.env, stripeKey)) { res.status(404).json({error:"recovery_unavailable"}); return; }
    // Real owner session only: ordinary API/service keys cannot authorize a card.
    const orgId = req.orgContext?.orgId;
    if (!orgId || orgId === "default" || req.orgContext?.role !== "owner" ||
        !req.userId || req.userId === "service" || req.userId.startsWith("apikey:")) {
      res.status(403).json({error:"owner_session_required"}); return;
    }
    // Explicit same-origin and user gesture for mutations, even for bearer auth.
    if (operation !== "inspect" && (req.get("origin") !== RECOVERY_BASE || req.body?.confirm !== true)) {
      res.status(403).json({error:"recovery_consent_required"}); return;
    }
    try {
      const args = { orgId, stripeKey, stripe: await createStripeClient(stripeKey) };
      const result = operation === "inspect" ? await inspectRadarRecovery(args) :
        operation === "setup" ? await startRadarRecovery(args) :
        await completeRadarRecovery(args, typeof req.body?.sessionId === "string" ? req.body.sessionId : undefined);
      res.json(result);
    } catch (error) {
      // Provider exceptions can contain card/billing details, headers and IDs.
      // Return only our bounded machine codes, never a provider message or stack.
      if (error instanceof AddonReconciliationError) res.status(error.status).json({ error: error.code });
      else res.status(503).json({ error: "recovery_provider_or_database_unavailable" });
    }
  };
}

router.get("/billing/test-addon-recovery", limit, handle("inspect"));
router.post("/billing/test-addon-recovery/setup", limit, handle("setup"));
router.post("/billing/test-addon-recovery/complete", limit, handle("complete"));
export default router;
