/** Longueur maximale d'un nom de fichier nettoye, extension comprise. */
const MAX_FILENAME_LENGTH = 200;

/** Repli lorsque le nettoyage ne laisse rien d'exploitable. */
const FALLBACK_FILENAME = "file";

/**
 * Dernier segment d'un chemin, sur les deux separateurs.
 *
 * `path.basename` suit la plateforme : sous Linux, « \ » est un caractere de
 * nom ordinaire, donc « dossier\rapport.txt » reste entier et le dossier se
 * retrouve colle au nom. Un nom televerse peut venir d'un client Windows :
 * on coupe sur « / » comme sur « \ ».
 */
function lastPathSegment(raw: string): string {
  const segments = raw.split(/[/\\]/);
  return segments[segments.length - 1] ?? "";
}

/**
 * Tronque a MAX_FILENAME_LENGTH en gardant l'extension, qui porte le type du
 * fichier et sert ensuite au controle MIME/extension.
 */
function truncateKeepingExtension(name: string): string {
  if (name.length <= MAX_FILENAME_LENGTH) return name;

  const dot = name.lastIndexOf(".");
  // Pas d'extension (ou point en tete) : rien a preserver.
  if (dot <= 0) return name.slice(0, MAX_FILENAME_LENGTH);

  const ext = name.slice(dot);
  // Extension plus longue que la place disponible : on ne peut rien garder.
  if (ext.length >= MAX_FILENAME_LENGTH) return name.slice(0, MAX_FILENAME_LENGTH);

  return name.slice(0, MAX_FILENAME_LENGTH - ext.length) + ext;
}

export function sanitizeFilename(raw: string): string {
  const base = lastPathSegment(raw);
  const safe = base.replace(/[^a-zA-Z0-9 ._\-]/g, "_").replace(/\.{2,}/g, ".");
  // Vide, « . » ou « .. » : aucun nom utilisable, meme repli qu'une entree vide.
  if (!safe || /^\.+$/.test(safe)) return FALLBACK_FILENAME;
  return truncateKeepingExtension(safe);
}

export function extractExtension(filename: string): string {
  // Un nom sans point (README, pdf), un nom cache (.env) ou un nom fini par un
  // point (fichier.) n'ont pas d'extension : seul un point interne en delimite une.
  const dot = filename.lastIndexOf(".");
  if (dot <= 0 || dot === filename.length - 1) return "";
  return filename.slice(dot + 1).toLowerCase();
}

export function buildExtToMimes(allowedMime: Record<string, string>): Record<string, string[]> {
  const map: Record<string, string[]> = {};
  for (const [mime, ext] of Object.entries(allowedMime)) {
    if (!map[ext]) map[ext] = [];
    map[ext]!.push(mime);
  }
  return map;
}

export function validateMimeExtConsistency(
  suppliedMime: string | undefined,
  filename:     string,
  allowedMime:  Record<string, string>,
  extToMimes:   Record<string, string[]>,
): string | null {
  const ext = extractExtension(filename);
  const allowedExtensions = new Set(Object.keys(extToMimes));
  if (!allowedExtensions.has(ext)) return null;

  const allowedMimesForExt = extToMimes[ext] ?? [];

  if (suppliedMime) {
    // Un type MIME est insensible a la casse (RFC 2045, section 5.1) : on le
    // normalise avant les recherches, et on rend la forme canonique.
    const mime = suppliedMime.toLowerCase();
    if (!allowedMime[mime]) return null;
    if (!allowedMimesForExt.includes(mime)) return null;
    return mime;
  }

  return allowedMimesForExt[0] ?? null;
}
