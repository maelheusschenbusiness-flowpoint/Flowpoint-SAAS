/**
 * Chiffrement au repos des jetons d'accès GitHub (AES-256-GCM).
 *
 * Réutilise les primitives de `services/crm/token-crypto.ts` (même format
 * `v1:iv:tag:corps`, IV aléatoire de 12 octets, tag d'authentification GCM)
 * mais avec une clé DÉDIÉE : `GITHUB_TOKEN_ENCRYPTION_KEY` (32 octets en hex,
 * ex. `openssl rand -hex 32`). Une clé distincte limite l'impact d'une fuite et
 * permet une rotation indépendante de celle des jetons CRM.
 *
 * Échec fermé : sans clé valide, aucun jeton n'est écrit (jamais en clair).
 */
import { decryptCrmToken, encryptCrmToken } from "../services/crm/token-crypto.js";

const KEY_ENV = "GITHUB_TOKEN_ENCRYPTION_KEY";
const HEX32 = /^[a-f\d]{64}$/i;

export class GithubTokenCryptoError extends Error {
  constructor(message: string, readonly code: "key_missing" | "decrypt_failed") {
    super(message);
    this.name = "GithubTokenCryptoError";
  }
}

export function githubEncryptionConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return HEX32.test(env[KEY_ENV] ?? "");
}

function key(env: NodeJS.ProcessEnv): Buffer {
  const raw = env[KEY_ENV] ?? "";
  if (!HEX32.test(raw)) throw new GithubTokenCryptoError(`${KEY_ENV} must be 32-byte hex`, "key_missing");
  return Buffer.from(raw, "hex");
}

/** Vrai si la valeur ressemble à un jeton déjà chiffré par ce module. */
export function isEncryptedGithubToken(value: string): boolean {
  return /^v1:[a-f\d]{24}:[a-f\d]{32}:[a-f\d]+$/i.test(value);
}

export function encryptGithubToken(token: string, env: NodeJS.ProcessEnv = process.env): string {
  return encryptCrmToken(token, key(env));
}

export function decryptGithubToken(stored: string, env: NodeJS.ProcessEnv = process.env): string {
  try {
    return decryptCrmToken(stored, key(env));
  } catch (err) {
    if (err instanceof GithubTokenCryptoError) throw err;
    // Message volontairement générique : ne jamais relayer le contenu du jeton.
    throw new GithubTokenCryptoError("GitHub token could not be decrypted", "decrypt_failed");
  }
}
