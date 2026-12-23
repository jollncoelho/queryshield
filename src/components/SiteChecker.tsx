'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';

import type { SiteCheckResult } from '@/lib/engine/site';
import { apiErrorMessage } from '@/lib/i18n/labels';
import { useI18n } from '@/lib/i18n/provider';
import type { Dictionary } from '@/lib/i18n/locales/fr';
import { decodeSiteReport } from '@/lib/report-share';
import { SiteReport } from './SiteReport';

type ApiResponse = SiteCheckResult & {
  quota?: { used: number; limit: number; remaining: number };
  plan?: string;
  serverDurationMs?: number;
  message?: string;
  error?: string;
};

type ReportState = {
  data: ApiResponse;
  shared: boolean;
};

/** Adresses de demonstration. Seuls les libelles sont traduits. */
const EXAMPLES = [
  { labelKey: 'exampleOfficial', url: 'https://www.laposte.fr/outils/suivi-colis' },
  { labelKey: 'exampleBank', url: 'credit-agricole-securite.xyz' },
  { labelKey: 'exampleSubdomain', url: 'https://impots.gouv.fr.secure-login.xyz/remboursement' },
  { labelKey: 'exampleRandom', url: 'https://kdvmhvjusprqsfhsgdxjmsx.com' },
] as const satisfies readonly { labelKey: keyof Dictionary['site']; url: string }[];

export function SiteChecker() {
  const { t } = useI18n();
  const [url, setUrl] = useState('');
  const [active, setActive] = useState(true);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [report, setReport] = useState<ReportState | null>(null);

  const canSubmit = useMemo(() => url.trim().length >= 4 && !loading, [url, loading]);

  // Ouverture d'un rapport partage via #r=... (aucune donnee transmise au serveur).
  useEffect(() => {
    const loadShared = () => {
      const hash = window.location.hash;
      if (!hash.startsWith('#r=')) return;
      const decoded = decodeSiteReport(hash.slice(3));
      if (decoded) {
        setReport({ data: decoded as ApiResponse, shared: true });
        setUrl(decoded.query);
        setError(null);
      } else {
        setError(t.report.invalidShared);
      }
    };
    loadShared();
    window.addEventListener('hashchange', loadShared);
    return () => window.removeEventListener('hashchange', loadShared);
  }, [t.report.invalidShared]);

  const runCheck = useCallback(async () => {
    setLoading(true);
    setError(null);
    setReport(null);
    // Le rapport precedent n'est plus le bon : on nettoie le fragment d'URL.
    if (window.location.hash.startsWith('#r=')) {
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
    }

    try {
      const response = await fetch('/api/check-site', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: url.trim(), active }),
      });

      const payload = (await response.json()) as ApiResponse;

      if (!response.ok) {
        setError(apiErrorMessage(payload, t, t.common.genericError));
        return;
      }

      setReport({ data: payload, shared: false });
    } catch {
      setError(t.common.networkError);
    } finally {
      setLoading(false);
    }
  }, [url, active, t]);

  const reset = useCallback(() => {
    setUrl('');
    setReport(null);
    setError(null);
    if (window.location.hash.startsWith('#r=')) {
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
    }
  }, []);

  return (
    <div className="space-y-6">
      <section className="qs-card overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line/70 px-5 py-3.5">
          <h2 className="text-[14px] font-medium text-slate-200">{t.site.formTitle}</h2>
          <span className="font-mono text-[11px] text-slate-600">{t.common.siteContactedNever}</span>
        </div>

        <div className="space-y-3 p-5">
          <input
            type="url"
            value={url}
            onChange={(event) => setUrl(event.target.value.slice(0, 2048))}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && canSubmit) void runCheck();
            }}
            placeholder={t.site.urlPlaceholder}
            className="qs-input font-mono"
            aria-label={t.site.urlLabel}
          />

          <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-line bg-ink-900 px-4 py-3">
            <input
              type="checkbox"
              checked={active}
              onChange={(event) => setActive(event.target.checked)}
              className="mt-0.5 h-4 w-4 shrink-0 accent-[#5EB8FF]"
            />
            <span className="text-[12px] leading-relaxed text-slate-400">
              <span className="text-slate-200">{t.site.activeLabel}</span> — {t.site.activeBody}{' '}
              <span className="text-slate-300">{t.site.activeNeverContacted}</span>
              {t.site.activeTail}
            </span>
          </label>

          <div className="flex flex-wrap items-center gap-2.5">
            <button type="button" onClick={runCheck} disabled={!canSubmit} className="qs-btn-primary">
              {loading ? t.site.submitting : t.site.submit}
            </button>
            <button type="button" onClick={reset} className="qs-btn-ghost">
              {t.common.clear}
            </button>
            <p className="ml-auto text-[11px] text-slate-500">{t.common.privacyShort}</p>
          </div>

          {error && (
            <div className="rounded-xl border border-red-500/40 bg-red-500/10 px-4 py-3 text-[12.5px] text-red-200">
              {error}
            </div>
          )}
        </div>

        <div className="border-t border-line/70 px-5 py-3.5">
          <p className="qs-label">{t.site.examplesLabel}</p>
          <div className="mt-2.5 flex flex-wrap gap-2">
            {EXAMPLES.map((example) => (
              <button
                key={example.url}
                type="button"
                onClick={() => {
                  setUrl(example.url);
                  setReport(null);
                  setError(null);
                }}
                className="rounded-lg border border-line bg-ink-800 px-2.5 py-1.5 text-[11.5px] text-slate-400 transition-colors hover:border-line-strong hover:text-slate-200"
              >
                {t.site[example.labelKey]}
              </button>
            ))}
          </div>
        </div>
      </section>

      {report && <SiteReport result={report.data} shared={report.shared} />}
    </div>
  );
}
