'use client';

import { useEffect, useState } from 'react';

interface SocialPost {
  id: string;
  title: string;
  url: string | null;
  source_name: string;
  published_at: string;
  entity_mentions: Array<{ entity_id: string; sentiment_score: number }> | null;
}

function timeAgo(dateStr: string): string {
  const diff = Date.now() - new Date(dateStr).getTime();
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

function sentimentBadge(mentions: SocialPost['entity_mentions']): { label: string; color: string; bg: string } {
  if (!mentions || mentions.length === 0) return { label: 'NEUTRAL', color: 'var(--ink-muted)', bg: 'transparent' };
  const avg = mentions.reduce((sum, m) => sum + (m.sentiment_score || 0), 0) / mentions.length;
  if (avg > 0.1) return { label: 'POSITIVE', color: 'var(--positive)', bg: 'rgba(34,197,94,0.08)' };
  if (avg < -0.1) return { label: 'NEGATIVE', color: 'var(--negative)', bg: 'rgba(239,68,68,0.08)' };
  return { label: 'NEUTRAL', color: 'var(--ink-muted)', bg: 'transparent' };
}

export default function SocialPage() {
  const [posts, setPosts] = useState<SocialPost[]>([]);
  const [loading, setLoading] = useState(true);
  const [expandedId, setExpandedId] = useState<string | null>(null);

  useEffect(() => {
    fetch('/api/dashboard/social/bluesky')
      .then((r) => r.json())
      .then((data) => {
        setPosts(data.posts ?? []);
        setLoading(false);
      })
      .catch(() => setLoading(false));
  }, []);

  return (
    <div>
      <h1 className="font-display text-2xl font-semibold text-[var(--ink)] mb-1">
        Social Intelligence
      </h1>
      <p className="text-sm text-[var(--ink-muted)] mb-6">
        Real-time SA political discourse monitoring
      </p>

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '24px' }}>
        {/* BLUESKY PANEL */}
        <div>
          <div className="flex items-center gap-2 mb-4">
            <span style={{
              width: '6px', height: '6px', borderRadius: '50%',
              background: 'var(--positive)', display: 'inline-block',
            }} />
            <span className="label-caps">BLUESKY</span>
            <span className="label-caps text-[var(--ink-muted)]">
              {posts.length} POSTS
            </span>
          </div>

          {loading ? (
            <div className="space-y-3">
              {[1, 2, 3, 4].map((i) => <div key={i} className="skeleton-line w-full" />)}
            </div>
          ) : posts.length === 0 ? (
            <p className="text-sm text-[var(--ink-muted)]">
              No Bluesky posts ingested yet. The pipeline monitors the firehose continuously.
            </p>
          ) : (
            <div style={{ maxHeight: 'calc(100vh - 220px)', overflowY: 'auto' }}>
              {posts.map((post) => {
                const badge = sentimentBadge(post.entity_mentions);
                const isExpanded = expandedId === post.id;
                return (
                  <div
                    key={post.id}
                    onClick={() => setExpandedId(isExpanded ? null : post.id)}
                    style={{
                      padding: '12px 0',
                      borderBottom: '1px solid var(--border)',
                      cursor: 'pointer',
                    }}
                  >
                    <div className="flex items-center gap-2 mb-1">
                      <span style={{
                        fontSize: '10px', letterSpacing: '0.1em',
                        color: 'var(--ink-muted)', fontFamily: 'var(--font-mono)',
                      }}>
                        BLUESKY
                      </span>
                      <span style={{
                        fontSize: '10px', letterSpacing: '0.08em',
                        color: badge.color, fontFamily: 'var(--font-mono)',
                        padding: '1px 6px', border: `1px solid ${badge.color}`,
                        borderRadius: '2px', background: badge.bg,
                      }}>
                        {badge.label}
                      </span>
                      <span style={{
                        fontSize: '11px', color: 'var(--ink-muted)',
                        fontFamily: 'var(--font-mono)', marginLeft: 'auto',
                      }}>
                        {timeAgo(post.published_at)}
                      </span>
                    </div>
                    <p style={{
                      fontSize: '13px', color: 'var(--ink)',
                      lineHeight: 1.5,
                      display: isExpanded ? 'block' : '-webkit-box',
                      WebkitLineClamp: isExpanded ? undefined : 3,
                      WebkitBoxOrient: 'vertical' as const,
                      overflow: isExpanded ? 'visible' : 'hidden',
                    }}>
                      {post.title}
                    </p>
                    {post.url && isExpanded && (
                      <a
                        href={post.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        onClick={(e) => e.stopPropagation()}
                        style={{
                          fontSize: '11px', color: 'var(--accent)',
                          fontFamily: 'var(--font-mono)', display: 'block',
                          marginTop: '4px',
                        }}
                      >
                        VIEW ON BLUESKY →
                      </a>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* TWITTER PLACEHOLDER */}
        <div>
          <div className="flex items-center gap-2 mb-4">
            <span style={{
              width: '6px', height: '6px', borderRadius: '50%',
              background: 'var(--ink-muted)', display: 'inline-block',
            }} />
            <span className="label-caps">TWITTER / X</span>
          </div>

          <div style={{
            display: 'flex', flexDirection: 'column',
            alignItems: 'center', justifyContent: 'center',
            height: '400px', gap: '16px',
            border: '1px solid var(--border)',
            background: 'var(--bg-surface)',
          }}>
            <p style={{
              fontFamily: 'var(--font-mono)', fontSize: '11px',
              letterSpacing: '0.15em', color: 'var(--ink-muted)',
            }}>
              TWITTER / X MONITORING
            </p>
            <p style={{ fontSize: '13px', color: 'var(--ink-secondary)' }}>
              Activates May 2026
            </p>
            <p style={{
              fontFamily: 'var(--font-mono)', fontSize: '10px',
              color: 'var(--ink-muted)',
            }}>
              LOAD $15 TWITTER API CREDIT TO ENABLE
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
