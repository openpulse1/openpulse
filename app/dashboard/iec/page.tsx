'use client';

import { useEffect, useState } from 'react';
import { BarChart, Bar, XAxis, YAxis, Tooltip, ResponsiveContainer, ReferenceLine, Cell } from 'recharts';

interface PartyData {
  abbr: string;
  full: string;
  entity_id: string | null;
  result_2024: number;
  sentiment: number | null;
  trend: 'rising' | 'falling' | 'stable';
  momentum: number | null;
}

interface ElectionDate {
  date: string;
  label: string;
  passed: boolean;
}

interface Province {
  name: string;
  dominant: string;
  municipalities: number;
  wards: number;
}

interface IECArticle {
  id: string;
  title: string;
  url: string;
  source_name: string;
  published_at: string;
}

interface ElectionFacts {
  exact_date_set: boolean;
  window_start: string;
  window_end: string;
  total_wards: number;
  total_municipalities: number;
  registered_voters: string;
}

function formatScore(score: number | null): string {
  if (score === null) return 'N/A';
  const sign = score > 0 ? '+' : '';
  return `${sign}${score.toFixed(2)}`;
}

function scoreColor(score: number | null): string {
  if (score === null) return 'var(--ink-muted)';
  if (score > 0.1) return 'var(--positive)';
  if (score < -0.1) return 'var(--negative)';
  return 'var(--ink-secondary)';
}

function trendChar(trend: string): string {
  if (trend === 'rising') return '\u2191';
  if (trend === 'falling') return '\u2193';
  return '\u2192';
}

function statusLabel(sentiment: number | null): { text: string; color: string } {
  if (sentiment === null) return { text: 'NO DATA', color: 'var(--ink-muted)' };
  if (sentiment > 0.2) return { text: 'GAINING', color: 'var(--positive)' };
  if (sentiment < -0.2) return { text: 'LOSING', color: 'var(--negative)' };
  return { text: 'STABLE', color: 'var(--ink-muted)' };
}

function timeAgo(dateStr: string): string {
  const diff = Date.now() - new Date(dateStr).getTime();
  const mins = Math.floor(diff / 60_000);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

function formatDate(dateStr: string): string {
  return new Date(dateStr).toLocaleDateString('en-ZA', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });
}

function PartyArticles({ partyName }: { partyName: string }) {
  const [articles, setArticles] = useState<IECArticle[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    fetch(`/api/dashboard/iec-articles?party=${encodeURIComponent(partyName)}`)
      .then((r) => r.json())
      .then((data) => { setArticles(data || []); setLoading(false); })
      .catch(() => setLoading(false));
  }, [partyName]);

  if (loading) return (
    <p style={{ fontSize: '12px', color: 'var(--ink-muted)' }}>Loading coverage...</p>
  );
  if (!articles.length) return (
    <p style={{ fontSize: '12px', color: 'var(--ink-muted)' }}>No recent coverage found for {partyName}.</p>
  );

  return (
    <div>
      <p style={{
        fontSize: '10px', letterSpacing: '0.12em',
        textTransform: 'uppercase', color: 'var(--ink-muted)',
        marginBottom: '8px',
      }}>
        RECENT COVERAGE
      </p>
      {articles.slice(0, 4).map((a) => (
        <a key={a.id} href={a.url} target="_blank"
          rel="noopener noreferrer"
          style={{
            display: 'block', padding: '8px 0',
            borderBottom: '1px solid var(--border)',
            textDecoration: 'none', color: 'var(--ink)',
            fontSize: '13px', lineHeight: 1.4,
          }}
          onMouseEnter={(e) => { e.currentTarget.style.color = 'var(--accent)'; }}
          onMouseLeave={(e) => { e.currentTarget.style.color = 'var(--ink)'; }}
        >
          {a.title}
          <span style={{
            display: 'block', fontSize: '11px',
            color: 'var(--ink-muted)', fontFamily: 'var(--font-mono)',
            marginTop: '2px',
          }}>
            {a.source_name} · {new Date(a.published_at).toLocaleDateString('en-ZA')}
          </span>
        </a>
      ))}
    </div>
  );
}

