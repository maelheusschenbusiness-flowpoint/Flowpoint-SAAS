import { z } from "zod";

const DEFAULT_CONTACT_RECIPIENT = "support@flowpoint.pro";

export function getContactRecipient(
  value = process.env.CONTACT_TO_EMAIL,
): string {
  const recipient = value?.trim() || DEFAULT_CONTACT_RECIPIENT;
  const result = z.string().email().safeParse(recipient);
  if (!result.success) {
    throw new Error("CONTACT_TO_EMAIL must be a valid email address.");
  }
  return result.data;
}

/**
 * Adresse d'expedition du formulaire de contact. RESEND_FROM_EMAIL peut etre une
 * adresse seule (`noreply@flowpoint.pro`) ou deja de la forme `Nom <adresse>` :
 * on n'en extrait que l'adresse, puis on ajoute UNE seule fois le libelle. Avant,
 * une valeur `Nom <adresse>` produisait `Flowpoint Contact <Nom <adresse>>`, rejete
 * par Resend (422).
 */
export function getContactSender(
  value: string | null | undefined,
  label = "Flowpoint Contact",
): string {
  const raw = (value ?? "").trim() || "support@flowpoint.pro";
  const bracketed = raw.match(/<([^<>]+)>\s*$/);
  const address = (bracketed ? bracketed[1]! : raw).trim();
  const result = z.string().email().safeParse(address);
  if (!result.success) {
    throw new Error("RESEND_FROM_EMAIL must be an email address or 'Name <email>'.");
  }
  return `${label} <${result.data}>`;
}
