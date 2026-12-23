/**
 * Verifications reseau d'un site — sans jamais ouvrir le site.
 *
 * LA REGLE ABSOLUE DE CE MODULE : aucun paquet HTTP n'est envoye a l'hote
 * analyse. Ouvrir la page suspecte revelerait a l'attaquant qu'il a ete
 * detecte, et lui livrerait l'adresse IP de la victime. Les sources
 * interrogees a la place sont toutes des tiers de confiance publics :
 *
 *  1. la resolution DNS — le nom existe-t-il seulement, et quels
 *     enregistrements (MX, NS, TXT, SPF, DMARC) sont publies ?
 *  2. l'annuaire des domaines (RDAP) — date d'enregistrement, registrar,
 *     statuts (clientHold, redemptionPeriod...).
 *  3. Certificate Transparency (certspotter) — quels certificats TLS ont ete
 *     emis pour ce domaine, et quand ?
 *  4. la reputation — urlscan.io (sans cle), Google Safe Browsing, URLhaus et
 *     ThreatFox (ces trois derniers si une cle est configuree).
 *
 * Ce qu'un appelant doit savoir avant d'activer cette option : l'adresse
 * analysee est transmise a ces services externes. C'est la contrepartie d'un
 * verdict beaucoup plus solide. Le site lui-meme n'est jamais contacte, ni
 * maintenant ni plus tard.
 */

import { promises as dns } from 'node:dns';

import {
  isPrivateHost,
  type CtDetails,
  type DnsDetails,
  type NetworkReport,
  type ReputationSourceReport,
  type SiteIdentity,
} from './site';

const DEFAULT_TIMEOUT_MS = 6000;
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

/**
 * Identification envoyee aux services interroges.
 *
 * Ce n'est pas cosmetique : `rdap.org` repond 403 aux requetes depourvues de
 * User-Agent explicite (le client par defaut de Node en est victime). S'annoncer
 * clairement est de toute facon la regle quand on interroge un annuaire public.
 */
const USER_AGENT = 'QueryShield/0.2 (+https://query-intel.com; verification de domaine)';

function isIpLiteral(host: string): boolean {
  return IPV4_RE.test(host) || host.includes(':');
}

/**
 * Vrai si l'adresse appartient au reseau interne, a la boucle locale ou a une
 * plage reservee.
 *
 * C'est le garde-fou central de la resolution DNS : meme si un nom d'hote se
 * resout vers une adresse interne (annuaire d'entreprise, DNS rebinding),
 * l'adresse n'est jamais remontee dans le rapport. L'API ne peut donc pas
 * servir de sonde du reseau interne.
 */
export function isPrivateAddress(address: string): boolean {
  const value = address.trim().toLowerCase();

  if (value.includes(':')) {
    if (value === '::1' || value === '::') return true;
    if (/^f[cd][0-9a-f]{2}:/.test(value)) return true; // fc00::/7 unique local
    if (/^fe[89ab][0-9a-f]:/.test(value)) return true; // fe80::/10 lien local
    const mapped = value.match(/::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
    if (mapped) return isPrivateAddress(mapped[1]);
    return false;
  }

  const parts = value.split('.').map(Number);
  if (parts.length !== 4 || parts.some((part) => Number.isNaN(part) || part < 0 || part > 255)) {
    return true;
  }

  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true; // lien local
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a >= 224) return true; // multicast et reserve
  return false;
}

