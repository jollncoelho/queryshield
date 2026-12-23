/**
 * Partage de rapport de verification de site — SANS STOCKAGE SERVEUR.
 *
 * Le rapport complet est encode dans le fragment (`#r=...`) de l'URL. Le
 * fragment n'est jamais transmis au serveur HTTP : il reste dans le
 * navigateur de la personne qui ouvre le lien. Cela respecte la promesse de
 * QueryShield (« aucune donnee conservee ») tout en permettant de partager un
 * rapport par e-mail, messagerie ou dans un dossier d'enquete, sans base de
 * donnees et donc sans VPS.
 *
 * Format : `v1.<base64url(JSON utf8)>`. Toute erreur de decodage renvoie
 * `null` : un lien corrompu ne doit jamais faire planter la page.
 */

import type { SiteCheckResult } from './engine/site';

const PREFIX = 'v1.';

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const base64 = typeof btoa === 'function'
    ? btoa(binary)
    : Buffer.from(bytes).toString('base64');
  return base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(value: string): Uint8Array {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, '=');
  if (typeof atob === 'function') {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }
  return new Uint8Array(Buffer.from(padded, 'base64'));
}

/** Encode un rapport en jeton insertable dans `#r=`. */
export function encodeSiteReport(result: SiteCheckResult): string {
  const payload = JSON.stringify(result);
  return PREFIX + toBase64Url(new TextEncoder().encode(payload));
}

/** Decode un jeton de rapport ; renvoie null si le jeton est invalide. */
export function decodeSiteReport(token: string): SiteCheckResult | null {
  if (!token.startsWith(PREFIX)) return null;
  try {
    const json = new TextDecoder().decode(fromBase64Url(token.slice(PREFIX.length)));
    const data: unknown = JSON.parse(json);
    if (typeof data !== 'object' || data === null) return null;
    const value = data as Partial<SiteCheckResult>;
    if (
      typeof value.score !== 'number' ||
      typeof value.verdict !== 'string' ||
      typeof value.query !== 'string' ||
      typeof value.meta !== 'object' ||
      value.meta === null
    ) {
      return null;
    }
    return value as SiteCheckResult;
  } catch {
    return null;
  }
}

/** Construit l'URL de partage d'un rapport pour la page courante. */
export function buildShareUrl(result: SiteCheckResult, origin: string, pathname: string): string {
  return `${origin}${pathname}#r=${encodeSiteReport(result)}`;
}
