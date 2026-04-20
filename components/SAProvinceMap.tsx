'use client';

import { useState } from 'react';

export interface ProvinceData {
  province: string;
  dominantParty: string;
  sentimentScore: number;
  articleCount: number;
}

interface SAProvinceMapProps {
  data: ProvinceData[];
  height?: number;
}

const PROVINCE_PATHS: Record<string, string> = {
  'Western Cape': 'M 140 420 L 220 380 L 280 400 L 300 480 L 240 520 L 160 500 Z',
  'Northern Cape': 'M 100 200 L 280 180 L 320 280 L 300 380 L 220 380 L 140 420 L 100 380 Z',
  'Eastern Cape': 'M 280 400 L 380 360 L 460 380 L 480 460 L 380 500 L 300 480 Z',
  'Free State': 'M 280 280 L 420 260 L 460 320 L 460 380 L 380 360 L 280 380 L 280 300 Z',
  'KwaZulu-Natal': 'M 460 280 L 560 260 L 600 320 L 580 400 L 480 460 L 460 380 L 460 300 Z',
  'Gauteng': 'M 380 220 L 440 210 L 460 260 L 420 280 L 380 270 Z',
  'North West': 'M 240 180 L 360 170 L 380 220 L 380 270 L 300 280 L 240 260 Z',
  'Limpopo': 'M 300 80 L 520 80 L 560 160 L 520 220 L 460 220 L 380 200 L 300 180 Z',
  'Mpumalanga': 'M 440 180 L 560 160 L 600 240 L 560 280 L 460 280 L 440 220 Z',
};

const PROVINCE_LABELS: Record<string, { x: number; y: number }> = {
  'Western Cape': { x: 200, y: 470 },
  'Northern Cape': { x: 185, y: 300 },
  'Eastern Cape': { x: 370, y: 440 },
  'Free State': { x: 360, y: 330 },
  'KwaZulu-Natal': { x: 530, y: 360 },
  'Gauteng': { x: 415, y: 250 },
  'North West': { x: 300, y: 225 },
  'Limpopo': { x: 420, y: 140 },
  'Mpumalanga': { x: 510, y: 225 },
};

function fillForScore(score: number | undefined): string {
  if (score === undefined) return '#1a1a1a';
  if (score > 0.3) return '#15803d';
  if (score > 0.1) return '#166534';
  if (score > -0.1) return '#374151';
  if (score > -0.3) return '#7f1d1d';
  return '#dc2626';
}

function scoreTextColor(score: number): string {
  if (score > 0.1) return '#22c55e';
  if (score < -0.1) return '#ef4444';
  return '#9ca3af';
}

function formatScore(score: number): string {
  const sign = score > 0 ? '+' : '';
  return `${sign}${score.toFixed(2)}`;
}

export default function SAProvinceMap({ data, height = 600 }: SAProvinceMapProps) {
  const dataByProvince = new Map(data.map((d) => [d.province, d]));
  const [hovered, setHovered] = useState<string | null>(null);
  const [pos, setPos] = useState<{ x: number; y: number }>({ x: 0, y: 0 });

  const hoveredData = hovered ? dataByProvince.get(hovered) : null;

  return (
    <div style={{ position: 'relative', width: '100%', height }}>
      <svg
        viewBox="0 0 800 600"
        width="100%"
        height="100%"
        preserveAspectRatio="xMidYMid meet"
        style={{ display: 'block' }}
      >
        {Object.entries(PROVINCE_PATHS).map(([name, d]) => {
          const pd = dataByProvince.get(name);
          const fill = fillForScore(pd?.sentimentScore);
          return (
            <path
              key={name}
              d={d}
              fill={fill}
              stroke="#0a0a0a"
              strokeWidth={1}
              style={{ cursor: 'pointer', transition: 'opacity 0.15s ease' }}
              opacity={hovered && hovered !== name ? 0.6 : 1}
              onMouseEnter={() => setHovered(name)}
              onMouseLeave={() => setHovered(null)}
              onMouseMove={(e) => {
                const rect = e.currentTarget.ownerSVGElement?.getBoundingClientRect();
                if (!rect) return;
                setPos({ x: e.clientX - rect.left, y: e.clientY - rect.top });
              }}
            />
          );
        })}
        {Object.entries(PROVINCE_LABELS).map(([name, { x, y }]) => (
          <text
            key={name}
            x={x}
            y={y}
            fontFamily="var(--font-ibm-plex-mono), 'IBM Plex Mono', monospace"
            fontSize={10}
            fill="#555"
            textAnchor="middle"
            pointerEvents="none"
          >
            {name}
          </text>
        ))}
      </svg>

      {hoveredData && (
        <div
          style={{
            position: 'absolute',
            left: pos.x + 14,
            top: pos.y + 14,
            background: '#111',
            border: '1px solid rgba(255,255,255,0.1)',
            borderRadius: 4,
            padding: '10px 14px',
            pointerEvents: 'none',
            zIndex: 10,
            minWidth: 140,
          }}
        >
          <div
            style={{
              fontFamily: "'Playfair Display', serif",
              fontSize: 14,
              fontWeight: 700,
              color: '#fff',
            }}
          >
            {hoveredData.province}
          </div>
          <div
            style={{
              fontFamily: "var(--font-ibm-plex-mono), 'IBM Plex Mono', monospace",
              fontSize: 11,
              color: '#888',
              marginTop: 4,
            }}
          >
            {hoveredData.dominantParty}
          </div>
          <div
            style={{
              fontFamily: "var(--font-ibm-plex-mono), 'IBM Plex Mono', monospace",
              fontSize: 13,
              color: scoreTextColor(hoveredData.sentimentScore),
              marginTop: 4,
            }}
          >
            {formatScore(hoveredData.sentimentScore)}
          </div>
          <div style={{ fontSize: 10, color: '#555', marginTop: 4 }}>
            {hoveredData.articleCount} articles
          </div>
        </div>
      )}
    </div>
  );
}