/** Neutralise une promesse qui depasse le delai imparti. */
function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label}: delai depasse`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

// ---------------------------------------------------------------------------
// 1. Resolution DNS
// ---------------------------------------------------------------------------

export interface ResolutionResult {
  /** null lorsque la verification n'a pas ete tentee (adresse IP, hote interne). */
  resolves: boolean | null;
  addresses: string[];
  error: string | null;
}

export async function resolveHost(host: string, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<ResolutionResult> {
  if (isPrivateHost(host) || isIpLiteral(host)) {
    return { resolves: null, addresses: [], error: null };
  }

  try {
    const records = await withTimeout(
      dns.lookup(host, { all: true, verbatim: true }),
      timeoutMs,
      'dns',
    );

    const all = records.map((record) => record.address);
    const publicAddresses = all.filter((address) => !isPrivateAddress(address));

    // Un nom public qui ne resout que vers des adresses internes est un signal
    // en soi (DNS rebinding, ou tentative de sonder le reseau) : on ne remonte
    // aucune adresse.
    if (publicAddresses.length === 0 && all.length > 0) {
      return { resolves: true, addresses: [], error: 'dns: seules des adresses privees ont ete renvoyees' };
    }

    return { resolves: true, addresses: publicAddresses.slice(0, 8), error: null };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // ENOTFOUND = le nom n'existe pas. Les codes transitoires du resolveur
    // (EBUSY, EAGAIN, ETIMEOUT sous charge serveur) ne traduisent aucune
    // anomalie du domaine : on ne les remonte pas comme erreur affichee.
    if (code === 'ENOTFOUND') return { resolves: false, addresses: [], error: null };
    if (code === 'EBUSY' || code === 'EAGAIN' || code === 'ETIMEOUT') {
      return { resolves: true, addresses: [], error: null };
    }
    return { resolves: true, addresses: [], error: code ?? (error as Error).message };
  }
}

// ---------------------------------------------------------------------------
// 1b. Enregistrements DNS de domaine (MX / NS / TXT / SPF / DMARC)
// ---------------------------------------------------------------------------

/**
 * Recupere les enregistrements publics du domaine. Une absence ne signifie pas
 * une anomalie : beaucoup de sites legitimes n'ont pas de DMARC. Ces donnees
 * servent de contexte et de facteurs de securite, jamais de verdict a elles
 * seules.
 */
export async function lookupDnsDetails(
  registrable: string,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<DnsDetails> {
  const empty: DnsDetails = {
    mx: [],
    ns: [],
    txt: [],
    spf: null,
    dmarc: null,
    hasSpf: false,
    hasDmarc: false,
  };
  if (isPrivateHost(registrable) || isIpLiteral(registrable)) return empty;

  const safe = <T>(promise: Promise<T>, fallback: T): Promise<T> =>
    withTimeout(promise, timeoutMs, 'dns-details').catch(() => fallback);

  const [mx, ns, txt, dmarc] = await Promise.all([
    safe(dns.resolveMx(registrable).then((r) => r.map((entry) => entry.exchange)), [] as string[]),
    safe(dns.resolveNs(registrable), [] as string[]),
    safe(dns.resolveTxt(registrable).then((rows) => rows.map((row) => row.join(''))), [] as string[]),
    safe(
      dns.resolveTxt(`_dmarc.${registrable}`).then((rows) => rows.map((row) => row.join(''))),
      [] as string[],
    ),
  ]);

  const spf = txt.find((entry) => /^v=spf1\b/i.test(entry.trim())) ?? null;
  const dmarcRecord = dmarc.find((entry) => /^v=DMARC1\b/i.test(entry.trim())) ?? null;

  return {
    mx: mx.slice(0, 8),
    ns: ns.slice(0, 8),
    txt: txt.slice(0, 20),
    spf,
    dmarc: dmarcRecord,
    hasSpf: spf !== null,
    hasDmarc: dmarcRecord !== null,
  };
}

// ---------------------------------------------------------------------------
// 2. Annuaire des domaines (RDAP)
// ---------------------------------------------------------------------------

export interface RegistrationResult {
  registeredAt: string | null;
  ageDays: number | null;
  registrar: string | null;
  status: string[];
  error: string | null;
}

interface RdapEntity {
  roles?: string[];
  vcardArray?: unknown;
}

function readRegistrarName(entities: unknown): string | null {
  if (!Array.isArray(entities)) return null;
  for (const raw of entities as RdapEntity[]) {
    if (!raw || !Array.isArray(raw.roles) || !raw.roles.includes('registrar')) continue;
    const vcard = raw.vcardArray;
    if (!Array.isArray(vcard) || !Array.isArray(vcard[1])) continue;
    for (const field of vcard[1] as unknown[]) {
      if (!Array.isArray(field)) continue;
      // Format jCard : ["fn", {}, "text", "Nom du registrar"]
      if (field[0] === 'fn' && typeof field[3] === 'string' && field[3].trim().length > 0) {
        return field[3].trim();
      }
    }
  }
  return null;
}

export function domainAgeInDays(registeredAt: string | null, now = Date.now()): number | null {
  if (!registeredAt) return null;
  const timestamp = Date.parse(registeredAt);
  if (Number.isNaN(timestamp)) return null;
  const days = Math.floor((now - timestamp) / 86_400_000);
  return days < 0 ? 0 : days;
}

/**
 * Interroge RDAP (successeur de WHOIS, format JSON, sans cle API).
 * `rdap.org` redirige vers le registre competent selon l'extension.
 */
export async function lookupRegistration(
  registrable: string,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<RegistrationResult> {
  const endpoint = `https://rdap.org/domain/${encodeURIComponent(registrable)}`;

  try {
    const response = await fetch(endpoint, {
      headers: {
        accept: 'application/rdap+json, application/json',
        'user-agent': USER_AGENT,
      },
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'follow',
    });

    if (!response.ok) {
      return { registeredAt: null, ageDays: null, registrar: null, status: [], error: `rdap: HTTP ${response.status}` };
    }

    const data: unknown = await response.json();
    if (typeof data !== 'object' || data === null) {
      return { registeredAt: null, ageDays: null, registrar: null, status: [], error: 'rdap: reponse illisible' };
    }

    const events = Array.isArray((data as { events?: unknown }).events)
      ? ((data as { events: { eventAction?: string; eventDate?: string }[] }).events)
      : [];
    const registration = events.find((event) => event.eventAction === 'registration');
    const registeredAt = typeof registration?.eventDate === 'string' ? registration.eventDate : null;

    const status = Array.isArray((data as { status?: unknown }).status)
      ? ((data as { status: unknown[] }).status.filter((s): s is string => typeof s === 'string'))
      : [];

    return {
      registeredAt,
      ageDays: domainAgeInDays(registeredAt),
      registrar: readRegistrarName((data as { entities?: unknown }).entities),
      status,
      error: null,
    };
  } catch (error) {
    return {
      registeredAt: null,
      ageDays: null,
      registrar: null,
      status: [],
      error: `rdap: ${(error as Error).message}`,
    };
  }
}