function getProvinceContext(name: string, dominant: string): string {
  const contexts: Record<string, string> = {
    'Western Cape': 'The DA stronghold faces growing pressure from coalition negotiations in smaller municipalities. Cape Town metro remains the party\'s most important battleground.',
    'Gauteng': 'The economic heartland with 11 metros including Johannesburg and Tshwane. Coalition governments have been unstable since 2021. ANC faces significant losses.',
    'KwaZulu-Natal': 'MK Party\'s dominance is the defining shift of the 2024 election. IFP retains rural strongholds. This province will be the most contested in LGE 2026.',
    'Eastern Cape': 'Traditional ANC stronghold with high service delivery dissatisfaction. Rise Mzansi targeting youth voters in urban areas.',
    'Limpopo': 'ANC dominant but facing internal factional battles. Low urban population means ward-level contestation is critical.',
    'Mpumalanga': 'ANC stronghold with significant mining community presence. EFF has made inroads in Emalahleni and eMakhazeni.',
    'Free State': 'ANC dominance challenged by service delivery failures. Mangaung metro is the key battleground.',
    'North West': 'ANC faces significant challenges following years of administration interventions. DA and EFF targeting urban centres.',
    'Northern Cape': 'Largest province by area, smallest by population. ANC dominant but FF+ competitive in some areas.',
  };
  return contexts[name] || `${dominant} is the dominant party in ${name} based on 2024 national election results.`;
}

function ProvinceArticles({ provinceName }: { provinceName: string }) {
  const [articles, setArticles] = useState<IECArticle[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    fetch(`/api/dashboard/iec-articles?province=${encodeURIComponent(provinceName)}`)
      .then((r) => r.json())
      .then((data) => { setArticles(data || []); setLoading(false); })
      .catch(() => setLoading(false));
  }, [provinceName]);

  if (loading) return (
    <p style={{ fontSize: '12px', color: 'var(--ink-muted)' }}>
      Loading provincial coverage...
    </p>
  );
  if (!articles.length) return (
    <p style={{ fontSize: '12px', color: 'var(--ink-muted)' }}>
      No recent coverage for {provinceName}.
    </p>
  );

  return (
    <div>
      <p style={{
        fontSize: '10px', letterSpacing: '0.12em',
        textTransform: 'uppercase', color: 'var(--ink-muted)',
        marginBottom: '8px',
      }}>
        RECENT PROVINCIAL COVERAGE
      </p>
      {articles.slice(0, 3).map((a) => (
        <a key={a.id} href={a.url} target="_blank"
          rel="noopener noreferrer"
          style={{
            display: 'block', padding: '8px 0',
            borderBottom: '1px solid var(--border)',
            textDecoration: 'none', color: 'var(--ink)', fontSize: '13px',
          }}
          onMouseEnter={(e) => { e.currentTarget.style.color = 'var(--accent)'; }}
          onMouseLeave={(e) => { e.currentTarget.style.color = 'var(--ink)'; }}
        >
          {a.title}
          <span style={{
            display: 'block', fontSize: '11px',
            color: 'var(--ink-muted)', fontFamily: 'var(--font-mono)',
            marginTop: '2px',
          }}>
            {a.source_name} · {new Date(a.published_at).toLocaleDateString('en-ZA')}
          </span>
        </a>
      ))}
    </div>
  );
}

