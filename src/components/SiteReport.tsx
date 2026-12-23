'use client';

import { useCallback, useMemo, useState } from 'react';

import type { SiteCheckResult } from '@/lib/engine/site';
import { confidenceLabel } from '@/lib/i18n/labels';
import { useI18n } from '@/lib/i18n/provider';
import { buildShareUrl } from '@/lib/report-share';
import { SITE_VERDICT_STYLE, cn, confidenceKey } from '@/lib/ui';
import { FindingsList } from './FindingsList';
import { Recommendations } from './Recommendations';
import { ScoreGauge } from './ScoreGauge';

type Tab = 'verdict' | 'signals' | 'network' | 'identity' | 'raw';

interface SiteReportProps {
  result: SiteCheckResult & { quota?: { used: number; limit: number; remaining: number } };
  shared?: boolean;
}

function Row({ label, value, tone }: { label: string; value: string; tone?: string }) {
  return (
    <div className="flex items-baseline justify-between gap-4 border-b border-line/60 py-2 last:border-b-0">
      <dt className="text-[12px] text-slate-500">{label}</dt>
      <dd className={cn('break-all text-right font-mono text-[11.5px]', tone ?? 'text-slate-300')}>{value}</dd>
    </div>
  );
}

function Divider({ title }: { title: string }) {
  return (
    <h4 className="mb-3 mt-6 text-[11px] font-medium uppercase tracking-[0.14em] text-brand-400/90 first:mt-0">
      {title}
    </h4>
  );
}