// ---------------------------------------------------------------------------
// 2b. Certificate Transparency (crt.sh)
// ---------------------------------------------------------------------------

/**
 * Interroge Certificate Transparency via l'API publice de certspotter
 * (sans cle, plus fiable que crt.sh qui renvoie souvent 502/timeout).
 * Permet de voir depuis quand le domaine dispose d'un certificat et combien
 * ont ete emis : une rotation rapide est typique des infrastructures
 * d'hameconnage jetables.
 *
 * Aucune connexion au site analyse : certspotter est un registre public tiers.
 */
export async function lookupCertificateTransparency(
  registrable: string,
  timeoutMs = 4500,
): Promise<CtDetails> {
  const empty: CtDetails = { count: null, firstSeen: null, lastSeen: null, issuers: [], error: null };
  if (isPrivateHost(registrable) || isIpLiteral(registrable)) return empty;

  try {
    const response = await fetch(
      `https://api.certspotter.com/v1/issuances?domain=${encodeURIComponent(registrable)}&include_dns_names=false`,
      {
        headers: { accept: 'application/json', 'user-agent': USER_AGENT },
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'follow',
      },
    );

    if (!response.ok) {
      return { ...empty, error: `certspotter: HTTP ${response.status}` };
    }

    const data: unknown = await response.json();
    if (!Array.isArray(data)) {
      return { ...empty, error: 'certspotter: reponse illisible' };
    }

    const entries = data as {
      not_before?: string;
      issuer?: { name?: string };
    }[];

    const dates = entries
      .map((entry) => (typeof entry.not_before === 'string' ? Date.parse(entry.not_before) : NaN))
      .filter((value) => Number.isFinite(value))
      .sort((a, b) => a - b);

    const issuers = Array.from(
      new Set(
        entries
          .map((entry) => (typeof entry.issuer?.name === 'string' ? entry.issuer.name.trim() : ''))
          .filter((value) => value.length > 0)
          .map((value) => value.split(',')[0].replace(/^O=/i, '').trim())
          .filter((value) => value.length > 0),
      ),
    ).slice(0, 6);

    return {
      count: entries.length,
      firstSeen: dates.length > 0 ? new Date(dates[0]).toISOString() : null,
      lastSeen: dates.length > 0 ? new Date(dates[dates.length - 1]).toISOString() : null,
      issuers,
      error: null,
    };
  } catch (error) {
    return { ...empty, error: `certspotter: ${(error as Error).message}` };
  }
}

