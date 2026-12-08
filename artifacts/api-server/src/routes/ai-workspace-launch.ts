import { Router, type Request, type Response } from "express";

/**
 * AI Workspace Launch (aiWorkspaceLaunch) : RETIRE DEFINITIVEMENT de l'offre (arbitrage du
 * proprietaire, 24/11/2026). Les routes historiques repondent 410 ADDON_REMOVED, comme
 * prioritySupport : aucune generation IA, aucun credit consomme, aucune ecriture.
 *
 * Les tables historiques (onboarding_sessions, ai_workspace_profiles, ai_generated_missions,
 * ai_setup_logs) sont CONSERVEES (migrations, suppression de compte, RLS) : seule l'ecriture
 * et la lecture par cette route sont retirees.
 */
const router = Router();

function removed(_req: Request, res: Response): void {
  res.status(410).json({
    ok: false,
    error: "Cet add-on n'est plus disponible.",
    code: "ADDON_REMOVED",
  });
}

router.all("/ai-workspace-launch", removed);
router.all("/ai-workspace-launch/:sessionId", removed);

export default router;