export default function IECPage() {
  const [parties, setParties] = useState<PartyData[]>([]);
  const [electionDates, setElectionDates] = useState<ElectionDate[]>([]);
  const [provinces, setProvinces] = useState<Province[]>([]);
  const [iecArticles, setIecArticles] = useState<IECArticle[]>([]);
  const [facts, setFacts] = useState<ElectionFacts | null>(null);
  const [daysToWindow, setDaysToWindow] = useState(0);
  const [hoursToWindow, setHoursToWindow] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [expandedParty, setExpandedParty] = useState<string | null>(null);
  const [hoveredParty, setHoveredParty] = useState<string | null>(null);
  const [expandedProvince, setExpandedProvince] = useState<string | null>(null);
  const [hoveredProvince, setHoveredProvince] = useState<string | null>(null);

  const loadData = () => {
    setLoading(true);
    setError(false);
    fetch('/api/dashboard/iec')
      .then((r) => r.json())
      .then((data) => {
        setParties(data.parties ?? []);
        setElectionDates(data.election_dates ?? []);
        setProvinces(data.provinces ?? []);
        setIecArticles(data.iec_articles ?? []);
        setFacts(data.election_facts ?? null);
        setDaysToWindow(data.days_to_window ?? 0);
        setHoursToWindow(data.hours_to_window ?? 0);
        setLoading(false);
      })
      .catch(() => {
        setError(true);
        setLoading(false);
      });
  };

  useEffect(() => { loadData(); }, []);

  if (error) {
    return (
      <div className="pt-6">
        <button onClick={loadData} className="text-sm text-[var(--accent)] hover:underline">
          Failed to load — click to retry
        </button>
      </div>
    );
  }

  if (loading) {
    return (
      <div className="space-y-3 pt-6">
        {[1, 2, 3, 4, 5].map((i) => <div key={i} className="skeleton-line w-2/3" />)}
      </div>
    );
  }

  return (
    <div>
      <style>{`
        @keyframes pulse {
          0%, 100% { opacity: 1; }
          50% { opacity: 0.3; }
        }
      `}</style>

      {/* HEADER */}
      <h1 className="font-display text-3xl font-bold text-[var(--ink)]">
        ZA ELECTION TERMINAL
      </h1>
      <p className="label-caps mt-1 mb-2">
        LOCAL GOVERNMENT ELECTIONS 2026 / 2027
      </p>
      <p className="font-mono text-lg text-[var(--ink)] mb-1">
        <span className="font-medium">{daysToWindow}</span> DAYS{' '}
        · <span className="font-medium">{hoursToWindow}</span> HOURS UNTIL ELECTION WINDOW OPENS
      </p>
      <p className="text-xs text-[var(--ink-muted)] mb-4">
        Exact date TBC — Minister of CoGTA to proclaim
      </p>
      <p className="label-caps text-[0.5625rem] text-[var(--ink-muted)] mb-8">
        {facts ? `${facts.total_wards.toLocaleString()} WARDS` : '4,488 WARDS'} · {facts?.total_municipalities ?? 257} MUNICIPALITIES · {facts?.registered_voters ?? '27.6 million'} REGISTERED VOTERS
      </p>

      <hr className="border-[var(--border)] mb-8" />

      {/* Two column layout */}
      <div style={{ display: 'grid', gridTemplateColumns: '58% 42%', gap: '32px' }}>
        {/* LEFT COLUMN */}
        <div>
          {/* PARTY MATRIX */}
          <h2 className="label-caps mb-1">PARTY MATRIX</h2>
          <p className="text-xs text-[var(--ink-muted)] mb-4">2024 National Results vs Current Sentiment</p>

          <div className="flex items-center border-b border-[var(--border-strong)] pb-2">
            <span className="label-caps flex-1">PARTY</span>
            <span className="label-caps w-20 text-right">2024</span>
            <span className="label-caps w-20 text-right">SENTIMENT</span>
            <span className="label-caps w-24 text-right">MOMENTUM 7D</span>
            <span className="label-caps w-12 text-right">TREND</span>
            <span className="label-caps w-20 text-right">STATUS</span>
          </div>

          {parties.map((party) => {
            const status = statusLabel(party.sentiment);
            return (
              <div key={party.abbr}>
                <div
                  onClick={() => setExpandedParty(expandedParty === party.abbr ? null : party.abbr)}
                  onMouseEnter={() => setHoveredParty(party.abbr)}
                  onMouseLeave={() => setHoveredParty(null)}
                  style={{
                    cursor: 'pointer',
                    transition: 'all 0.15s ease',
                    background: hoveredParty === party.abbr ? 'var(--bg-elevated)' : 'transparent',
                    transform: hoveredParty === party.abbr ? 'translateX(2px)' : 'translateX(0)',
                  }}
                  className="flex items-center py-3 border-b border-[var(--border)]"
                >
                  <div className="flex-1 flex items-center gap-2">
                    <span style={{
                      fontSize: '10px',
                      fontFamily: 'var(--font-mono)',
                      letterSpacing: '0.05em',
                      padding: '2px 6px',
                      border: '1px solid var(--border)',
                      borderRadius: '2px',
                      color: 'var(--ink-secondary)',
                    }}>
                      {party.abbr}
                    </span>
                    <span className="text-sm font-medium text-[var(--ink)]">{party.full}</span>
                  </div>
                  <span className="font-mono text-sm text-[var(--ink-secondary)] w-20 text-right">
                    {party.result_2024.toFixed(1)}%
                  </span>
                  <span className="font-mono text-sm w-20 text-right font-medium" style={{ color: scoreColor(party.sentiment) }}>
                    {formatScore(party.sentiment)}
                  </span>
                  <span className="w-24 text-right flex items-center justify-end gap-1.5">
                    {party.momentum !== null ? (
                      <>
                        <span style={{
                          display: 'inline-block',
                          width: `${Math.min(36, Math.abs(party.momentum) * 120)}px`,
                          height: '3px',
                          background: party.momentum > 0.05 ? 'var(--positive)' : party.momentum < -0.05 ? 'var(--negative)' : 'var(--ink-muted)',
                          borderRadius: '2px',
                        }} />
                        <span className="font-mono text-xs font-medium" style={{
                          color: party.momentum > 0.05 ? 'var(--positive)' : party.momentum < -0.05 ? 'var(--negative)' : 'var(--ink-muted)',
                        }}>
                          {party.momentum > 0 ? '+' : ''}{party.momentum.toFixed(2)}
                        </span>
                      </>
                    ) : (
                      <span className="font-mono text-xs text-[var(--ink-muted)]">—</span>
                    )}
                  </span>
                  <span className="font-mono text-sm w-12 text-right" style={{
                    color: party.trend === 'rising' ? 'var(--positive)' : party.trend === 'falling' ? 'var(--negative)' : 'var(--ink-muted)',
                  }}>
                    {trendChar(party.trend)}
                  </span>
                  <div className="w-20 flex justify-end items-center gap-1">
                    <span style={{
                      fontSize: '10px',
                      letterSpacing: '0.08em',
                      color: status.color,
                      fontWeight: 500,
                    }}>
                      {status.text}
                    </span>
                    <span style={{
                      opacity: hoveredParty === party.abbr ? 1 : 0,
                      transition: 'opacity 0.15s ease',
                      color: 'var(--accent)',
                      fontSize: '12px',
                      fontFamily: 'var(--font-mono)',
                    }}>{'\u2192'}</span>
                  </div>
                </div>

                {expandedParty === party.abbr && (
                  <div style={{
                    background: 'var(--bg-elevated)',
                    borderLeft: '3px solid var(--accent)',
                    padding: '16px',
                    marginBottom: '4px',
                  }}>
                    <div style={{ display: 'flex', gap: '24px', marginBottom: '12px' }}>
                      <div>
                        <span style={{
                          fontSize: '10px', letterSpacing: '0.12em',
                          textTransform: 'uppercase', color: 'var(--ink-muted)',
                        }}>
                          2024 NATIONAL RESULT
                        </span>
                        <p style={{
                          fontFamily: 'var(--font-mono)', fontSize: '20px',
                          color: 'var(--ink)', margin: '4px 0',
                        }}>
                          {party.result_2024}%
                        </p>
                      </div>
                      <div>
                        <span style={{
                          fontSize: '10px', letterSpacing: '0.12em',
                          textTransform: 'uppercase', color: 'var(--ink-muted)',
                        }}>
                          CURRENT SENTIMENT
                        </span>
                        <p style={{
                          fontFamily: 'var(--font-mono)', fontSize: '20px',
                          color: party.sentiment !== null && party.sentiment > 0 ? 'var(--positive)' : 'var(--negative)',
                          margin: '4px 0',
                        }}>
                          {party.sentiment !== null ? (party.sentiment > 0 ? '+' : '') + party.sentiment.toFixed(2) : 'N/A'}
                        </p>
                      </div>
                      <div>
                        <span style={{
                          fontSize: '10px', letterSpacing: '0.12em',
                          textTransform: 'uppercase', color: 'var(--ink-muted)',
                        }}>
                          SIGNAL
                        </span>
                        <p style={{
                          fontSize: '13px', color: 'var(--ink-secondary)',
                          margin: '4px 0',
                        }}>
                          {party.sentiment !== null && party.sentiment > 0.2 ? 'Gaining ground' :
                           party.sentiment !== null && party.sentiment < -0.2 ? 'Under pressure' :
                           'Stable coverage'}
                        </p>
                      </div>
                    </div>
                    <PartyArticles partyName={party.full} />
                  </div>
                )}
              </div>
            );
          })}

          {/* PROVINCE TABLE */}
          <div style={{ marginTop: '32px' }}>
            <h2 className="label-caps mb-1">PROVINCIAL INTELLIGENCE</h2>
            <p className="text-xs text-[var(--ink-muted)] mb-4">2024 dominant party · current monitoring</p>

            <div className="flex items-center border-b border-[var(--border-strong)] pb-2">
              <span className="label-caps flex-1">PROVINCE</span>
              <span className="label-caps w-28 text-right">DOMINANT</span>
              <span className="label-caps w-28 text-right">MUNICIPALITIES</span>
              <span className="label-caps w-20 text-right">WARDS</span>
              <span className="label-caps w-24 text-right">SENTIMENT</span>
            </div>

            {provinces.map((province) => {
              const dominantParty = parties.find((p) =>
                p.abbr === province.dominant || p.full.includes(province.dominant)
              );
              return (
                <div key={province.name}>
                  <div
                    onClick={() => setExpandedProvince(expandedProvince === province.name ? null : province.name)}
                    onMouseEnter={() => setHoveredProvince(province.name)}
                    onMouseLeave={() => setHoveredProvince(null)}
                    style={{
                      cursor: 'pointer',
                      transition: 'all 0.15s ease',
                      background: hoveredProvince === province.name ? 'var(--bg-elevated)' : 'transparent',
                      transform: hoveredProvince === province.name ? 'translateX(2px)' : 'translateX(0)',
                    }}
                    className="flex items-center py-3 border-b border-[var(--border)]"
                  >
                    <div className="flex-1 flex items-center gap-2">
                      <span className="text-sm font-medium text-[var(--ink)]">{province.name}</span>
                      <span style={{
                        opacity: hoveredProvince === province.name ? 1 : 0,
                        transition: 'opacity 0.15s ease',
                        color: 'var(--accent)',
                        fontSize: '12px',
                        fontFamily: 'var(--font-mono)',
                      }}>{'\u2192'}</span>
                    </div>
                    <span className="w-28 text-right">
                      <span style={{
                        fontSize: '10px', fontFamily: 'var(--font-mono)',
                        letterSpacing: '0.05em', padding: '2px 6px',
                        border: '1px solid var(--border)', borderRadius: '2px',
                        color: 'var(--ink-secondary)',
                      }}>
                        {province.dominant}
                      </span>
                    </span>
                    <span className="font-mono text-sm text-[var(--ink-secondary)] w-28 text-right">
                      {province.municipalities}
                    </span>
                    <span className="font-mono text-sm text-[var(--ink-secondary)] w-20 text-right">
                      {province.wards}
                    </span>
                    <span className="font-mono text-sm w-24 text-right font-medium" style={{
                      color: scoreColor(dominantParty?.sentiment ?? null),
                    }}>
                      {formatScore(dominantParty?.sentiment ?? null)}
                    </span>
                  </div>

                  {expandedProvince === province.name && (
                    <div style={{
                      background: 'var(--bg-elevated)',
                      borderLeft: '3px solid var(--accent)',
                      padding: '16px',
                      marginBottom: '4px',
                    }}>
                      <div style={{
                        display: 'grid',
                        gridTemplateColumns: 'repeat(3, 1fr)',
                        gap: '16px',
                        marginBottom: '16px',
                      }}>
                        <div>
                          <span style={{ fontSize: '10px', letterSpacing: '0.12em', textTransform: 'uppercase', color: 'var(--ink-muted)' }}>
                            DOMINANT PARTY
                          </span>
                          <p style={{ fontSize: '16px', fontWeight: 600, color: 'var(--ink)', margin: '4px 0' }}>
                            {province.dominant}
                          </p>
                        </div>
                        <div>
                          <span style={{ fontSize: '10px', letterSpacing: '0.12em', textTransform: 'uppercase', color: 'var(--ink-muted)' }}>
                            MUNICIPALITIES
                          </span>
                          <p style={{ fontFamily: 'var(--font-mono)', fontSize: '16px', color: 'var(--ink)', margin: '4px 0' }}>
                            {province.municipalities}
                          </p>
                        </div>
                        <div>
                          <span style={{ fontSize: '10px', letterSpacing: '0.12em', textTransform: 'uppercase', color: 'var(--ink-muted)' }}>
                            WARDS
                          </span>
                          <p style={{ fontFamily: 'var(--font-mono)', fontSize: '16px', color: 'var(--ink)', margin: '4px 0' }}>
                            {province.wards}
                          </p>
                        </div>
                      </div>

                      <p style={{ fontSize: '12px', color: 'var(--ink-secondary)', lineHeight: 1.6, marginBottom: '12px' }}>
                        {getProvinceContext(province.name, province.dominant)}
                      </p>

                      <ProvinceArticles provinceName={province.name} />
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {/* ELECTION TIMELINE */}
          <div style={{ marginTop: '32px' }}>
            <h2 className="label-caps mb-4">KEY ELECTORAL DATES</h2>

            {electionDates.map((d) => {
              const isWindow = d.date === '2026-11-02';
              return (
                <div key={d.date} style={{
                  padding: '10px 0',
                  borderBottom: '1px solid var(--border)',
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: '16px',
                  opacity: d.passed ? 0.5 : 1,
                }}>
                  <span style={{
                    fontFamily: 'var(--font-mono)',
                    fontSize: isWindow ? '14px' : '12px',
                    fontWeight: isWindow ? 700 : 400,
                    color: isWindow ? 'var(--accent)' : 'var(--ink-secondary)',
                    textDecoration: d.passed ? 'line-through' : 'none',
                    minWidth: '140px',
                  }}>
                    {formatDate(d.date)}
                  </span>
                  <span style={{
                    fontSize: '13px',
                    color: isWindow ? 'var(--ink)' : 'var(--ink-secondary)',
                    fontWeight: isWindow ? 500 : 400,
                  }}>
                    {d.label}
                  </span>
                </div>
              );
            })}

            <p className="label-caps text-[0.5625rem] text-[var(--ink-muted)] mt-6" style={{ lineHeight: 1.8 }}>
              EXACT POLLING DATE TO BE PROCLAIMED BY MINISTER OF COGTA FOLLOWING JUNE 2026 REGISTRATION WEEKEND
            </p>
          </div>

          {/* SENTIMENT COMPARISON CHART */}
          <div style={{
            padding: '24px 0',
            borderTop: '1px solid var(--border)',
            marginTop: '32px',
          }}>
            <p style={{
              fontSize: '11px', letterSpacing: '0.15em',
              textTransform: 'uppercase', color: 'var(--ink-muted)',
              marginBottom: '16px',
            }}>
              CURRENT PARTY SENTIMENT COMPARISON
            </p>
            <p style={{
              fontSize: '12px', color: 'var(--ink-muted)',
              marginBottom: '16px',
            }}>
              Live sentiment scores — negative indicates negative media coverage
            </p>
            <ResponsiveContainer width="100%" height={200}>
              <BarChart
                data={parties.map((p) => ({
                  name: p.abbr,
                  sentiment: p.sentiment ?? 0,
                }))}
                margin={{ top: 0, right: 0, left: -20, bottom: 0 }}
              >
                <XAxis
                  dataKey="name"
                  tick={{ fontSize: 11, fontFamily: 'IBM Plex Mono', fill: 'var(--ink-muted)' }}
                />
                <YAxis
                  tick={{ fontSize: 10, fontFamily: 'IBM Plex Mono', fill: 'var(--ink-muted)' }}
                  domain={[-1, 1]}
                />
                <Tooltip
                  contentStyle={{
                    background: 'var(--bg-surface)',
                    border: '1px solid var(--border-bright)',
                    borderRadius: '2px',
                    fontSize: '12px',
                    fontFamily: 'var(--font-mono)',
                    color: 'var(--ink)',
                    padding: '8px 12px',
                  }}
                  labelStyle={{
                    color: 'var(--ink)',
                    fontWeight: 600,
                    marginBottom: '4px',
                  }}
                  itemStyle={{
                    color: 'var(--ink-secondary)',
                  }}
                  cursor={{ fill: 'var(--bg-elevated)' }}
                />
                <ReferenceLine y={0} stroke="var(--border-bright)" />
                <Bar dataKey="sentiment">
                  {parties.map((p, i) => (
                    <Cell
                      key={i}
                      fill={(p.sentiment ?? 0) > 0 ? 'var(--positive)' : 'var(--negative)'}
                    />
                  ))}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>

        {/* RIGHT COLUMN: IEC Intelligence Feed */}
        <div style={{ borderLeft: '1px solid var(--border)', paddingLeft: '24px' }}>
          <h2 className="label-caps mb-1">IEC INTELLIGENCE FEED</h2>
          <div className="flex items-center gap-2 mb-6">
            <span style={{
              width: '6px', height: '6px', borderRadius: '50%',
              background: 'var(--positive)',
              animation: 'pulse 2s ease-in-out infinite',
              display: 'inline-block',
            }} />
            <span className="label-caps text-[0.5625rem] text-[var(--ink-muted)]">
              LIVE · Updated every 30 minutes
            </span>
          </div>

          {iecArticles.length === 0 ? (
            <p className="text-sm text-[var(--ink-muted)]">
              No election coverage detected. Pipeline monitors continuously.
            </p>
          ) : (
            iecArticles.map((article) => (
              <a
                key={article.id}
                href={article.url}
                target="_blank"
                rel="noopener noreferrer"
                style={{
                  display: 'block',
                  padding: '12px 0 12px 12px',
                  borderBottom: '1px solid var(--border)',
                  borderLeft: '2px solid transparent',
                  textDecoration: 'none',
                  transition: 'all 0.15s ease',
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.background = 'var(--bg-elevated)';
                  e.currentTarget.style.borderLeft = '2px solid var(--accent)';
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.background = 'transparent';
                  e.currentTarget.style.borderLeft = '2px solid transparent';
                }}
              >
                <span style={{
                  fontSize: '10px', letterSpacing: '0.1em',
                  textTransform: 'uppercase', color: 'var(--ink-muted)',
                }}>
                  {article.source_name}
                </span>
                <h3 className="font-display" style={{
                  fontSize: '14px', fontWeight: 500,
                  color: 'var(--ink)', marginTop: '4px',
                  lineHeight: 1.4,
                  display: '-webkit-box',
                  WebkitLineClamp: 2,
                  WebkitBoxOrient: 'vertical' as const,
                  overflow: 'hidden',
                }}>
                  {article.title}
                </h3>
                <span style={{
                  fontSize: '11px', color: 'var(--ink-muted)',
                  fontFamily: 'var(--font-mono)', marginTop: '4px',
                  display: 'block',
                }}>
                  {timeAgo(article.published_at)}
                </span>
              </a>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