// ---------------------------------------------------------------------------
// 3. Reputation (Google Safe Browsing, URLhaus, ThreatFox)
// ---------------------------------------------------------------------------

export interface ReputationResult {
  flagged: boolean;
  threats: string[];
  error: string | null;
}

/**
 * Google Safe Browsing v4 — « threatMatches:find ».
 * Sans cle API configuree, la verification est simplement ignoree.
 */
export async function lookupReputation(
  url: string,
  apiKey: string | undefined,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<ReputationResult | null> {
  if (!apiKey) return null;

  const endpoint = `https://safebrowsing.googleapis.com/v4/threatMatches:find?key=${encodeURIComponent(apiKey)}`;

  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'user-agent': USER_AGENT,
      },
      signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify({
        client: { clientId: 'queryshield', clientVersion: '0.2.0' },
        threatInfo: {
          threatTypes: [
            'MALWARE',
            'SOCIAL_ENGINEERING',
            'UNWANTED_SOFTWARE',
            'POTENTIALLY_HARMFUL_APPLICATION',
          ],
          platformTypes: ['ANY_PLATFORM'],
          threatEntryTypes: ['URL'],
          threatEntries: [{ url }],
        },
      }),
    });

    if (!response.ok) {
      return { flagged: false, threats: [], error: `safe-browsing: HTTP ${response.status}` };
    }

    const data: unknown = await response.json();
    const matches = Array.isArray((data as { matches?: unknown }).matches)
      ? ((data as { matches: { threatType?: string }[] }).matches)
      : [];
    const threats = Array.from(
      new Set(matches.map((match) => match.threatType).filter((value): value is string => Boolean(value))),
    );

    return { flagged: matches.length > 0, threats, error: null };
  } catch (error) {
    return { flagged: false, threats: [], error: `safe-browsing: ${(error as Error).message}` };
  }
}

/** urlscan.io — recherche publique de scans et de verdicts communautaires. */
export async function lookupUrlscan(
  registrable: string,
  timeoutMs = 4500,
): Promise<ReputationResult> {
  try {
    const response = await fetch(
      `https://urlscan.io/api/v1/search/?q=${encodeURIComponent(`domain:${registrable}`)}&size=20`,
      {
        headers: { accept: 'application/json', 'user-agent': USER_AGENT },
        signal: AbortSignal.timeout(timeoutMs),
      },
    );

    if (!response.ok) return { flagged: false, threats: [], error: `urlscan: HTTP ${response.status}` };
    const data = (await response.json()) as {
      results?: {
        page?: { domain?: string };
        verdicts?: { overall?: { malicious?: boolean } };
      }[];
    };
    const results = Array.isArray(data.results) ? data.results : [];
    // On ne retient que les scans du domaine exact ou de ses sous-domaines :
    // la recherche plein texte d'urlscan peut remonter des domaines voisins.
    const exact = results.filter((item) => {
      const domain = (item.page?.domain ?? '').toLowerCase().replace(/\.$/, '');
      return domain === registrable || domain.endsWith(`.${registrable}`);
    });
    if (exact.length === 0) {
      return { flagged: false, threats: [], error: 'urlscan: aucun scan du domaine' };
    }
    const flagged = exact.some((item) => item.verdicts?.overall?.malicious === true);
    return {
      flagged,
      threats: flagged ? ['URLSCAN_MALICIOUS'] : [],
      error: null,
    };
  } catch (error) {
    return { flagged: false, threats: [], error: `urlscan: ${(error as Error).message}` };
  }
}