export function SiteReport({ result: data, shared = false }: SiteReportProps) {
  const { t, format } = useI18n();
  const [tab, setTab] = useState<Tab>('verdict');
  const [copyState, setCopyState] = useState<'idle' | 'ok' | 'error'>('idle');

  const style = SITE_VERDICT_STYLE[data.verdict];
  const r = t.report;

  const summary = useMemo(() => {
    if (!data.identity) return t.site.summaryInvalid;
    const host = data.identity.host;
    switch (data.verdict) {
      case 'official':
        return format(t.site.summaryOfficial, {
          host,
          brand: data.officialBrand?.name ?? t.site.knownOrganisation,
        });
      case 'phishing':
        return format(t.site.summaryPhishing, {
          host,
          score: data.score,
          brands: data.impersonatedBrands.length > 0
            ? data.impersonatedBrands.join(', ')
            : t.site.knownOrganisation,
        });
      case 'suspicious':
        return format(t.site.summarySuspicious, { host, score: data.score });
      default:
        return format(t.site.summaryUnknown, { host });
    }
  }, [data, format, t]);

  const recommendations = useMemo(() => {
    const catalogue = t.siteRecs as Record<string, string | undefined>;
    return data.recommendations.map((item) => catalogue[item.id] ?? item.text);
  }, [data.recommendations, t]);

  const tabs = useMemo(() => [
    { id: 'verdict' as const, label: r.tabVerdict },
    { id: 'signals' as const, label: r.tabSignals, badge: data.findings.length },
    { id: 'network' as const, label: r.tabNetwork, badge: data.network?.attempted ? undefined : 0 },
    { id: 'identity' as const, label: r.tabIdentity },
    { id: 'raw' as const, label: r.tabRaw },
  ], [r, data.findings.length, data.network?.attempted]);

  const share = useCallback(async () => {
    try {
      const url = buildShareUrl(data, window.location.origin, window.location.pathname);
      await navigator.clipboard.writeText(url);
      window.history.replaceState(null, '', `#r=${url.split('#r=')[1]}`);
      setCopyState('ok');
      window.setTimeout(() => setCopyState('idle'), 2500);
    } catch {
      setCopyState('error');
      window.setTimeout(() => setCopyState('idle'), 3000);
    }
  }, [data]);

  const exportJson = useCallback(() => {
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    const host = data.identity?.host ?? 'rapport';
    anchor.href = url;
    anchor.download = `queryshield-${host.replace(/[^a-z0-9.-]/gi, '_')}.json`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
  }, [data]);

  const net = data.network;
  const dns = net?.dns ?? null;
  const ct = net?.ct ?? null;
  const da = data.domainAnalysis;

  return (
    <div className="space-y-6">
      {shared && (
        <div className="qs-card border-brand-500/35 bg-brand-500/[0.06] px-5 py-3 text-[12px] text-brand-200">
          {r.sharedBanner}
        </div>
      )}

      {/* En-tete du rapport : cadran, verdict analyste, actions */}
      <section className={cn('qs-card border p-5', style.border, style.bg)}>
        <div className="grid gap-6 lg:grid-cols-[200px_1fr]">
          <ScoreGauge score={data.score} style={style} label={t.siteVerdict[data.verdict]} />

          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-3">
              <h2 className={cn('text-[19px] font-medium', style.text)}>{t.siteVerdict[data.verdict]}</h2>
              <span className="qs-chip border-line bg-ink-900 text-slate-400">
                {format(t.common.confidenceChip, {
                  level: confidenceLabel(confidenceKey(data.confidence), t),
                  percent: Math.round(data.confidence * 100),
                })}
              </span>
              {data.meta.active && (
                <span className="qs-chip border-brand-500/40 bg-brand-500/10 text-brand-300">{t.site.activeChip}</span>
              )}
              <span className="qs-chip border-emerald-500/30 bg-emerald-500/[0.07] text-emerald-300">
                {t.common.siteContactedNever}
              </span>
            </div>

            <p className="mt-3 text-[13px] leading-relaxed text-slate-300">{summary}</p>

            {data.officialBrand && (
              <p className="mt-3 text-[12.5px] text-emerald-300">
                {format(t.site.organisation, {
                  name: data.officialBrand.name,
                  category: data.officialBrand.category,
                })}
              </p>
            )}
            {data.impersonatedBrands.length > 0 && (
              <p className="mt-3 text-[12.5px] text-red-300">
                {format(t.site.impersonated, { brands: data.impersonatedBrands.join(', ') })}
              </p>
            )}

            {data.identity && (
              <dl className="mt-5 grid grid-cols-2 gap-x-6 gap-y-2 border-t border-line/70 pt-4 text-[11px] sm:grid-cols-4">
                <div>
                  <dt className="text-slate-500">{t.site.host}</dt>
                  <dd className="mt-0.5 break-all font-mono text-slate-300">{data.identity.host}</dd>
                </div>
                <div>
                  <dt className="text-slate-500">{t.site.domain}</dt>
                  <dd className="mt-0.5 break-all font-mono text-slate-300">{data.identity.registrable}</dd>
                </div>
                <div>
                  <dt className="text-slate-500">{t.site.extension}</dt>
                  <dd className="mt-0.5 font-mono text-slate-300">.{data.identity.tld}</dd>
                </div>
                <div>
                  <dt className="text-slate-500">{t.common.duration}</dt>
                  <dd className="mt-0.5 font-mono text-slate-300">{data.meta.durationMs} ms</dd>
                </div>
              </dl>
            )}

            <div className="mt-5 flex flex-wrap items-center gap-2 border-t border-line/70 pt-4">
              <button type="button" onClick={() => void share()} className="qs-btn-primary">
                {copyState === 'ok' ? r.shared : copyState === 'error' ? r.copyFailed : r.share}
              </button>
              <button type="button" onClick={exportJson} className="qs-btn-ghost">
                {r.exportJson}
              </button>
              <button type="button" onClick={() => window.print()} className="qs-btn-ghost">
                {r.print}
              </button>
              <span className="ml-auto font-mono text-[10.5px] text-slate-600">
                {r.checkedAt} {data.meta.checkedAt.slice(0, 16).replace('T', ' ')} UTC
              </span>
            </div>
          </div>
        </div>
      </section>

      {/* Barre d'onglets */}
      <div className="flex flex-wrap gap-2 border-b border-line/70 pb-3" role="tablist" aria-label={r.analystVerdict}>
        {tabs.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={tab === item.id}
            onClick={() => setTab(item.id)}
            className={cn(
              'inline-flex items-center gap-2 rounded-lg border px-3.5 py-2 text-[12.5px] font-medium transition-colors',
              tab === item.id
                ? 'border-brand-500/60 bg-brand-500/10 text-brand-300'
                : 'border-line bg-ink-850 text-slate-400 hover:border-line-strong hover:text-slate-200',
            )}
          >
            {item.label}
            {typeof item.badge === 'number' && (
              <span className="rounded-md bg-ink-900 px-1.5 py-0.5 font-mono text-[10px] text-slate-400">
                {item.badge}
              </span>
            )}
          </button>
        ))}
      </div>

      {/* ONGLET VERDICT */}
      {tab === 'verdict' && (
        <div className="space-y-6">
          <section className="qs-card p-5">
            <h3 className="text-[14px] font-medium text-slate-200">{r.analystVerdict}</h3>
            <div className="mt-5 grid gap-6 md:grid-cols-2">
              <div>
                <h4 className="flex items-center gap-2 text-[11px] font-medium uppercase tracking-[0.14em] text-red-300">
                  <span className="h-2 w-2 rounded-full bg-red-400" />
                  {r.riskFactors}
                </h4>
                {data.riskFactors.length === 0 ? (
                  <p className="mt-3 text-[12.5px] leading-relaxed text-slate-500">{r.noRiskFactors}</p>
                ) : (
                  <ul className="mt-3 space-y-2.5">
                    {data.riskFactors.map((factor) => (
                      <li key={factor} className="flex gap-2.5 text-[12.5px] leading-relaxed text-slate-300">
                        <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-red-400/80" />
                        <span>{factor}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              <div>
                <h4 className="flex items-center gap-2 text-[11px] font-medium uppercase tracking-[0.14em] text-emerald-300">
                  <span className="h-2 w-2 rounded-full bg-emerald-400" />
                  {r.safetyFactors}
                </h4>
                {data.safetyFactors.length === 0 ? (
                  <p className="mt-3 text-[12.5px] leading-relaxed text-slate-500">{r.noSafetyFactors}</p>
                ) : (
                  <ul className="mt-3 space-y-2.5">
                    {data.safetyFactors.map((factor) => (
                      <li key={factor} className="flex gap-2.5 text-[12.5px] leading-relaxed text-slate-300">
                        <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-400/80" />
                        <span>{factor}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          </section>

          <Recommendations items={recommendations} />
          <p className="text-[11px] leading-relaxed text-slate-500">{t.site.footnote}</p>
        </div>
      )}

      {/* ONGLET SIGNAUX */}
      {tab === 'signals' && (
        <div className="space-y-6">
          <FindingsList findings={data.findings} />
          {data.categories.length > 0 && (
            <section className="qs-card p-5">
              <h3 className="text-[14px] font-medium text-slate-200">{t.site.criteriaTitle}</h3>
              <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {data.categories.map((item) => (
                  <div key={item.category} className="flex items-center justify-between rounded-lg border border-line bg-ink-900 px-3.5 py-2.5">
                    <span className="text-[12px] text-slate-300">{t.category[item.category]}</span>
                    <span className="font-mono text-[11px] text-brand-400">
                      {item.score} · {item.findings}
                    </span>
                  </div>
                ))}
              </div>
            </section>
          )}
        </div>
      )}

      {/* ONGLET RESEAU */}
      {tab === 'network' && (
        <section className="qs-card p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-[14px] font-medium text-slate-200">{t.site.networkTitle}</h3>
            <span className="font-mono text-[10.5px] text-slate-600">{t.site.networkSource}</span>
          </div>
          <p className="mt-2 text-[12px] leading-relaxed text-slate-500">{r.networkIntro}</p>

          {!net?.attempted ? (
            <p className="mt-5 rounded-xl border border-line bg-ink-900 px-4 py-3 text-[12.5px] text-slate-400">
              {t.site.dnsNotChecked}
            </p>
          ) : (
            <>
              <div className="mt-6 grid gap-6 lg:grid-cols-2">
                <div>
                  <Divider title={t.site.networkTitle} />
                  <dl>
                    <Row
                      label={t.site.dnsResolution}
                      value={
                        net.resolves === null
                          ? t.site.dnsNotChecked
                          : net.resolves
                            ? format(t.site.dnsAddresses, { count: net.addresses.length })
                            : t.site.dnsFails
                      }
                      tone={net.resolves === false ? 'text-amber-300' : 'text-slate-300'}
                    />
                    {net.addresses.length > 0 && (
                      <Row label="IP" value={net.addresses.join(', ')} />
                    )}
                    <Row
                      label={t.site.domainAge}
                      value={
                        net.domainAgeDays === null
                          ? t.site.domainAgeUnknown
                          : format(t.site.domainAgeDays, { days: net.domainAgeDays })
                      }
                      tone={
                        net.domainAgeDays !== null && net.domainAgeDays <= 30
                          ? 'text-red-300'
                          : net.domainAgeDays !== null && net.domainAgeDays <= 180
                            ? 'text-amber-300'
                            : 'text-slate-300'
                      }
                    />
                    {net.registeredAt && <Row label={t.site.registeredOn} value={net.registeredAt.slice(0, 10)} />}
                    {net.registrar && <Row label={t.site.registrar} value={net.registrar} />}
                    {net.rdapStatus.length > 0 && (
                      <Row label={r.rdapStatus} value={net.rdapStatus.join(', ')} tone="text-amber-300" />
                    )}
                    <Row
                      label={t.site.reputation}
                      value={
                        net.reputation === 'flagged'
                          ? `${t.site.reputationFlagged}${net.threats.length ? ` (${net.threats.join(', ')})` : ''}`
                          : net.reputation === 'clean'
                            ? t.site.reputationClean
                            : t.site.reputationNotChecked
                      }
                      tone={
                        net.reputation === 'flagged'
                          ? 'text-red-300'
                          : net.reputation === 'clean'
                            ? 'text-emerald-300'
                            : 'text-slate-500'
                      }
                    />
                  </dl>
                </div>

                <div>
                  <Divider title={r.dnsRecords} />
                  <dl>
                    <Row label={r.dnsMx} value={dns ? (dns.mx.length ? dns.mx.join(', ') : r.absent) : r.notChecked} />
                    <Row label={r.dnsNs} value={dns ? (dns.ns.length ? dns.ns.join(', ') : r.absent) : r.notChecked} />
                    <Row
                      label={r.dnsSpf}
                      value={dns ? (dns.hasSpf ? r.present : r.absent) : r.notChecked}
                      tone={dns?.hasSpf ? 'text-emerald-300' : 'text-slate-400'}
                    />
                    <Row
                      label={r.dnsDmarc}
                      value={dns ? (dns.hasDmarc ? r.present : r.absent) : r.notChecked}
                      tone={dns?.hasDmarc ? 'text-emerald-300' : 'text-slate-400'}
                    />
                  </dl>
                </div>
              </div>

              <div className="mt-6 grid gap-6 lg:grid-cols-2">
                <div>
                  <Divider title={r.ctTitle} />
                  <dl>
                    <Row label={r.ctCount} value={ct?.count !== null && ct?.count !== undefined ? String(ct.count) : r.notChecked} />
                    {ct?.firstSeen && <Row label={r.ctFirst} value={ct.firstSeen.slice(0, 10)} />}
                    {ct?.lastSeen && <Row label={r.ctLast} value={ct.lastSeen.slice(0, 10)} />}
                    {ct?.issuers.length ? <Row label={r.ctIssuers} value={ct.issuers.join(', ')} /> : null}
                  </dl>
                </div>

                <div>
                  <Divider title={r.reputationSources} />
                  {net.reputationSources.length === 0 ? (
                    <p className="text-[12px] text-slate-500">{t.site.reputationUnavailable}</p>
                  ) : (
                    <dl>
                      {net.reputationSources.map((item) => (
                        <Row
                          key={item.source}
                          label={item.source}
                          value={
                            item.error
                              ? item.error
                              : item.flagged
                                ? `${t.site.reputationFlagged}${item.threats.length ? ` (${item.threats.join(', ')})` : ''}`
                                : t.site.reputationClean
                          }
                          tone={item.error ? 'text-slate-500' : item.flagged ? 'text-red-300' : 'text-emerald-300'}
                        />
                      ))}
                    </dl>
                  )}
                </div>
              </div>

              {net.thirdParties.length > 0 && (
                <div className="mt-6">
                  <Divider title={r.thirdParties} />
                  <div className="flex flex-wrap gap-2">
                    {net.thirdParties.map((party) => (
                      <span key={party} className="qs-chip border-line bg-ink-900 text-slate-400">
                        {party}
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}
        </section>
      )}

      {/* ONGLET IDENTITE */}
      {tab === 'identity' && (
        <section className="qs-card p-5">
          <h3 className="text-[14px] font-medium text-slate-200">{r.domainAnalysis}</h3>
          {da ? (
            <>
              <dl className="mt-4 grid gap-x-8 md:grid-cols-2">
                <Row label={t.site.host} value={data.identity?.host ?? '-'} />
                <Row label={t.site.domain} value={data.identity?.registrable ?? '-'} />
                <Row label={r.domainSubdomain} value={da.hasSubdomain ? r.yes : r.no} />
                <Row label={r.domainLength} value={String(da.length)} />
                <Row label={r.domainVowels} value={String(da.vowels)} />
                <Row label={r.domainConsonants} value={String(da.consonants)} />
                <Row label={r.domainDigits} value={String(da.digits)} />
                <Row label={r.domainEntropy} value={`${da.entropy} bits`} />
                {da.words.length > 0 && <Row label={r.domainWords} value={da.words.join(' · ')} />}
              </dl>
              {(data.officialBrand || data.impersonatedBrands.length > 0) && (
                <div className="mt-5 border-t border-line/70 pt-4 text-[12.5px]">
                  {data.officialBrand && (
                    <p className="text-emerald-300">
                      {format(t.site.organisation, {
                        name: data.officialBrand.name,
                        category: data.officialBrand.category,
                      })}
                    </p>
                  )}
                  {data.impersonatedBrands.length > 0 && (
                    <p className="mt-2 text-red-300">
                      {format(t.site.impersonated, { brands: data.impersonatedBrands.join(', ') })}
                    </p>
                  )}
                </div>
              )}
            </>
          ) : (
            <p className="mt-4 text-[12.5px] text-slate-500">{t.site.summaryInvalid}</p>
          )}
        </section>
      )}

      {/* ONGLET DONNEES */}
      {tab === 'raw' && (
        <section className="qs-card overflow-hidden">
          <div className="border-b border-line/70 px-5 py-3.5">
            <h3 className="text-[14px] font-medium text-slate-200">{r.rawJson}</h3>
          </div>
          <pre className="max-h-[520px] overflow-auto bg-[#05060a] p-5 font-mono text-[11.5px] leading-relaxed text-brand-300/90">
            {JSON.stringify(data, null, 2)}
          </pre>
        </section>
      )}
    </div>
  );
}
