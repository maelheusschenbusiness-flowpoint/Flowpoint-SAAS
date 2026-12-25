/**
 * Revue ChatGPT #641 : « un identifiant d'abonnement seul ne prouve pas un statut actif ».
 *
 * Transitions conservatrices de normalizeSubscriptionStatus :
 *  - essai expire + identifiant d'abonnement : `active` UNIQUEMENT sur preuve (evenement d'abonnement authentifie
 *    posterieur a la fin d'essai, ou periode payee future) ; sinon `trialing` dans la tolerance de retard de webhook,
 *    puis `incomplete` (a reconcilier) — jamais `active`, jamais un blocage brutal pendant la tolerance ;
 *  - `pending_billing` + identifiant : meme regle.
 */
import { describe, it, expect } from "vitest";
import {
  normalizeSubscriptionStatus, DEFAULT_RECONCILE_TOLERANCE_MS, resolveAccessMode, type SubscriptionStateInput,
} from "./subscription-state.js";
import { getReconcileToleranceMs } from "./access-config.js";

const NOW = new Date("2026-12-25T12:00:00.000Z");
const h = (n: number) => new Date(NOW.getTime() + n * 3_600_000).toISOString();
const base: SubscriptionStateInput = {
  rawStatus: "trialing", stripeSubscriptionId: "sub_1", stripeCustomerId: "cus_1",
  trialEndsAt: h(-100), trialConsumedAt: h(-24 * 14 - 100), now: NOW,
};
const norm = (o: Partial<SubscriptionStateInput>) => normalizeSubscriptionStatus({ ...base, ...o });

describe("essai expire avec identifiant d'abonnement (trialing)", () => {
  it("identifiant « perime » sans aucune preuve, au-dela de la tolerance : incomplete (a reconcilier), jamais active", () => {
    expect(norm({})).toBe("incomplete");
    expect(norm({ trialEndsAt: h(-24 * 30) })).toBe("incomplete");
  });
  it("webhook retarde : dans la tolerance apres la fin d'essai, l'etat reste borne `trialing` (pas de blocage brutal)", () => {
    expect(norm({ trialEndsAt: h(-1) })).toBe("trialing");
    expect(norm({ trialEndsAt: h(-71) })).toBe("trialing");
    expect(norm({ trialEndsAt: h(-73) })).toBe("incomplete");
  });
  it("la tolerance est configurable (SUBSCRIPTION_RECONCILE_TOLERANCE_HOURS), defaut 72 h, valeurs invalides ignorees", () => {
    expect(DEFAULT_RECONCILE_TOLERANCE_MS).toBe(72 * 3_600_000);
    expect(getReconcileToleranceMs({})).toBe(72 * 3_600_000);
    expect(getReconcileToleranceMs({ SUBSCRIPTION_RECONCILE_TOLERANCE_HOURS: "24" })).toBe(24 * 3_600_000);
    expect(getReconcileToleranceMs({ SUBSCRIPTION_RECONCILE_TOLERANCE_HOURS: "0" })).toBe(0);
    for (const bad of ["-1", "abc", "9999", "1.5"]) expect(getReconcileToleranceMs({ SUBSCRIPTION_RECONCILE_TOLERANCE_HOURS: bad })).toBe(72 * 3_600_000);
    expect(norm({ trialEndsAt: h(-2), reconcileToleranceMs: 3_600_000 })).toBe("incomplete");
  });
  it("renouvellement reussi : evenement authentifie posterieur a la fin d'essai => active", () => {
    expect(norm({ lastSubscriptionEventAt: h(-90) })).toBe("active");
  });
  it("renouvellement reussi : periode payee future persistee depuis Stripe => active", () => {
    expect(norm({ currentPeriodEnd: h(24 * 20) })).toBe("active");
  });
  it("rejeu : un evenement ANTERIEUR a la fin d'essai (creation de l'abonnement, relivraison) ne prouve pas le paiement", () => {
    expect(norm({ lastSubscriptionEventAt: h(-24 * 14 - 100) })).toBe("incomplete");
    expect(norm({ lastSubscriptionEventAt: h(-101) })).toBe("incomplete");
  });
  it("une fin de periode passee (ou anterieure a la fin d'essai) ne prouve rien", () => {
    expect(norm({ currentPeriodEnd: h(-100) })).toBe("incomplete");
    expect(norm({ currentPeriodEnd: h(-5) })).toBe("incomplete");
  });
  it("essai encore en cours : trialing (acces borne par la date de fin)", () => {
    expect(norm({ trialEndsAt: h(24 * 3) })).toBe("trialing");
  });
  it("dates illisibles : jamais active", () => {
    expect(norm({ lastSubscriptionEventAt: "pas une date", currentPeriodEnd: "x" })).toBe("incomplete");
  });
  it("sans identifiant d'abonnement : comportement inchange (essai reel expire => incomplete)", () => {
    expect(norm({ stripeSubscriptionId: null })).toBe("incomplete");
    expect(norm({ stripeSubscriptionId: null, trialConsumedAt: null })).toBe("pending_billing");
  });
});

describe("pending_billing avec identifiant d'abonnement", () => {
  const pb = (o: Partial<SubscriptionStateInput>) => norm({ rawStatus: "pending_billing", ...o });
  it("l'identifiant seul ne promeut JAMAIS en active", () => {
    expect(pb({ trialEndsAt: null })).toBe("incomplete");
    expect(pb({ trialEndsAt: h(-24 * 20) })).toBe("incomplete");
  });
  it("essai en cours : trialing ; essai juste termine : tolerance puis incomplete", () => {
    expect(pb({ trialEndsAt: h(48) })).toBe("trialing");
    expect(pb({ trialEndsAt: h(-2) })).toBe("trialing");
    expect(pb({ trialEndsAt: h(-90) })).toBe("incomplete");
  });
  it("preuve (evenement authentifie ou periode future) : active", () => {
    expect(pb({ trialEndsAt: null, lastSubscriptionEventAt: h(-10) })).toBe("active");
    expect(pb({ trialEndsAt: null, currentPeriodEnd: h(100) })).toBe("active");
  });
  it("sans identifiant : reste pending_billing", () => {
    expect(pb({ stripeSubscriptionId: null })).toBe("pending_billing");
  });
});

describe("paiement refuse et etats Stripe authentifies (inchanges)", () => {
  it("past_due avec abonnement reste past_due (jamais promu en active) ; la grace puis la lecture seule viennent de resolveAccessMode", () => {
    const status = norm({ rawStatus: "past_due" });
    expect(status).toBe("past_due");
    const cfg = { pastDueGraceDays: 3, legacyPastDueAnchor: NOW };
    expect(resolveAccessMode({ status, pastDueSince: h(-24) }, NOW, cfg).mode).toBe("full");
    expect(resolveAccessMode({ status, pastDueSince: h(-24 * 5) }, NOW, cfg).mode).toBe("read_only");
  });
  it("active / unpaid / paused avec abonnement : conserves tels quels ; active sans abonnement : jamais active", () => {
    expect(norm({ rawStatus: "active" })).toBe("active");
    expect(norm({ rawStatus: "unpaid" })).toBe("unpaid");
    expect(norm({ rawStatus: "paused" })).toBe("paused");
    expect(norm({ rawStatus: "active", stripeSubscriptionId: null, trialEndsAt: null })).toBe("incomplete");
  });
  it("canceled reste canceled", () => {
    expect(norm({ rawStatus: "canceled" })).toBe("canceled");
  });
});