/** URLhaus (abuse.ch) — base publique d'URLs distribuant des malwares (cle requise). */
export async function lookupUrlhaus(
  registrable: string,
  authKey: string,
  timeoutMs = 4500,
): Promise<ReputationResult> {
  try {
    const response = await fetch('https://urlhaus-api.abuse.ch/v1/host/', {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'user-agent': USER_AGENT,
        'auth-key': authKey,
      },
      signal: AbortSignal.timeout(timeoutMs),
      body: `host=${encodeURIComponent(registrable)}`,
    });

    if (!response.ok) return { flagged: false, threats: [], error: `urlhaus: HTTP ${response.status}` };
    const data = (await response.json()) as {
      query_status?: string;
      blacklisted?: number;
      url_count?: number;
    };
    const flagged = data.query_status === 'ok' && Number(data.blacklisted ?? 0) > 0;
    return {
      flagged,
      threats: flagged ? ['URLHAUS_MALWARE_DISTRIBUTION'] : [],
      error: null,
    };
  } catch (error) {
    return { flagged: false, threats: [], error: `urlhaus: ${(error as Error).message}` };
  }
}

/** ThreatFox (abuse.ch) — indicateurs de compromission partages (cle requise). */
export async function lookupThreatFox(
  registrable: string,
  authKey: string,
  timeoutMs = 4500,
): Promise<ReputationResult> {
  try {
    const response = await fetch('https://threatfox-api.abuse.ch/api/v1/', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'user-agent': USER_AGENT,
        'auth-key': authKey,
      },
      signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify({
        query: 'search_type',
        search_type: 'domain',
        search_term: registrable,
      }),
    });

    if (!response.ok) return { flagged: false, threats: [], error: `threatfox: HTTP ${response.status}` };
    const data = (await response.json()) as { query_status?: string; data?: unknown[] };
    const flagged = data.query_status === 'ok' && Array.isArray(data.data) && data.data.length > 0;
    return {
      flagged,
      threats: flagged ? ['THREATFOX_IOC'] : [],
      error: null,
    };
  } catch (error) {
    return { flagged: false, threats: [], error: `threatfox: ${(error as Error).message}` };
  }
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

export interface CollectNetworkOptions {
  timeoutMs?: number;
  /** Interrupteur global cote serveur. */
  enabled?: boolean;
  safeBrowsingKey?: string;
  /** Cle gratuite abuse.ch (https://auth.abuse.ch/) pour URLhaus / ThreatFox. */
  abuseChKey?: string;
}

export function activeChecksEnabled(): boolean {
  const value = (process.env.QUERYSHIELD_SITE_ACTIVE ?? 'true').trim().toLowerCase();
  return value !== 'false' && value !== '0' && value !== 'off';
}

function emptyReport(): NetworkReport {
  return {
    attempted: false,
    resolves: null,
    addresses: [],
    registeredAt: null,
    domainAgeDays: null,
    registrar: null,
    rdapStatus: [],
    reputation: null,
    reputationSource: null,
    threats: [],
    reputationSources: [],
    dns: null,
    ct: null,
    thirdParties: [],
    errors: [],
  };
}

function reputationSourceReport(
  source: string,
  result: ReputationResult | null,
): ReputationSourceReport | null {
  if (result === null) return null;
  return {
    source,
    flagged: result.flagged,
    threats: result.threats,
    error: result.error,
  };
}

/**
 * Rassemble les verifications en parallele. Ne leve jamais : toute panne
 * d'une source se traduit par une information absente, jamais par un echec de
 * l'analyse.
 */
export async function collectNetworkReport(
  identity: SiteIdentity,
  options: CollectNetworkOptions = {},
): Promise<NetworkReport> {
  if (!options.enabled || isPrivateHost(identity.host)) return emptyReport();

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const safeBrowsingKey = options.safeBrowsingKey ?? process.env.GOOGLE_SAFE_BROWSING_API_KEY?.trim();
  const abuseChKey = options.abuseChKey ?? process.env.ABUSECH_API_KEY?.trim();
  const isLiteral = isIpLiteral(identity.host);

  const report = emptyReport();
  report.attempted = true;
  report.thirdParties = [
    'Resolveur DNS',
    'RDAP (rdap.org)',
    'certspotter (Certificate Transparency)',
    'urlscan.io (reputation)',
  ];
  if (safeBrowsingKey) report.thirdParties.push('Google Safe Browsing');
  if (abuseChKey) report.thirdParties.push('URLhaus (abuse.ch)', 'ThreatFox (abuse.ch)');

  const [resolution, registration, dnsDetails, ct, urlscan, safeBrowsing, urlhaus, threatFox] = await Promise.all([
    isLiteral
      ? Promise.resolve<ResolutionResult | null>(null)
      : resolveHost(identity.host, timeoutMs).catch(() => null),
    isLiteral
      ? Promise.resolve<RegistrationResult | null>(null)
      : lookupRegistration(identity.registrable, timeoutMs).catch(() => null),
    isLiteral
      ? Promise.resolve<DnsDetails | null>(null)
      : lookupDnsDetails(identity.registrable, timeoutMs).catch(() => null),
    isLiteral
      ? Promise.resolve<CtDetails | null>(null)
      : lookupCertificateTransparency(identity.registrable, timeoutMs).catch(() => null),
    isLiteral
      ? Promise.resolve<ReputationResult | null>(null)
      : lookupUrlscan(identity.registrable, timeoutMs).catch(() => null),
    lookupReputation(identity.url, safeBrowsingKey, timeoutMs).catch(() => null),
    !isLiteral && abuseChKey
      ? lookupUrlhaus(identity.registrable, abuseChKey, timeoutMs).catch(() => null)
      : Promise.resolve<ReputationResult | null>(null),
    !isLiteral && abuseChKey
      ? lookupThreatFox(identity.registrable, abuseChKey, timeoutMs).catch(() => null)
      : Promise.resolve<ReputationResult | null>(null),
  ]);

  if (resolution) {
    report.resolves = resolution.resolves;
    report.addresses = resolution.addresses;
    if (resolution.error) report.errors.push(resolution.error);
  }

  if (registration) {
    report.registeredAt = registration.registeredAt;
    report.domainAgeDays = registration.ageDays;
    report.registrar = registration.registrar;
    report.rdapStatus = registration.status;
    if (registration.error) report.errors.push(registration.error);
  }

  report.dns = dnsDetails;
  report.ct = ct;
  if (ct?.error) report.errors.push(ct.error);

  const sources: ReputationSourceReport[] = [];
  const us = reputationSourceReport('urlscan.io', urlscan);
  const sb = reputationSourceReport('Google Safe Browsing', safeBrowsing);
  const uh = reputationSourceReport('URLhaus', urlhaus);
  const tf = reputationSourceReport('ThreatFox', threatFox);
  for (const item of [us, sb, uh, tf]) {
    if (item) sources.push(item);
  }
  report.reputationSources = sources;

  for (const item of sources) {
    if (item.error) report.errors.push(item.error);
  }

  const flagged = sources.filter((item) => item.flagged);
  if (flagged.length > 0) {
    report.reputation = 'flagged';
    report.reputationSource = flagged.map((item) => item.source).join(', ');
    report.threats = Array.from(new Set(flagged.flatMap((item) => item.threats)));
  } else if (sources.length > 0 && sources.every((item) => !item.error)) {
    report.reputation = 'clean';
    report.reputationSource = sources.map((item) => item.source).join(', ');
    report.threats = [];
  } else if (sources.length > 0) {
    report.reputation = 'unavailable';
    report.reputationSource = null;
  } else {
    report.reputation = 'unavailable';
    report.reputationSource = null;
  }

  return report;
}
